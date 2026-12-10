import type { ActorSession, ActorSessionKey, CoordinationGoal, HarnessStorage, JsonValue } from '../../harness/storage.js';
import type {
    BlockerSignal,
    CoordinationScope,
    EvidenceEvent,
    GoalAssessment,
    GoalStatus,
    OutboundIntent,
    PackId,
    RecordRef,
    Scope,
    SourceRef,
    Tenant,
    WorkflowPin,
} from '../../harness/types.js';
import { pinWorkflow } from '../../harness/workflows.js';
import {
    collapseAuthoritativeEvidence,
    type ConstructionConfig,
    evaluateConstructionGoal,
    resolveAuthorizedLeadIds,
    resolveExpectedCrewIds,
} from './evaluators.js';
import {
    formatConflictQuestion,
    inferConstructionWorkflow,
    type PlanInstruction,
    type ProjectPlan,
    reducePlan,
    startProjectPlan,
} from './plan.js';
import { addDaysToDateLabel, zonedDayBounds, zonedLocalDateTime, zonedPlanningPeriod } from './time.js';

const CONSTRUCTION_TTL_MS = 8 * 60 * 60 * 1000;
const PLAN_STATE_SESSION_DATE = '1970-01-01';

interface StoredProjectPlanState {
    plan: ProjectPlan;
    goalKeyToId: Record<string, number>;
    emittedEffectKeys: string[];
}

/** In-memory fallback for storage backends where synthetic coordinator IDs lack a foreign-key member row. */
const fallbackPlanStore = new WeakMap<HarnessStorage, Map<string, StoredProjectPlanState>>();

export interface ScopeAuthorization {
    /** Explicit flag indicating whether `coordinatorId` still supervises this project scope. */
    coordinatorSupervisesScope?: boolean;
    /** Optional allowlist of `scopeRef`s currently supervised by `coordinatorId`. */
    supervisedScopeRefs?: readonly string[];
    /** Current active member IDs authorized on this tenant/scope. Removed members receive zero outreach. */
    authorizedMemberIds?: readonly number[];
    /** Optional explicit authorized lead IDs for readiness confirmation. */
    authorizedLeadIds?: readonly number[];
    /** Optional explicit assigned crew worker IDs for hours collection. */
    assignedCrewIds?: readonly number[];
}

export type CoordinatorPlanInstruction = PlanInstruction & {
    numericGoalId?: number;
    workflowTemplate?: string;
    participants?: { memberId: number; role: string; assignedAt?: string }[];
    period?: { startsOn: string; endsOn: string };
    nextCheckpointAt?: string | null;
    completionRuleObject?: JsonValue;
};

export interface ReconcileOptions {
    config?: ConstructionConfig;
    timeZone?: string;
    language?: 'en' | 'es';
    lang?: 'en' | 'es';
    channel?: OutboundIntent['channel'];
    source?: SourceRef;
    memberNames?: Readonly<Record<number, string>>;
    rosterCrewIds?: readonly number[];
    authorization?: ScopeAuthorization;
    suppressCrewOutreach?: boolean;
    emittedEffectKeys?: Set<string>;
}

export type ReconcileGoalOptions = ReconcileOptions;
export type ReconcileProjectOptions = ReconcileOptions;

export interface ReconcileGoalResult {
    goal: CoordinationGoal;
    newIntents: OutboundIntent[];
    assessment: GoalAssessment;
    skippedReason?: string;
}

export interface ReconcileProjectResult {
    goals: CoordinationGoal[];
    newIntents: OutboundIntent[];
    assessments: GoalAssessment[];
    plan: ProjectPlan;
    skippedReason?: string;
}

export interface ForemanPortfolioProject {
    nodeId: number;
    packId: PackId;
    coordinatorId: number;
    scopeKind: Scope['scopeKind'];
    scopeRef: string;
    projectName: string;
    goals: CoordinationGoal[];
    recentHours: number;
    recentReportsCount: number;
    lastActivityAt: string | null;
    blockers: { goalId: number; objective: string; quote: string; workerId?: number }[];
    completedGoals: { goalId: number; objective: string; linkedEvidence: RecordRef[] }[];
    outstandingItems: string[];
    owners: { memberId: number; role: string; name?: string }[];
    pendingManagerClarifications: {
        pendingId: string;
        goalId: number;
        objective: string;
        field: string;
        currentValue?: string | number;
        proposedValue: string | number;
    }[];
}

export interface ForemanPortfolio {
    coordinatorId: number;
    nodeId: number;
    packId: PackId;
    projects: ForemanPortfolioProject[];
    summaryText: string;
}

function isObjectRecord(value: JsonValue | unknown): value is Record<string, JsonValue> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scopeStateKey(scope: CoordinationScope): string {
    return `${scope.nodeId}:${scope.packId}:${scope.coordinatorId}:${scope.scopeKind}:${scope.scopeRef}`;
}

function defaultSource(scope: CoordinationScope, eventId: string): SourceRef {
    return {
        provider: 'harness',
        accountId: `node-${scope.nodeId}`,
        eventId,
    };
}

function computeExpiresAt(nowIso: string, ttlMs = CONSTRUCTION_TTL_MS): string {
    const baseMs = Date.parse(nowIso);
    const safeMs = Number.isFinite(baseMs) ? baseMs : Date.now();
    return new Date(safeMs + ttlMs).toISOString();
}

export function isCoordinatorInScope(scopeRef: string, authorization?: ScopeAuthorization): boolean {
    if (!authorization) return true;
    if (authorization.coordinatorSupervisesScope === false) return false;
    if (authorization.supervisedScopeRefs && !authorization.supervisedScopeRefs.includes(scopeRef)) {
        return false;
    }
    return true;
}

function isMemberAuthorizedForOutreach(memberId: number, authorization?: ScopeAuthorization): boolean {
    if (!authorization?.authorizedMemberIds) return true;
    return authorization.authorizedMemberIds.includes(memberId);
}

function extractPlanKey(goal: CoordinationGoal): string | null {
    if (isObjectRecord(goal.completionRule) && typeof goal.completionRule.planKey === 'string') {
        return goal.completionRule.planKey;
    }
    return null;
}

function extractRawDeadlineTerm(goal: CoordinationGoal): string {
    if (isObjectRecord(goal.completionRule) && typeof goal.completionRule.rawDeadline === 'string') {
        return goal.completionRule.rawDeadline;
    }
    return goal.deadlineAt;
}

function extractRawCompletionRuleTerm(goal: CoordinationGoal): string {
    if (isObjectRecord(goal.completionRule) && typeof goal.completionRule.ruleText === 'string') {
        return goal.completionRule.ruleText;
    }
    return typeof goal.completionRule === 'string'
        ? goal.completionRule
        : JSON.stringify(goal.completionRule);
}

function inferMilestoneKeyword(objective: string, ruleText: string): string | undefined {
    const explicitRule = ruleText.trim().match(/^milestone\s*:\s*(.+)$/i);
    if (explicitRule && explicitRule[1].trim()) {
        return explicitRule[1].trim();
    }

    const combined = `${objective} ${ruleText}`.toLowerCase();
    const specificPhrases = [
        'east wall panels',
        'west wall panels',
        'north wall panels',
        'south wall panels',
        'east wall',
        'west wall',
        'north wall',
        'south wall',
        'frame check',
        'rough-in',
        'drywall',
        'framing',
        'frame',
        'panels',
        'panel',
        'trench',
        'plumbing',
        'electrical',
        'hvac',
        'pour',
        'roof',
    ];
    for (const phrase of specificPhrases) {
        if (new RegExp(`\\b${phrase.replace(/\s+/g, '\\s+')}\\b`, 'i').test(combined)) {
            return phrase;
        }
    }
    return undefined;
}

function buildCompletionRulePayload(
    workflowTemplate: string,
    objective: string,
    rawRuleText: string,
    rawDeadline: string,
    planKey: string,
    explicitObject?: JsonValue,
): JsonValue {
    let base: Record<string, JsonValue> = {};
    if (isObjectRecord(explicitObject)) {
        base = { ...explicitObject };
    } else if (rawRuleText.trim().startsWith('{')) {
        try {
            const parsed = JSON.parse(rawRuleText) as JsonValue;
            if (isObjectRecord(parsed)) base = { ...parsed };
        } catch {
            // Keep plain rule text below.
        }
    }

    if (workflowTemplate === 'collect_crew_hours') {
        if (!base.kind) base.kind = 'all_assigned_workers_reported';
    } else if (workflowTemplate === 'inspection_readiness') {
        if (!base.kind) base.kind = 'assigned_lead_confirmed';
        if (typeof base.milestone !== 'string') {
            const inferredMilestone = inferMilestoneKeyword(objective, rawRuleText);
            if (inferredMilestone) {
                base.milestone = inferredMilestone;
            }
        }
    } else {
        base.kind = 'clarification_required';
    }

    base.planKey = planKey;
    base.rawDeadline = rawDeadline;
    base.ruleText = rawRuleText;
    return base;
}

function resolveDeadlineAndPeriod(
    rawDeadline: string,
    nowIso: string,
    timeZone: string,
    explicitPeriod?: { startsOn: string; endsOn: string },
): { deadlineAt: string; period: { startsOn: string; endsOn: string }; nextCheckpointAt: string | null } {
    const now = Number.isFinite(Date.parse(nowIso)) ? new Date(nowIso) : new Date();
    const trimmed = rawDeadline.trim().toLowerCase();

    if (trimmed === 'today' || trimmed === 'hoy' || !trimmed) {
        const planned = zonedPlanningPeriod(timeZone, now, false);
        return {
            deadlineAt: planned.deadlineAt,
            period: explicitPeriod ?? { startsOn: planned.startsOn, endsOn: planned.endsOn },
            nextCheckpointAt: planned.nextCheckpointAt,
        };
    }

    if (trimmed === 'tomorrow' || trimmed === 'mañana' || trimmed === 'manana') {
        const { label } = zonedDayBounds(timeZone, now);
        const tomorrowLabel = addDaysToDateLabel(label, 1);
        const deadline = zonedLocalDateTime(timeZone, tomorrowLabel, 18, 0);
        const checkpoint = zonedLocalDateTime(timeZone, tomorrowLabel, 16, 0);
        return {
            deadlineAt: deadline.toISOString(),
            period: explicitPeriod ?? { startsOn: label, endsOn: tomorrowLabel },
            nextCheckpointAt: checkpoint.toISOString(),
        };
    }

    const parsedMs = Date.parse(rawDeadline);
    if (Number.isFinite(parsedMs)) {
        const deadlineDate = new Date(parsedMs);
        const startLabel = zonedDayBounds(timeZone, now).label;
        const endLabel = zonedDayBounds(timeZone, deadlineDate).label;
        const afternoon = zonedLocalDateTime(timeZone, endLabel, 16, 0);
        let nextCheckpointAt: string | null = null;
        if (afternoon.getTime() > now.getTime() && afternoon.getTime() < deadlineDate.getTime()) {
            nextCheckpointAt = afternoon.toISOString();
        } else if (deadlineDate.getTime() - now.getTime() > 60 * 60 * 1000) {
            nextCheckpointAt = new Date(now.getTime() + Math.floor((deadlineDate.getTime() - now.getTime()) / 2)).toISOString();
        }
        return {
            deadlineAt: rawDeadline.trim(),
            period: explicitPeriod ?? {
                startsOn: startLabel <= endLabel ? startLabel : endLabel,
                endsOn: endLabel,
            },
            nextCheckpointAt,
        };
    }

    const fallback = zonedPlanningPeriod(timeZone, now, false);
    return {
        deadlineAt: fallback.deadlineAt,
        period: explicitPeriod ?? { startsOn: fallback.startsOn, endsOn: fallback.endsOn },
        nextCheckpointAt: fallback.nextCheckpointAt,
    };
}

function resolvePinnedWorkflow(template: string, config?: ConstructionConfig): WorkflowPin {
    if (config && (template === 'collect_crew_hours' || template === 'inspection_readiness' || template === 'work_log')) {
        return pinWorkflow(config, template);
    }
    return { template, revision: 1 };
}

async function loadProjectPlanState(
    storage: HarnessStorage,
    scope: CoordinationScope,
    existingGoals: readonly CoordinationGoal[],
): Promise<StoredProjectPlanState> {
    const mapKey = scopeStateKey(scope);
    const sessionKey: ActorSessionKey = {
        nodeId: scope.nodeId,
        packId: scope.packId,
        memberId: scope.coordinatorId,
        sessionDate: PLAN_STATE_SESSION_DATE,
    };

    let stored: StoredProjectPlanState | null = null;
    try {
        const session = await storage.getSession(sessionKey);
        if (session && isObjectRecord(session.pendingTurn)) {
            const plansMap = session.pendingTurn.projectPlans;
            if (isObjectRecord(plansMap) && isObjectRecord(plansMap[mapKey])) {
                const entry = plansMap[mapKey] as unknown as StoredProjectPlanState;
                if (entry.plan && typeof entry.plan === 'object') {
                    stored = {
                        plan: structuredClone(entry.plan),
                        goalKeyToId: { ...(entry.goalKeyToId ?? {}) },
                        emittedEffectKeys: Array.isArray(entry.emittedEffectKeys) ? [...entry.emittedEffectKeys] : [],
                    };
                }
            }
        }
    } catch {
        // Fall through to WeakMap store if getSession is unsupported in a custom mock.
    }

    if (!stored) {
        const mem = fallbackPlanStore.get(storage)?.get(mapKey);
        if (mem) {
            stored = structuredClone(mem);
        }
    }

    const basePlan = stored?.plan ?? startProjectPlan(scope.coordinatorId);
    const goalsRecord: Record<string, ProjectPlan['goals'][string]> = { ...basePlan.goals };
    const goalKeyToId: Record<string, number> = { ...(stored?.goalKeyToId ?? {}) };

    for (const g of existingGoals) {
        const key = extractPlanKey(g) ?? String(g.id);
        goalKeyToId[key] = g.id;
        goalKeyToId[String(g.id)] = g.id;
        if (!goalsRecord[key]) {
            goalsRecord[key] = {
                objective: g.objective,
                ownerId: g.ownerId ?? scope.coordinatorId,
                deadlineAt: extractRawDeadlineTerm(g),
                completionRule: extractRawCompletionRuleTerm(g),
                revision: g.revision,
                cancelled: g.status === 'cancelled',
            };
        }
    }

    return {
        plan: {
            managerId: basePlan.managerId,
            goals: goalsRecord,
            pending: [...basePlan.pending],
            history: [...basePlan.history],
        },
        goalKeyToId,
        emittedEffectKeys: [...(stored?.emittedEffectKeys ?? [])],
    };
}

async function saveProjectPlanState(
    storage: HarnessStorage,
    scope: CoordinationScope,
    state: StoredProjectPlanState,
): Promise<void> {
    const mapKey = scopeStateKey(scope);
    let memMap = fallbackPlanStore.get(storage);
    if (!memMap) {
        memMap = new Map();
        fallbackPlanStore.set(storage, memMap);
    }
    memMap.set(mapKey, structuredClone(state));

    const sessionKey: ActorSessionKey = {
        nodeId: scope.nodeId,
        packId: scope.packId,
        memberId: scope.coordinatorId,
        sessionDate: PLAN_STATE_SESSION_DATE,
    };

    try {
        for (let attempt = 0; attempt < 3; attempt++) {
            const existing = await storage.getSession(sessionKey);
            const existingTurn = existing && isObjectRecord(existing.pendingTurn)
                ? { ...existing.pendingTurn }
                : {};
            const existingPlans = isObjectRecord(existingTurn.projectPlans)
                ? { ...existingTurn.projectPlans }
                : {};
            existingPlans[mapKey] = JSON.parse(JSON.stringify(state)) as JsonValue;
            existingTurn.projectPlans = existingPlans;

            const nextSession: ActorSession = existing
                ? {
                    ...existing,
                    revision: existing.revision + 1,
                    pendingTurn: existingTurn,
                }
                : {
                    ...sessionKey,
                    revision: 1,
                    context: scope,
                    pendingTurn: existingTurn,
                    lastUndoableAction: null,
                    recentTurns: [],
                    recentTargets: [],
                    nudgeCount: 0,
                    lastNudgeAt: null,
                    snoozeNudgesUntil: null,
                    shiftReconciled: false,
                };

            if (await storage.saveSession(nextSession, existing?.revision ?? null)) {
                break;
            }
        }
    } catch {
        // Fallback WeakMap already holds the state if DB FK constraint blocks synthetic coordinatorId.
    }
}

function determineGoalActivation(
    goal: CoordinationGoal,
    authorization?: ScopeAuthorization,
): { ready: boolean; reason?: 'outcome' | 'assignee' } {
    if (goal.workflow.template !== 'collect_crew_hours' && goal.workflow.template !== 'inspection_readiness') {
        return { ready: false, reason: 'outcome' };
    }
    if (goal.workflow.template === 'collect_crew_hours') {
        const expectedCrew = resolveExpectedCrewIds(goal, authorization?.assignedCrewIds)
            .filter(id => isMemberAuthorizedForOutreach(id, authorization));
        if (expectedCrew.length === 0) {
            return { ready: false, reason: 'assignee' };
        }
        return { ready: true };
    }
    const leads = resolveAuthorizedLeadIds(goal, authorization?.authorizedLeadIds)
        .filter(id => id > 0 && isMemberAuthorizedForOutreach(id, authorization));
    if (leads.length === 0 || (goal.ownerId !== null && goal.ownerId <= 0 && goal.participants.length === 0)) {
        return { ready: false, reason: 'assignee' };
    }
    return { ready: true };
}

function formatDraftClarificationBody(
    goal: CoordinationGoal,
    projectName: string,
    reason: 'outcome' | 'assignee',
    lang: 'en' | 'es',
    rosterCrewIds?: readonly number[],
    memberNames?: Readonly<Record<number, string>>,
): string {
    if (reason === 'outcome') {
        return lang === 'es'
            ? `Para "${goal.objective}" en ${projectName}, ¿qué resultado o hito verificable quieres que monitoree (por ejemplo, horas de la cuadrilla o confirmación de inspección)?`
            : `For "${goal.objective}" on ${projectName}, what checkable milestone or outcome should I track (for example, crew hours logged or lead inspection readiness)?`;
    }
    const candidates = (rosterCrewIds ?? [])
        .map(id => memberNames?.[id] ? `${memberNames[id]} (#${id})` : `#${id}`)
        .join(', ');
    if (lang === 'es') {
        return candidates
            ? `Para "${goal.objective}" en ${projectName}, ¿quién debe ser responsable? Elegibles: ${candidates}.`
            : `Para "${goal.objective}" en ${projectName}, ¿quién en la cuadrilla debe ser responsable de este objetivo?`;
    }
    return candidates
        ? `For "${goal.objective}" on ${projectName}, who should own or be assigned to this work? Eligible: ${candidates}.`
        : `For "${goal.objective}" on ${projectName}, who should own or be assigned to this goal?`;
}

function formatWorkerLabel(workerId: number, memberNames?: Readonly<Record<number, string>>): string {
    const name = memberNames?.[workerId];
    return name ? `${name} (#${workerId})` : `worker #${workerId}`;
}

/**
 * Reconcile a single CoordinationGoal against authoritative scoped EvidenceEvents and current clock time.
 */
export async function reconcileGoal(
    storage: HarnessStorage,
    goal: CoordinationGoal,
    events: readonly EvidenceEvent[],
    nowIso: string,
    projectName = goal.scopeRef,
    options?: ReconcileOptions,
): Promise<ReconcileGoalResult> {
    const lang = options?.language ?? options?.lang ?? 'en';
    const channel = options?.channel ?? 'whatsapp';
    const emitted = options?.emittedEffectKeys ?? new Set<string>();
    const suppressCrewOutreach = Boolean(options?.suppressCrewOutreach);

    if (!isCoordinatorInScope(goal.scopeRef, options?.authorization)) {
        return {
            goal,
            newIntents: [],
            assessment: {
                nodeId: goal.nodeId,
                packId: goal.packId,
                coordinatorId: goal.coordinatorId,
                scopeKind: goal.scopeKind,
                scopeRef: goal.scopeRef,
                version: 1,
                goalId: goal.id,
                expectedRevision: goal.revision,
                status: goal.status,
                evidence: goal.linkedEvidence,
                outstanding: ['lost_supervisory_scope'],
                nextCheckpointAt: goal.nextCheckpointAt,
            },
            skippedReason: 'lost_supervisory_scope',
        };
    }

    if (goal.status === 'cancelled' || goal.status === 'draft') {
        return {
            goal,
            newIntents: [],
            assessment: {
                nodeId: goal.nodeId,
                packId: goal.packId,
                coordinatorId: goal.coordinatorId,
                scopeKind: goal.scopeKind,
                scopeRef: goal.scopeRef,
                version: 1,
                goalId: goal.id,
                expectedRevision: goal.revision,
                status: goal.status,
                evidence: goal.linkedEvidence,
                outstanding: goal.status === 'draft' ? ['clarification_required'] : [],
                nextCheckpointAt: goal.nextCheckpointAt,
            },
        };
    }

    const authorizedSet = options?.authorization?.authorizedMemberIds
        ? new Set(options.authorization.authorizedMemberIds)
        : null;

    const rawLeadIds = options?.authorization?.authorizedLeadIds ?? resolveAuthorizedLeadIds(goal);
    const effectiveLeadIds = authorizedSet
        ? rawLeadIds.filter(id => authorizedSet.has(id))
        : [...rawLeadIds];

    const evaluation = evaluateConstructionGoal(goal, events, {
        config: options?.config,
        assignedParticipantIds: options?.authorization?.assignedCrewIds,
        authorizedLeadIds: effectiveLeadIds,
        memberNames: options?.memberNames,
    });

    const nowMs = Date.parse(nowIso);
    const deadlineMs = Date.parse(goal.deadlineAt);
    const isPastDeadline = Number.isFinite(nowMs) && Number.isFinite(deadlineMs) && nowMs >= deadlineMs;
    const isCheckpointDue = !isPastDeadline
        && !suppressCrewOutreach
        && goal.nextCheckpointAt !== null
        && Number.isFinite(nowMs)
        && Number.isFinite(Date.parse(goal.nextCheckpointAt))
        && nowMs >= Date.parse(goal.nextCheckpointAt);

    let currentGoal = goal;
    const newIntents: OutboundIntent[] = [];

    const enqueueOnce = async (intent: OutboundIntent) => {
        if (emitted.has(intent.effectKey)) return;
        emitted.add(intent.effectKey);
        newIntents.push(intent);
        await storage.enqueue(intent);
    };

    const persistTransition = async (
        nextStatus: GoalStatus,
        changes: Partial<Pick<CoordinationGoal, 'nextCheckpointAt' | 'linkedEvidence'>>,
    ) => {
        const updated: CoordinationGoal = {
            ...currentGoal,
            ...changes,
            status: nextStatus,
            revision: currentGoal.revision + 1,
        };
        const saved = await storage.saveGoal(updated, currentGoal.revision);
        if (saved) {
            currentGoal = updated;
        }
    };

    if (evaluation.kind === 'collect_crew_hours') {
        if (evaluation.satisfied) {
            if (currentGoal.status !== 'completed') {
                await persistTransition('completed', {
                    nextCheckpointAt: null,
                    linkedEvidence: evaluation.qualifyingEvidence,
                });
                const body = lang === 'es'
                    ? `Meta #${currentGoal.id} completada en ${projectName} (${currentGoal.objective}): ${evaluation.totalHours}h registradas por ${evaluation.reportedWorkerIds.length} trabajadores.`
                    : `Completed goal #${currentGoal.id} on ${projectName} (${currentGoal.objective}): ${evaluation.totalHours}h logged across ${evaluation.reportedWorkerIds.length} crew members.`;
                await enqueueOnce({
                    nodeId: currentGoal.nodeId,
                    packId: currentGoal.packId,
                    scopeKind: currentGoal.scopeKind,
                    scopeRef: currentGoal.scopeRef,
                    version: 1,
                    effectKey: `goal:${currentGoal.id}:${currentGoal.revision}:result:completed`,
                    goal: { id: currentGoal.id, revision: currentGoal.revision },
                    source: options?.source ?? defaultSource(currentGoal, `goal-${currentGoal.id}-completed`),
                    coordinatorId: currentGoal.coordinatorId,
                    recipientId: currentGoal.coordinatorId,
                    purpose: 'digest',
                    channel,
                    body,
                    releaseAt: nowIso,
                    expiresAt: computeExpiresAt(nowIso),
                });
            }
        } else if (currentGoal.status === 'completed') {
            const reopenedStatus: GoalStatus = isPastDeadline ? 'overdue' : 'active';
            await persistTransition(reopenedStatus, {
                nextCheckpointAt: isPastDeadline ? null : currentGoal.nextCheckpointAt,
                linkedEvidence: evaluation.qualifyingEvidence,
            });
            const missingLabels = evaluation.missingWorkerIds
                .map(id => formatWorkerLabel(id, options?.memberNames))
                .join(', ');
            const body = lang === 'es'
                ? `Meta #${currentGoal.id} (${currentGoal.objective}) en ${projectName} se reabrió tras una corrección de reporte. Pendientes: ${missingLabels}.`
                : `Goal #${currentGoal.id} (${currentGoal.objective}) on ${projectName} reopened after an evidence correction. Outstanding: ${missingLabels}.`;
            await enqueueOnce({
                nodeId: currentGoal.nodeId,
                packId: currentGoal.packId,
                scopeKind: currentGoal.scopeKind,
                scopeRef: currentGoal.scopeRef,
                version: 1,
                effectKey: `goal:${currentGoal.id}:${currentGoal.revision}:reopened`,
                goal: { id: currentGoal.id, revision: currentGoal.revision },
                source: options?.source ?? defaultSource(currentGoal, `goal-${currentGoal.id}-reopened`),
                coordinatorId: currentGoal.coordinatorId,
                recipientId: currentGoal.coordinatorId,
                purpose: 'digest',
                channel,
                body,
                releaseAt: nowIso,
                expiresAt: computeExpiresAt(nowIso),
            });
        } else if (isPastDeadline) {
            if (currentGoal.status !== 'overdue') {
                await persistTransition('overdue', {
                    nextCheckpointAt: null,
                    linkedEvidence: evaluation.qualifyingEvidence,
                });
                const missingLabels = evaluation.missingWorkerIds
                    .map(id => formatWorkerLabel(id, options?.memberNames))
                    .join(', ');
                const body = lang === 'es'
                    ? `Plazo vencido para meta #${currentGoal.id} (${currentGoal.objective}) en ${projectName}. ${evaluation.totalHours}h registradas; faltan horas de: ${missingLabels}.`
                    : `Goal #${currentGoal.id} (${currentGoal.objective}) on ${projectName} is overdue. ${evaluation.totalHours}h logged; missing hours from: ${missingLabels}.`;
                await enqueueOnce({
                    nodeId: currentGoal.nodeId,
                    packId: currentGoal.packId,
                    scopeKind: currentGoal.scopeKind,
                    scopeRef: currentGoal.scopeRef,
                    version: 1,
                    effectKey: `goal:${currentGoal.id}:${currentGoal.revision}:overdue:digest`,
                    goal: { id: currentGoal.id, revision: currentGoal.revision },
                    source: options?.source ?? defaultSource(currentGoal, `goal-${currentGoal.id}-overdue`),
                    coordinatorId: currentGoal.coordinatorId,
                    recipientId: currentGoal.coordinatorId,
                    purpose: 'digest',
                    channel,
                    body,
                    releaseAt: nowIso,
                    expiresAt: computeExpiresAt(nowIso),
                });
            }
        } else if (isCheckpointDue && currentGoal.nextCheckpointAt) {
            const checkpointLabel = currentGoal.nextCheckpointAt.slice(0, 10);
            const expiresMs = Math.min(Date.parse(computeExpiresAt(nowIso)), deadlineMs);
            const reminderExpiresAt = new Date(expiresMs).toISOString();

            for (const workerId of evaluation.missingWorkerIds) {
                if (!isMemberAuthorizedForOutreach(workerId, options?.authorization)) continue;
                const body = lang === 'es'
                    ? `¿Cuántas horas trabajaste hoy en ${projectName}?`
                    : `How many hours on ${projectName} today?`;
                await enqueueOnce({
                    nodeId: currentGoal.nodeId,
                    packId: currentGoal.packId,
                    scopeKind: currentGoal.scopeKind,
                    scopeRef: currentGoal.scopeRef,
                    version: 1,
                    effectKey: `goal:${currentGoal.id}:${currentGoal.revision}:member:${workerId}:checkpoint:${checkpointLabel}`,
                    goal: { id: currentGoal.id, revision: currentGoal.revision },
                    source: options?.source ?? defaultSource(currentGoal, `goal-${currentGoal.id}-checkpoint-${checkpointLabel}`),
                    coordinatorId: currentGoal.coordinatorId,
                    recipientId: workerId,
                    purpose: 'missing_fact',
                    missingFactField: 'hours',
                    channel,
                    body,
                    releaseAt: nowIso,
                    expiresAt: reminderExpiresAt,
                });
            }
        }
    } else if (evaluation.kind === 'inspection_readiness') {
        if (evaluation.satisfied) {
            if (currentGoal.status !== 'completed') {
                await persistTransition('completed', {
                    nextCheckpointAt: null,
                    linkedEvidence: evaluation.qualifyingEvidence,
                });
                const body = lang === 'es'
                    ? `Meta #${currentGoal.id} completada en ${projectName} (${currentGoal.objective}): el encargado autorizado confirmó que está listo.`
                    : `Completed goal #${currentGoal.id} on ${projectName} (${currentGoal.objective}): authorized lead confirmed readiness.`;
                await enqueueOnce({
                    nodeId: currentGoal.nodeId,
                    packId: currentGoal.packId,
                    scopeKind: currentGoal.scopeKind,
                    scopeRef: currentGoal.scopeRef,
                    version: 1,
                    effectKey: `goal:${currentGoal.id}:${currentGoal.revision}:result:completed`,
                    goal: { id: currentGoal.id, revision: currentGoal.revision },
                    source: options?.source ?? defaultSource(currentGoal, `goal-${currentGoal.id}-completed`),
                    coordinatorId: currentGoal.coordinatorId,
                    recipientId: currentGoal.coordinatorId,
                    purpose: 'digest',
                    channel,
                    body,
                    releaseAt: nowIso,
                    expiresAt: computeExpiresAt(nowIso),
                });
            }
        } else if (currentGoal.status === 'completed') {
            const hasBlockers = evaluation.activeBlockers.length > 0;
            const reopenedStatus: GoalStatus = hasBlockers
                ? 'blocked'
                : isPastDeadline
                    ? 'overdue'
                    : 'active';
            await persistTransition(reopenedStatus, {
                nextCheckpointAt: isPastDeadline ? null : currentGoal.nextCheckpointAt,
                linkedEvidence: [],
            });
            if (hasBlockers) {
                for (const blocker of evaluation.activeBlockers) {
                    const body = lang === 'es'
                        ? `Meta #${currentGoal.id} (${currentGoal.objective}) en ${projectName} se reabrió por bloqueo: "${blocker.signal.quote}". ¿Autorizas una acción?`
                        : `Goal #${currentGoal.id} (${currentGoal.objective}) on ${projectName} reopened due to blocker: "${blocker.signal.quote}". How would you like to proceed?`;
                    await enqueueOnce({
                        nodeId: currentGoal.nodeId,
                        packId: currentGoal.packId,
                        scopeKind: currentGoal.scopeKind,
                        scopeRef: currentGoal.scopeRef,
                        version: 1,
                        effectKey: `goal:${currentGoal.id}:blocker:${blocker.key}:rev:${currentGoal.revision}`,
                        goal: { id: currentGoal.id, revision: currentGoal.revision },
                        source: blocker.event.source,
                        coordinatorId: currentGoal.coordinatorId,
                        recipientId: currentGoal.coordinatorId,
                        purpose: 'blocker',
                        channel,
                        body,
                        releaseAt: nowIso,
                        expiresAt: computeExpiresAt(nowIso),
                    });
                }
            } else {
                const body = lang === 'es'
                    ? `Meta #${currentGoal.id} (${currentGoal.objective}) en ${projectName} se reabrió porque se retiró o actualizó la confirmación de inspección.`
                    : `Goal #${currentGoal.id} (${currentGoal.objective}) on ${projectName} reopened after readiness confirmation was retracted or updated.`;
                await enqueueOnce({
                    nodeId: currentGoal.nodeId,
                    packId: currentGoal.packId,
                    scopeKind: currentGoal.scopeKind,
                    scopeRef: currentGoal.scopeRef,
                    version: 1,
                    effectKey: `goal:${currentGoal.id}:${currentGoal.revision}:reopened`,
                    goal: { id: currentGoal.id, revision: currentGoal.revision },
                    source: options?.source ?? defaultSource(currentGoal, `goal-${currentGoal.id}-reopened`),
                    coordinatorId: currentGoal.coordinatorId,
                    recipientId: currentGoal.coordinatorId,
                    purpose: 'digest',
                    channel,
                    body,
                    releaseAt: nowIso,
                    expiresAt: computeExpiresAt(nowIso),
                });
            }
        } else if (isPastDeadline) {
            if (currentGoal.status !== 'overdue') {
                await persistTransition('overdue', {
                    nextCheckpointAt: null,
                    linkedEvidence: evaluation.qualifyingEvidence,
                });
                const blockerSummary = evaluation.activeBlockers.length > 0
                    ? ` Blockers: ${evaluation.activeBlockers.map(b => `"${b.signal.quote}"`).join(', ')}.`
                    : '';
                const body = lang === 'es'
                    ? `Plazo vencido para meta #${currentGoal.id} (${currentGoal.objective}) en ${projectName} sin confirmación del encargado.${blockerSummary}`
                    : `Goal #${currentGoal.id} (${currentGoal.objective}) on ${projectName} is overdue without authorized lead readiness confirmation.${blockerSummary}`;
                await enqueueOnce({
                    nodeId: currentGoal.nodeId,
                    packId: currentGoal.packId,
                    scopeKind: currentGoal.scopeKind,
                    scopeRef: currentGoal.scopeRef,
                    version: 1,
                    effectKey: `goal:${currentGoal.id}:${currentGoal.revision}:overdue:digest`,
                    goal: { id: currentGoal.id, revision: currentGoal.revision },
                    source: options?.source ?? defaultSource(currentGoal, `goal-${currentGoal.id}-overdue`),
                    coordinatorId: currentGoal.coordinatorId,
                    recipientId: currentGoal.coordinatorId,
                    purpose: 'digest',
                    channel,
                    body,
                    releaseAt: nowIso,
                    expiresAt: computeExpiresAt(nowIso),
                });
            }
        } else if (evaluation.activeBlockers.length > 0) {
            if (currentGoal.status !== 'blocked') {
                await persistTransition('blocked', {
                    linkedEvidence: evaluation.qualifyingEvidence,
                });
            }
            for (const blocker of evaluation.activeBlockers) {
                const body = lang === 'es'
                    ? `Bloqueo en ${projectName} (${currentGoal.objective}): "${blocker.signal.quote}". ¿Puedes autorizar cómo resolverlo?`
                    : `${projectName} (${currentGoal.objective}) is blocked: "${blocker.signal.quote}". Can you authorize next steps?`;
                await enqueueOnce({
                    nodeId: currentGoal.nodeId,
                    packId: currentGoal.packId,
                    scopeKind: currentGoal.scopeKind,
                    scopeRef: currentGoal.scopeRef,
                    version: 1,
                    effectKey: `goal:${currentGoal.id}:blocker:${blocker.key}`,
                    goal: { id: currentGoal.id, revision: currentGoal.revision },
                    source: blocker.event.source,
                    coordinatorId: currentGoal.coordinatorId,
                    recipientId: currentGoal.coordinatorId,
                    purpose: 'blocker',
                    channel,
                    body,
                    releaseAt: nowIso,
                    expiresAt: computeExpiresAt(nowIso),
                });
            }
        } else {
            if (currentGoal.status === 'blocked') {
                await persistTransition('active', {
                    linkedEvidence: evaluation.qualifyingEvidence,
                });
            }
            if (isCheckpointDue && currentGoal.nextCheckpointAt) {
                const checkpointLabel = currentGoal.nextCheckpointAt.slice(0, 10);
                const expiresMs = Math.min(Date.parse(computeExpiresAt(nowIso)), deadlineMs);
                const reminderExpiresAt = new Date(expiresMs).toISOString();
                const milestoneDesc = evaluation.milestone ?? currentGoal.objective;

                for (const leadId of effectiveLeadIds) {
                    if (leadId === currentGoal.coordinatorId) continue;
                    if (!isMemberAuthorizedForOutreach(leadId, options?.authorization)) continue;
                    const body = lang === 'es'
                        ? `¿Está listo "${milestoneDesc}" en ${projectName} para inspección?`
                        : `Is "${milestoneDesc}" on ${projectName} ready for inspection?`;
                    await enqueueOnce({
                        nodeId: currentGoal.nodeId,
                        packId: currentGoal.packId,
                        scopeKind: currentGoal.scopeKind,
                        scopeRef: currentGoal.scopeRef,
                        version: 1,
                        effectKey: `goal:${currentGoal.id}:${currentGoal.revision}:member:${leadId}:checkpoint:${checkpointLabel}`,
                        goal: { id: currentGoal.id, revision: currentGoal.revision },
                        source: options?.source ?? defaultSource(currentGoal, `goal-${currentGoal.id}-checkpoint-${checkpointLabel}`),
                        coordinatorId: currentGoal.coordinatorId,
                        recipientId: leadId,
                        purpose: 'missing_fact',
                        missingFactField: 'readiness',
                        channel,
                        body,
                        releaseAt: nowIso,
                        expiresAt: reminderExpiresAt,
                    });
                }
            }
        }
    }

    const blockers: BlockerSignal[] | undefined = 'activeBlockers' in evaluation && evaluation.activeBlockers.length > 0
        ? evaluation.activeBlockers.map(b => b.signal)
        : undefined;

    return {
        goal: currentGoal,
        newIntents,
        assessment: {
            nodeId: currentGoal.nodeId,
            packId: currentGoal.packId,
            coordinatorId: currentGoal.coordinatorId,
            scopeKind: currentGoal.scopeKind,
            scopeRef: currentGoal.scopeRef,
            version: 1,
            goalId: currentGoal.id,
            expectedRevision: currentGoal.revision,
            ...(options?.source ? { source: options.source } : {}),
            status: currentGoal.status,
            evidence: currentGoal.linkedEvidence,
            ...(blockers ? { blockers } : {}),
            outstanding: currentGoal.status === 'completed' ? [] : evaluation.outstanding,
            nextCheckpointAt: currentGoal.nextCheckpointAt,
        },
    };
}

/**
 * Reconcile project goals against cumulative manager PlanInstructions, arriving EvidenceEvents, and clock checkpoints.
 * Enforces the hard messaging rule: plan creation, amendments, conflict clarifications, resolutions, and cancellations
 * emit ZERO outbound intents to crew.
 */
export async function reconcileProjectGoals(
    storage: HarnessStorage,
    tenant: Tenant,
    coordinatorId: number,
    scopeInfo: { scopeKind: Scope['scopeKind']; scopeRef: string; projectName: string },
    instructions: readonly CoordinatorPlanInstruction[],
    nowIso: string,
    options?: ReconcileOptions,
): Promise<ReconcileProjectResult> {
    const scope: CoordinationScope = {
        nodeId: tenant.nodeId,
        packId: tenant.packId,
        coordinatorId,
        scopeKind: scopeInfo.scopeKind,
        scopeRef: scopeInfo.scopeRef,
    };

    const existingGoals = await storage.listGoals(scope);
    const state = await loadProjectPlanState(storage, scope, existingGoals);

    if (!isCoordinatorInScope(scope.scopeRef, options?.authorization)) {
        return {
            goals: existingGoals,
            newIntents: [],
            assessments: [],
            plan: state.plan,
            skippedReason: 'lost_supervisory_scope',
        };
    }

    const timeZone = options?.timeZone ?? 'UTC';
    const lang = options?.language ?? options?.lang ?? 'en';
    const channel = options?.channel ?? 'whatsapp';

    let plan = state.plan;
    const goalKeyToId = { ...state.goalKeyToId };
    const emitted = options?.emittedEffectKeys ?? new Set<string>(state.emittedEffectKeys);

    const goalsById = new Map<number, CoordinationGoal>();
    let maxGoalId = 0;
    for (const g of existingGoals) {
        goalsById.set(g.id, g);
        if (g.id > maxGoalId) maxGoalId = g.id;
    }

    const newIntents: OutboundIntent[] = [];
    const emitPlanIntent = async (intent: OutboundIntent) => {
        if (emitted.has(intent.effectKey)) return;
        emitted.add(intent.effectKey);
        newIntents.push(intent);
        await storage.enqueue(intent);
    };

    for (const inst of instructions) {
        if (plan.history.some(entry => entry.deltaId === inst.deltaId)) {
            continue;
        }

        const reduced = reducePlan(plan, inst);
        plan = reduced.plan;

        const instSource: SourceRef = options?.source ?? {
            provider: 'harness',
            accountId: `node-${scope.nodeId}`,
            eventId: inst.sourceMessageId || inst.deltaId,
        };

        if (inst.kind === 'add') {
            const numericId = inst.numericGoalId !== undefined
                ? inst.numericGoalId
                : /^\d+$/.test(inst.goalId) && !goalsById.has(Number(inst.goalId))
                    ? Number(inst.goalId)
                    : maxGoalId + 1;
            if (numericId > maxGoalId) maxGoalId = numericId;
            goalKeyToId[inst.goalId] = numericId;
            goalKeyToId[String(numericId)] = numericId;

            const inferred = inst.workflowTemplate
                ? (inst.workflowTemplate === 'collect_crew_hours'
                    ? { kind: 'collect_crew_hours' as const }
                    : inst.workflowTemplate === 'inspection_readiness'
                        ? { kind: 'inspection_readiness' as const }
                        : { kind: 'unsupported' as const, reason: 'Unsupported template' })
                : inferConstructionWorkflow(inst.terms.objective, inst.terms.completionRule);

            const workflowTemplate = inferred.kind === 'unsupported'
                ? 'clarification_needed'
                : inferred.kind;
            const workflow = resolvePinnedWorkflow(workflowTemplate, options?.config);

            const timing = resolveDeadlineAndPeriod(
                inst.terms.deadlineAt,
                inst.effectiveAt || nowIso,
                timeZone,
                inst.period,
            );
            const assignedAt = inst.effectiveAt || nowIso;

            let participants: CoordinationGoal['participants'];
            if (inst.participants) {
                participants = inst.participants.map(p => ({
                    memberId: p.memberId,
                    role: p.role,
                    assignedAt: p.assignedAt ?? assignedAt,
                }));
            } else if (workflowTemplate === 'collect_crew_hours' && options?.rosterCrewIds?.length) {
                participants = options.rosterCrewIds.map(memberId => ({
                    memberId,
                    role: 'crew',
                    assignedAt,
                }));
            } else if (workflowTemplate === 'inspection_readiness' && inst.terms.ownerId > 0 && inst.terms.ownerId !== coordinatorId) {
                participants = [{
                    memberId: inst.terms.ownerId,
                    role: 'lead',
                    assignedAt,
                }];
            } else {
                participants = [];
            }

            const completionRule = buildCompletionRulePayload(
                workflowTemplate,
                inst.terms.objective,
                inst.terms.completionRule,
                inst.terms.deadlineAt,
                inst.goalId,
                inst.completionRuleObject,
            );

            const candidateGoal: CoordinationGoal = {
                ...scope,
                id: numericId,
                revision: 1,
                workflow,
                objective: inst.terms.objective,
                ownerId: inst.terms.ownerId > 0 ? inst.terms.ownerId : null,
                participants,
                period: timing.period,
                deadlineAt: timing.deadlineAt,
                nextCheckpointAt: inst.nextCheckpointAt !== undefined ? inst.nextCheckpointAt : timing.nextCheckpointAt,
                completionRule,
                status: 'active',
                linkedEvidence: [],
            };

            const activation = determineGoalActivation(candidateGoal, options?.authorization);
            const initialGoal: CoordinationGoal = activation.ready
                ? candidateGoal
                : { ...candidateGoal, status: 'draft', nextCheckpointAt: null };

            await storage.saveGoal(initialGoal, null);
            goalsById.set(initialGoal.id, initialGoal);

            if (!activation.ready && activation.reason) {
                await emitPlanIntent({
                    nodeId: scope.nodeId,
                    packId: scope.packId,
                    scopeKind: scope.scopeKind,
                    scopeRef: scope.scopeRef,
                    version: 1,
                    effectKey: `goal:${initialGoal.id}:${initialGoal.revision}:clarification:${activation.reason}`,
                    goal: { id: initialGoal.id, revision: initialGoal.revision },
                    source: instSource,
                    coordinatorId,
                    recipientId: plan.managerId,
                    purpose: 'clarification',
                    channel,
                    body: formatDraftClarificationBody(
                        initialGoal,
                        scopeInfo.projectName,
                        activation.reason,
                        lang,
                        options?.rosterCrewIds,
                        options?.memberNames,
                    ),
                    releaseAt: nowIso,
                    expiresAt: computeExpiresAt(nowIso),
                });
            }
            continue;
        }

        const targetId = goalKeyToId[inst.goalId] ?? (/^\d+$/.test(inst.goalId) ? Number(inst.goalId) : undefined);
        const existingGoal = targetId !== undefined ? goalsById.get(targetId) : undefined;
        if (!existingGoal) continue;

        if (reduced.managerQuestion) {
            const questionBody = formatConflictQuestion(reduced.managerQuestion, plan, lang);
            await emitPlanIntent({
                nodeId: scope.nodeId,
                packId: scope.packId,
                scopeKind: scope.scopeKind,
                scopeRef: scope.scopeRef,
                version: 1,
                effectKey: `clarification:${scope.scopeKind}:${scope.scopeRef}:pending:${reduced.managerQuestion.pendingId}`,
                goal: { id: existingGoal.id, revision: existingGoal.revision },
                source: instSource,
                coordinatorId,
                recipientId: reduced.managerQuestion.recipientId,
                purpose: 'clarification',
                channel,
                body: questionBody,
                releaseAt: nowIso,
                expiresAt: computeExpiresAt(nowIso),
            });
            continue;
        }

        const nextPlanGoal = plan.goals[inst.goalId];
        if (!nextPlanGoal) continue;

        if (inst.kind === 'cancel') {
            if (existingGoal.status !== 'cancelled') {
                const cancelledGoal: CoordinationGoal = {
                    ...existingGoal,
                    revision: existingGoal.revision + 1,
                    status: 'cancelled',
                    nextCheckpointAt: null,
                };
                if (await storage.saveGoal(cancelledGoal, existingGoal.revision)) {
                    goalsById.set(cancelledGoal.id, cancelledGoal);
                }
            }
            continue;
        }

        if (inst.kind === 'resolve' && !inst.accept) {
            continue;
        }

        const rawDeadlineChanged = nextPlanGoal.deadlineAt !== extractRawDeadlineTerm(existingGoal);
        const objectiveChanged = nextPlanGoal.objective !== existingGoal.objective;
        const ownerChanged = (nextPlanGoal.ownerId > 0 ? nextPlanGoal.ownerId : null) !== existingGoal.ownerId;
        const ruleChanged = nextPlanGoal.completionRule !== extractRawCompletionRuleTerm(existingGoal);
        const participantsChanged = inst.participants !== undefined;

        if (!rawDeadlineChanged && !objectiveChanged && !ownerChanged && !ruleChanged && !participantsChanged) {
            continue;
        }

        const timing = rawDeadlineChanged
            ? resolveDeadlineAndPeriod(nextPlanGoal.deadlineAt, inst.effectiveAt || nowIso, timeZone, inst.period)
            : {
                deadlineAt: existingGoal.deadlineAt,
                period: inst.period ?? existingGoal.period,
                nextCheckpointAt: inst.nextCheckpointAt !== undefined ? inst.nextCheckpointAt : existingGoal.nextCheckpointAt,
            };

        const inferred = inst.workflowTemplate
            ? (inst.workflowTemplate === 'collect_crew_hours'
                ? { kind: 'collect_crew_hours' as const }
                : inst.workflowTemplate === 'inspection_readiness'
                    ? { kind: 'inspection_readiness' as const }
                    : { kind: 'unsupported' as const, reason: 'Unsupported template' })
            : (objectiveChanged || ruleChanged || existingGoal.status === 'draft')
                ? inferConstructionWorkflow(nextPlanGoal.objective, nextPlanGoal.completionRule)
                : { kind: existingGoal.workflow.template as 'collect_crew_hours' | 'inspection_readiness' };

        const nextTemplate = inferred.kind === 'unsupported'
            ? 'clarification_needed'
            : inferred.kind;
        const nextWorkflow = nextTemplate === existingGoal.workflow.template
            ? existingGoal.workflow
            : resolvePinnedWorkflow(nextTemplate, options?.config);

        const assignedAt = inst.effectiveAt || nowIso;
        let nextParticipants = existingGoal.participants;
        if (inst.participants) {
            nextParticipants = inst.participants.map(p => ({
                memberId: p.memberId,
                role: p.role,
                assignedAt: p.assignedAt ?? assignedAt,
            }));
        } else if (ownerChanged && nextTemplate === 'inspection_readiness') {
            const nonLeadParticipants = existingGoal.participants.filter(
                p => p.role !== 'lead' && p.memberId !== existingGoal.ownerId,
            );
            nextParticipants = nextPlanGoal.ownerId > 0 && nextPlanGoal.ownerId !== coordinatorId
                ? [...nonLeadParticipants, { memberId: nextPlanGoal.ownerId, role: 'lead', assignedAt }]
                : nonLeadParticipants;
        }

        const nextCompletionRule = buildCompletionRulePayload(
            nextTemplate,
            nextPlanGoal.objective,
            nextPlanGoal.completionRule,
            nextPlanGoal.deadlineAt,
            inst.goalId,
            inst.completionRuleObject ?? (
                !objectiveChanged && !ruleChanged && isObjectRecord(existingGoal.completionRule)
                    ? existingGoal.completionRule
                    : undefined
            ),
        );

        let nextStatus = existingGoal.status;
        if (existingGoal.status === 'overdue' && Date.parse(timing.deadlineAt) > Date.parse(nowIso)) {
            nextStatus = 'active';
        }

        const amendedCandidate: CoordinationGoal = {
            ...existingGoal,
            revision: existingGoal.revision + 1,
            workflow: nextWorkflow,
            objective: nextPlanGoal.objective,
            ownerId: nextPlanGoal.ownerId > 0 ? nextPlanGoal.ownerId : null,
            participants: nextParticipants,
            period: timing.period,
            deadlineAt: timing.deadlineAt,
            nextCheckpointAt: timing.nextCheckpointAt,
            completionRule: nextCompletionRule,
            status: nextStatus === 'draft' ? 'active' : nextStatus,
        };

        const activation = determineGoalActivation(amendedCandidate, options?.authorization);
        const finalAmended: CoordinationGoal = activation.ready
            ? amendedCandidate
            : { ...amendedCandidate, status: 'draft', nextCheckpointAt: null };

        if (await storage.saveGoal(finalAmended, existingGoal.revision)) {
            goalsById.set(finalAmended.id, finalAmended);
        }
    }

    const events = await storage.listEvidence(scope);
    const orderedGoals = [...goalsById.values()].sort((a, b) => a.id - b.id);
    const updatedGoals: CoordinationGoal[] = [];
    const assessments: GoalAssessment[] = [];
    // Hard Messaging Rule: plan edits (instructions.length > 0) evaluate existing evidence silently for crew without sending crew checkpoint nudges.
    const isPlanMutationTurn = instructions.length > 0 || Boolean(options?.suppressCrewOutreach);

    for (const goal of orderedGoals) {
        const planKey = extractPlanKey(goal) ?? String(goal.id);
        const pendingForGoal = plan.pending.filter(item => item.goalId === planKey || item.goalId === String(goal.id));

        if (pendingForGoal.length > 0) {
            updatedGoals.push(goal);
            assessments.push({
                nodeId: goal.nodeId,
                packId: goal.packId,
                coordinatorId: goal.coordinatorId,
                scopeKind: goal.scopeKind,
                scopeRef: goal.scopeRef,
                version: 1,
                goalId: goal.id,
                expectedRevision: goal.revision,
                status: goal.status,
                evidence: goal.linkedEvidence,
                outstanding: pendingForGoal.map(p => `pending_clarification:${p.change.field}`),
                nextCheckpointAt: goal.nextCheckpointAt,
            });
            continue;
        }

        const reconciled = await reconcileGoal(storage, goal, events, nowIso, scopeInfo.projectName, {
            ...options,
            suppressCrewOutreach: isPlanMutationTurn,
            emittedEffectKeys: emitted,
        });
        updatedGoals.push(reconciled.goal);
        newIntents.push(...reconciled.newIntents);
        assessments.push(reconciled.assessment);
    }

    await saveProjectPlanState(storage, scope, {
        plan,
        goalKeyToId,
        emittedEffectKeys: [...emitted],
    });

    return { goals: updatedGoals, newIntents, assessments, plan };
}

/**
 * Apply a single manager PlanInstruction to a project scope and reconcile affected goals.
 */
export async function applyPlanInstruction(
    storage: HarnessStorage,
    tenant: Tenant,
    coordinatorId: number,
    scopeInfo: { scopeKind: Scope['scopeKind']; scopeRef: string; projectName: string },
    instruction: CoordinatorPlanInstruction,
    nowIso: string,
    options?: ReconcileOptions,
): Promise<ReconcileProjectResult> {
    return reconcileProjectGoals(storage, tenant, coordinatorId, scopeInfo, [instruction], nowIso, options);
}

/**
 * Build a comprehensive portfolio summary across all supervised projects (including zero-goal projects),
 * collapsing authoritative evidence so edited or retracted records are never double-counted.
 */
export async function buildForemanPortfolio(
    storage: HarnessStorage,
    tenant: Tenant,
    coordinatorId: number,
    projectScopes: readonly { scopeKind: Scope['scopeKind']; scopeRef: string; projectName: string }[],
    memberNames?: Readonly<Record<number, string>>,
    options?: { config?: ConstructionConfig; authorization?: ScopeAuthorization },
): Promise<ForemanPortfolio> {
    const projects: ForemanPortfolioProject[] = [];

    for (const scopeInfo of projectScopes) {
        if (!isCoordinatorInScope(scopeInfo.scopeRef, options?.authorization)) {
            continue;
        }

        const scope: CoordinationScope = {
            nodeId: tenant.nodeId,
            packId: tenant.packId,
            coordinatorId,
            scopeKind: scopeInfo.scopeKind,
            scopeRef: scopeInfo.scopeRef,
        };

        const goals = await storage.listGoals(scope);
        const rawEvents = await storage.listEvidence(scope);
        const { active } = collapseAuthoritativeEvidence(rawEvents);
        const planState = await loadProjectPlanState(storage, scope, goals);

        const blockers: ForemanPortfolioProject['blockers'] = [];
        const seenBlockerKeys = new Set<string>();
        const completedGoals: ForemanPortfolioProject['completedGoals'] = [];
        const outstandingItems: string[] = [];
        const ownersMap = new Map<number, { memberId: number; role: string; name?: string }>();
        const pendingManagerClarifications: ForemanPortfolioProject['pendingManagerClarifications'] = [];

        let recentHours = 0;
        const recentReportsCount = active.length;
        const lastActivityAt = active.length > 0 ? active[active.length - 1].occurredAt : null;

        const scopeActiveBlockers = new Map<string, EvidenceEvent>();
        for (const event of active) {
            if (event.hours !== null && typeof event.hours === 'number' && Number.isFinite(event.hours) && event.hours > 0) {
                recentHours += event.hours;
            }
            if (event.blocker) {
                const bKey = event.blocker.quote.trim().toLowerCase().replace(/\s+/g, ' ') || 'blocker';
                if (event.blocker.state === 'reported') {
                    scopeActiveBlockers.set(bKey, event);
                } else if (event.blocker.state === 'resolved') {
                    if (!event.blocker.quote.trim()) {
                        scopeActiveBlockers.clear();
                    } else {
                        scopeActiveBlockers.delete(bKey);
                    }
                }
            }
        }

        for (const pending of planState.plan.pending) {
            const numericGoalId = planState.goalKeyToId[pending.goalId]
                ?? (/^\d+$/.test(pending.goalId) ? Number(pending.goalId) : 0);
            const planGoal = planState.plan.goals[pending.goalId];
            pendingManagerClarifications.push({
                pendingId: pending.id,
                goalId: numericGoalId,
                objective: planGoal?.objective ?? pending.goalId,
                field: pending.change.field,
                currentValue: planGoal?.[pending.change.field],
                proposedValue: pending.change.value,
            });
        }

        for (const goal of goals) {
            if (goal.status === 'cancelled') continue;

            if (goal.ownerId !== null && isMemberAuthorizedForOutreach(goal.ownerId, options?.authorization)) {
                ownersMap.set(goal.ownerId, {
                    memberId: goal.ownerId,
                    role: 'owner',
                    ...(memberNames?.[goal.ownerId] ? { name: memberNames[goal.ownerId] } : {}),
                });
            }
            for (const p of goal.participants) {
                if (!isMemberAuthorizedForOutreach(p.memberId, options?.authorization)) continue;
                if (!ownersMap.has(p.memberId)) {
                    ownersMap.set(p.memberId, {
                        memberId: p.memberId,
                        role: p.role,
                        ...(memberNames?.[p.memberId] ? { name: memberNames[p.memberId] } : {}),
                    });
                }
            }

            if (goal.status === 'completed') {
                completedGoals.push({
                    goalId: goal.id,
                    objective: goal.objective,
                    linkedEvidence: goal.linkedEvidence,
                });
                continue;
            }

            const evaluation = evaluateConstructionGoal(goal, rawEvents, {
                config: options?.config,
                assignedParticipantIds: options?.authorization?.assignedCrewIds,
                authorizedLeadIds: options?.authorization?.authorizedLeadIds,
                memberNames,
            });
            if ('activeBlockers' in evaluation && evaluation.activeBlockers.length > 0) {
                for (const b of evaluation.activeBlockers) {
                    const dedup = `${goal.id}:${b.key}`;
                    if (!seenBlockerKeys.has(dedup)) {
                        seenBlockerKeys.add(dedup);
                        scopeActiveBlockers.delete(b.key);
                        blockers.push({
                            goalId: goal.id,
                            objective: goal.objective,
                            quote: b.signal.quote,
                            workerId: b.event.actorId,
                        });
                    }
                }
            }

            if (evaluation.outstanding.length > 0) {
                for (const item of evaluation.outstanding) {
                    outstandingItems.push(`Goal #${goal.id} (${goal.objective}): ${item}`);
                }
            }
        }

        for (const [, ev] of scopeActiveBlockers) {
            if (ev.blocker) {
                blockers.push({
                    goalId: 0,
                    objective: scopeInfo.projectName,
                    quote: ev.blocker.quote,
                    workerId: ev.actorId,
                });
            }
        }

        projects.push({
            nodeId: tenant.nodeId,
            packId: tenant.packId,
            coordinatorId,
            scopeKind: scope.scopeKind,
            scopeRef: scope.scopeRef,
            projectName: scopeInfo.projectName,
            goals,
            recentHours: Math.round(recentHours * 100) / 100,
            recentReportsCount,
            lastActivityAt,
            blockers,
            completedGoals,
            outstandingItems,
            owners: [...ownersMap.values()],
            pendingManagerClarifications,
        });
    }

    const totalHours = Math.round(projects.reduce((sum, p) => sum + p.recentHours, 0) * 100) / 100;
    const totalReports = projects.reduce((sum, p) => sum + p.recentReportsCount, 0);
    const totalBlockers = projects.reduce((sum, p) => sum + p.blockers.length, 0);
    const totalCompleted = projects.reduce((sum, p) => sum + p.completedGoals.length, 0);
    const totalClarifications = projects.reduce((sum, p) => sum + p.pendingManagerClarifications.length, 0);

    const projectLines = projects.map(p => {
        const parts = [`${p.projectName}: ${p.recentHours}h (${p.recentReportsCount} reports)`];
        if (p.completedGoals.length > 0) parts.push(`${p.completedGoals.length} completed`);
        if (p.blockers.length > 0) parts.push(`${p.blockers.length} blocked`);
        if (p.outstandingItems.length > 0) parts.push(`${p.outstandingItems.length} outstanding`);
        if (p.pendingManagerClarifications.length > 0) parts.push(`${p.pendingManagerClarifications.length} decision due`);
        return parts.join(' · ');
    });

    const header = `Portfolio summary for Coordinator #${coordinatorId}: ${projects.length} projects, ${totalHours}h reported (${totalReports} reports), ${totalCompleted} completed, ${totalBlockers} active blockers${totalClarifications > 0 ? `, ${totalClarifications} clarifications due` : ''}.`;
    const summaryText = projectLines.length > 0 ? `${header}\n${projectLines.join('\n')}` : header;

    return {
        coordinatorId,
        nodeId: tenant.nodeId,
        packId: tenant.packId,
        projects,
        summaryText,
    };
}
