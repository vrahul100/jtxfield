import type { z } from 'zod';
import { collapseAuthoritativeEvidence } from '../services/foremanAgent/evaluators.js';
import {
    isQuietHours,
    timeZoneOffsetMs,
    zonedDayBounds,
    zonedHourMinute,
} from '../services/foremanAgent/time.js';
import type { ChannelAdapter, Participant } from './channels.js';
import type { DispatchDependencies, DispatchPolicyDecision } from './delivery.js';
import type {
    ActorSession,
    ActorSessionKey,
    CoordinationDelivery,
    CoordinationGoal,
    CoordinationJob,
    HarnessStorage,
} from './storage.js';
import { normalizeLanguage } from './translate.js';
import type { CoordinationScope, EvidenceEvent, OutboundIntent, Tenant } from './types.js';
import {
    type ConstructionWorkflow,
    type constructionConfig,
    resolveWorkflow,
} from './workflows.js';

export const DEFAULT_SNOOZE_DURATION_MS = 8 * 60 * 60 * 1000;

export type WorkLogField = 'hours' | 'photo' | 'project' | 'description';

export interface PolicyJobReader {
    listJobs?(scope: CoordinationScope): Promise<CoordinationJob[]>;
    listDeliveries?(scope: CoordinationScope, jobId: number): Promise<CoordinationDelivery[]>;
}

export interface PolicyEvaluationContext {
    now: Date;
    goal: CoordinationGoal | null;
    evidence: EvidenceEvent[];
}

export type PackPolicyRule = (
    intent: OutboundIntent,
    context: PolicyEvaluationContext,
) => Promise<DispatchPolicyDecision | null> | DispatchPolicyDecision | null;

export interface ConstructionDispatchPolicyOptions {
    storage: Pick<HarnessStorage, 'getSession'> & PolicyJobReader;
    resolveTimeZone?: (tenant: Tenant) => Promise<string> | string;
    timeZone?: string;
    constructionConfig?: z.infer<typeof constructionConfig>;
    resolveParticipant?: (tenant: Tenant, memberId: number) => Promise<Participant | null> | Participant | null;
    adapters?: Partial<Record<OutboundIntent['channel'], ChannelAdapter>>;
    scopes?: CoordinationScope[];
    maxNudgesPerShift?: number;
    maxOpenRelaysPerDay?: number;
    snoozePurposes?: OutboundIntent['purpose'][];
    isAuthorized?: (intent: OutboundIntent, goal: CoordinationGoal | null) => Promise<boolean> | boolean;
    isCriticalUrgency?: (intent: OutboundIntent) => boolean;
    isEvidenceSatisfied?: (
        intent: OutboundIntent,
        context: PolicyEvaluationContext,
    ) => Promise<boolean> | boolean;
    countOpenRelaysToday?: (
        intent: OutboundIntent,
        dayBounds: { start: Date; end: Date; label: string },
    ) => Promise<number>;
    packRules?: PackPolicyRule[];
}

const SNOOZE_COMMAND_PATTERN = /^(?:busy|driving|stop|ocupad[oa]|manejando|conduciendo|alto|parar)[.!?\s]*$/i;

const QUIET_HOURS_GATED_PURPOSES = new Set<OutboundIntent['purpose']>([
    'missing_fact',
    'relay',
    'planning',
    'digest',
    'blocker',
]);

export function parseSnoozeCommand(text: string): boolean {
    return SNOOZE_COMMAND_PATTERN.test(text.trim());
}

/**
 * Compute the next 06:30 local timestamp in the node's IANA timezone,
 * handling both evening (18:00–23:59 -> tomorrow 06:30) and early morning (00:00–06:29 -> today 06:30)
 * as well as DST transitions.
 */
export function nextQuietHoursRelease(timeZone: string, now: Date): Date {
    const { hour, minute } = zonedHourMinute(timeZone, now);
    const totalMinutes = hour * 60 + minute;
    const todayBounds = zonedDayBounds(timeZone, now);

    const targetDateLabel = totalMinutes >= 18 * 60
        ? zonedDayBounds(timeZone, new Date(todayBounds.end.getTime() + 60_000)).label
        : todayBounds.label;

    const utcGuess = new Date(`${targetDateLabel}T06:30:00.000Z`);
    const pass1 = new Date(utcGuess.getTime() - timeZoneOffsetMs(timeZone, utcGuess));
    return new Date(utcGuess.getTime() - timeZoneOffsetMs(timeZone, pass1));
}

function emptySession(key: ActorSessionKey): ActorSession {
    return {
        ...key,
        revision: 1,
        context: null,
        pendingTurn: null,
        lastUndoableAction: null,
        recentTurns: [],
        recentTargets: [],
        nudgeCount: 0,
        lastNudgeAt: null,
        snoozeNudgesUntil: null,
        shiftReconciled: false,
    };
}

export async function applyActorSnooze(
    storage: Pick<HarnessStorage, 'getSession' | 'saveSession'>,
    key: ActorSessionKey,
    now: Date,
    durationMs = DEFAULT_SNOOZE_DURATION_MS,
): Promise<ActorSession> {
    const untilIso = new Date(now.getTime() + durationMs).toISOString();
    for (let attempt = 0; attempt < 5; attempt++) {
        const current = await storage.getSession(key);
        const next: ActorSession = current
            ? { ...current, revision: current.revision + 1, snoozeNudgesUntil: untilIso }
            : { ...emptySession(key), snoozeNudgesUntil: untilIso };
        if (await storage.saveSession(next, current?.revision ?? null)) {
            return next;
        }
    }
    throw new Error('Failed to persist actor snooze due to concurrent session modifications');
}

export async function recordAcceptedNudge(
    storage: Pick<HarnessStorage, 'getSession' | 'saveSession'>,
    key: ActorSessionKey,
    now: Date,
): Promise<ActorSession> {
    const nowIso = now.toISOString();
    for (let attempt = 0; attempt < 5; attempt++) {
        const current = await storage.getSession(key);
        const next: ActorSession = current
            ? {
                ...current,
                revision: current.revision + 1,
                nudgeCount: current.nudgeCount + 1,
                lastNudgeAt: nowIso,
            }
            : {
                ...emptySession(key),
                nudgeCount: 1,
                lastNudgeAt: nowIso,
            };
        if (await storage.saveSession(next, current?.revision ?? null)) {
            return next;
        }
    }
    throw new Error('Failed to record nudge count due to concurrent session modifications');
}

export function parseJobDeliveryCorrelation(
    intent: Pick<OutboundIntent, 'correlationKey' | 'effectKey'>,
): { jobId: number | null; deliveryId: number | null } {
    const sources = [intent.correlationKey, intent.effectKey].filter((s): s is string => Boolean(s));
    let jobId: number | null = null;
    let deliveryId: number | null = null;
    for (const source of sources) {
        if (jobId === null) {
            const jobMatch = source.match(/(?:^|:)job:(\d+)(?::|$)/);
            if (jobMatch) jobId = Number(jobMatch[1]);
        }
        if (deliveryId === null) {
            const delMatch = source.match(/(?:^|:)delivery:(\d+)(?::|$)/);
            if (delMatch) deliveryId = Number(delMatch[1]);
        }
    }
    return { jobId, deliveryId };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function evaluateGoalEvidenceSatisfied(
    intent: OutboundIntent,
    { goal, evidence }: PolicyEvaluationContext,
): boolean {
    const { active: activeEvidence } = collapseAuthoritativeEvidence(evidence);
    if (activeEvidence.length === 0) return false;

    const rule = goal && isObjectRecord(goal.completionRule) ? goal.completionRule : null;
    const isReadiness = goal?.workflow.template === 'inspection_readiness'
        || rule?.kind === 'assigned_lead_confirmed';

    if (isReadiness && goal) {
        const leadIds = goal.participants
            .filter(p => p.role === 'lead')
            .map(p => p.memberId);
        const authorizedIds = leadIds.length > 0
            ? new Set(leadIds)
            : new Set(goal.ownerId !== null ? [goal.ownerId] : goal.participants.map(p => p.memberId));
        const requiredMilestone = typeof rule?.milestone === 'string' ? rule.milestone : null;

        return activeEvidence.some(ev => {
            if (!authorizedIds.has(ev.actorId)) return false;
            if (!ev.readiness?.ready) return false;
            if (requiredMilestone && ev.readiness.milestone !== requiredMilestone) return false;
            return true;
        });
    }

    // Default / collect_crew_hours: check qualifying labor hours.
    const explicitWorkDate = typeof rule?.workDate === 'string' ? rule.workDate : null;
    const checkpointMatch = intent.effectKey.match(/(?:^|:)checkpoint:(\d{4}-\d{2}-\d{2})(?::|$)/);
    const checkpointDate = checkpointMatch ? checkpointMatch[1] : null;

    const inApplicableWindow = (ev: EvidenceEvent): boolean => {
        if (explicitWorkDate) return ev.effectiveDate === explicitWorkDate;
        if (checkpointDate && goal) {
            return ev.effectiveDate === checkpointDate
                || (ev.effectiveDate >= goal.period.startsOn && ev.effectiveDate <= goal.period.endsOn);
        }
        if (goal) {
            return ev.effectiveDate >= goal.period.startsOn && ev.effectiveDate <= goal.period.endsOn;
        }
        return true;
    };

    const qualifyingHours = activeEvidence.filter(ev => ev.hours !== null && inApplicableWindow(ev));
    if (qualifyingHours.some(ev => ev.actorId === intent.recipientId)) {
        return true;
    }

    if (goal && goal.participants.length > 0) {
        const reportedActors = new Set(qualifyingHours.map(ev => ev.actorId));
        if (goal.participants.every(p => reportedActors.has(p.memberId))) {
            return true;
        }
    }

    return false;
}

export function getMissingWorkLogFields(
    draft: { hasHours: boolean; hasPhoto: boolean; hasProject?: boolean; hasDescription?: boolean },
    workflow?: ConstructionWorkflow,
): WorkLogField[] {
    const missing: WorkLogField[] = [];
    if (draft.hasProject === false) missing.push('project');
    if (draft.hasDescription === false) missing.push('description');
    if (!draft.hasHours) missing.push('hours');
    const needsPhoto = workflow?.template === 'work_log'
        && workflow.additional_required_fields.includes('photo');
    if (needsPhoto && !draft.hasPhoto) {
        missing.push('photo');
    }
    return missing;
}

export function combineMissingFieldsPrompt(options: {
    missingFields: WorkLogField[];
    projectName?: string | null;
    ticketId?: number | null;
    language?: 'en' | 'es' | string | null;
    workflow?: ConstructionWorkflow;
}): string | null {
    const unique = [...new Set(options.missingFields)];
    if (unique.length === 0) return null;

    const lang = normalizeLanguage(options.language);
    const ticketSuffix = options.ticketId ? ` (#${options.ticketId})` : '';
    const projectLabel = options.projectName?.trim() || null;

    if (lang === 'es') {
        const labels: Record<WorkLogField, string> = {
            hours: 'tus horas',
            photo: 'una foto',
            project: 'el proyecto',
            description: 'el detalle del trabajo',
        };
        if (unique.length === 1 && unique[0] === 'hours') {
            return projectLabel
                ? `¿Cuántas horas trabajaste hoy en ${projectLabel}${ticketSuffix}?`
                : `¿Cuántas horas trabajaste hoy${ticketSuffix}?`;
        }
        const parts = unique.map(f => labels[f]);
        const joined = parts.length === 1
            ? parts[0]
            : `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`;
        const scopePrefix = projectLabel ? `Para ${projectLabel}${ticketSuffix}, por favor` : `Por favor${ticketSuffix}`;
        return `${scopePrefix} envía ${joined} para completar tu registro.`;
    }

    const labelsEn: Record<WorkLogField, string> = {
        hours: 'your hours',
        photo: 'a photo',
        project: 'the project name',
        description: 'a brief work description',
    };
    if (unique.length === 1 && unique[0] === 'hours') {
        return projectLabel
            ? `How many hours on ${projectLabel}${ticketSuffix} today?`
            : `How many hours did you work today${ticketSuffix}?`;
    }
    const partsEn = unique.map(f => labelsEn[f]);
    const joinedEn = partsEn.length === 1
        ? partsEn[0]
        : `${partsEn.slice(0, -1).join(', ')} and ${partsEn[partsEn.length - 1]}`;
    const scopePrefixEn = projectLabel ? `For ${projectLabel}${ticketSuffix}, please` : `Please${ticketSuffix ? ` for${ticketSuffix}` : ''}`;
    return `${scopePrefixEn} send ${joinedEn} to complete your work log.`;
}

/**
 * Batch multiple eligible missing_fact prompts targeting the same recipient & channel
 * into a single combined prompt when permitted by workflow settings.
 */
export function batchWorkerPrompts(intents: OutboundIntent[]): OutboundIntent[] {
    const grouped = new Map<string, OutboundIntent[]>();
    const passthrough: OutboundIntent[] = [];

    for (const intent of intents) {
        if (intent.purpose !== 'missing_fact') {
            passthrough.push(intent);
            continue;
        }
        const key = `${intent.nodeId}:${intent.packId}:${intent.recipientId}:${intent.channel}`;
        const list = grouped.get(key) ?? [];
        list.push(intent);
        grouped.set(key, list);
    }

    const batched: OutboundIntent[] = [...passthrough];
    for (const group of grouped.values()) {
        if (group.length === 1) {
            batched.push(group[0]);
            continue;
        }
        const sorted = [...group].sort((a, b) => a.effectKey.localeCompare(b.effectKey));
        const primary = sorted[0];
        const distinctBodies = [...new Set(sorted.map(item => item.body.trim()).filter(Boolean))];
        const minExpiresAt = sorted.reduce(
            (min, item) => (Date.parse(item.expiresAt) < Date.parse(min) ? item.expiresAt : min),
            primary.expiresAt,
        );
        const maxReleaseAt = sorted.reduce(
            (max, item) => (Date.parse(item.releaseAt) > Date.parse(max) ? item.releaseAt : max),
            primary.releaseAt,
        );
        batched.push({
            ...primary,
            effectKey: `batch:${sorted.map(item => item.effectKey).join('|')}`,
            // If all prompts belong to the same goal revision, preserve it; otherwise detach so cross-project batching works.
            goal: sorted.every(item => item.goal?.id === primary.goal?.id && item.goal?.revision === primary.goal?.revision)
                ? primary.goal
                : null,
            body: distinctBodies.join('\n'),
            releaseAt: maxReleaseAt,
            expiresAt: minExpiresAt,
        });
    }

    return batched;
}

export function createConstructionDispatchPolicy(
    options: ConstructionDispatchPolicyOptions,
): DispatchDependencies['policy'] {
    const maxNudgesPerShift = options.maxNudgesPerShift ?? 1;
    const maxOpenRelaysPerDay = options.maxOpenRelaysPerDay ?? 1;
    const snoozePurposes = new Set<OutboundIntent['purpose']>(
        options.snoozePurposes ?? ['missing_fact', 'relay'],
    );

    return async (intent, context) => {
        const { now, goal, evidence } = context;

        // 1. Authorization & assignment scope recheck
        if (goal && intent.purpose === 'missing_fact' && goal.participants.length > 0) {
            const assigned = goal.participants.some(p => p.memberId === intent.recipientId);
            if (!assigned) {
                return { kind: 'skip', reason: 'recipient_not_assigned' };
            }
        }
        if (options.isAuthorized) {
            const ok = await options.isAuthorized(intent, goal);
            if (!ok) return { kind: 'skip', reason: 'unauthorized' };
        }

        // 2. Linked CoordinationJob status & expiry check
        const { jobId, deliveryId } = parseJobDeliveryCorrelation(intent);
        if (jobId !== null && intent.coordinatorId !== undefined && options.storage.listJobs) {
            const jobs = await options.storage.listJobs({ ...intent, coordinatorId: intent.coordinatorId });
            const job = jobs.find(j => j.id === jobId) ?? null;
            if (job) {
                if (job.status === 'CANCELLED') return { kind: 'skip', reason: 'cancelled_job' };
                if (job.status === 'COMPLETED') return { kind: 'skip', reason: 'completed_job' };
                if (job.status === 'EXPIRED' || Date.parse(job.expiresAt) <= now.getTime()) {
                    return { kind: 'skip', reason: 'expired' };
                }
            }
        }

        // 3. Disputed goal pause & authoritative evidence recheck
        if (goal && isObjectRecord(goal.completionRule) && goal.completionRule.disputed === true) {
            return { kind: 'skip', reason: 'goal_disputed' };
        }

        if (intent.purpose === 'missing_fact') {
            const satisfied = options.isEvidenceSatisfied
                ? await options.isEvidenceSatisfied(intent, context)
                : evaluateGoalEvidenceSatisfied(intent, context);
            if (satisfied) {
                return { kind: 'skip', reason: 'evidence_satisfied' };
            }
        }

        // 4. Node-local quiet hours (18:00–06:29)
        const timeZone = options.resolveTimeZone
            ? await options.resolveTimeZone(intent)
            : (options.timeZone ?? 'UTC');

        const bypassQuietHours = options.isCriticalUrgency?.(intent) === true;
        if (!bypassQuietHours && QUIET_HOURS_GATED_PURPOSES.has(intent.purpose) && isQuietHours(timeZone, now)) {
            const releaseAt = nextQuietHoursRelease(timeZone, now);
            return { kind: 'defer', until: releaseAt.toISOString(), reason: 'quiet_hours' };
        }

        // 5. ActorSession snooze & daily shift caps
        const dayBounds = zonedDayBounds(timeZone, now);
        const yesterdayBounds = zonedDayBounds(timeZone, new Date(dayBounds.start.getTime() - 60_000));
        const todaySession = await options.storage.getSession({
            nodeId: intent.nodeId,
            packId: intent.packId,
            memberId: intent.recipientId,
            sessionDate: dayBounds.label,
        });
        const prevSession = yesterdayBounds.label !== dayBounds.label
            ? await options.storage.getSession({
                nodeId: intent.nodeId,
                packId: intent.packId,
                memberId: intent.recipientId,
                sessionDate: yesterdayBounds.label,
            })
            : null;

        if (snoozePurposes.has(intent.purpose)) {
            const snoozeCandidates = [todaySession?.snoozeNudgesUntil, prevSession?.snoozeNudgesUntil]
                .filter((s): s is string => typeof s === 'string')
                .map(s => Date.parse(s))
                .filter(ms => Number.isFinite(ms));
            const snoozeUntilMs = snoozeCandidates.length > 0 ? Math.max(...snoozeCandidates) : 0;
            if (snoozeUntilMs > now.getTime()) {
                const effectiveDeadline = goal && intent.purpose === 'missing_fact'
                    ? Math.min(Date.parse(intent.expiresAt), Date.parse(goal.deadlineAt))
                    : Date.parse(intent.expiresAt);
                if (snoozeUntilMs >= effectiveDeadline) {
                    return { kind: 'skip', reason: 'snoozed' };
                }
                return { kind: 'defer', until: new Date(snoozeUntilMs).toISOString(), reason: 'snoozed' };
            }
        }

        if (intent.purpose === 'missing_fact') {
            let workflowLimit = maxNudgesPerShift;
            if (options.constructionConfig && goal?.workflow.template === 'collect_crew_hours') {
                try {
                    const wf = resolveWorkflow(options.constructionConfig, 'collect_crew_hours', goal.workflow);
                    if (wf.template === 'collect_crew_hours') {
                        workflowLimit = Math.min(workflowLimit, wf.reminder_limit);
                    }
                } catch {
                    // Keep pack cap when custom workflow lookup is unavailable.
                }
            }
            if ((todaySession?.nudgeCount ?? 0) >= workflowLimit) {
                return { kind: 'skip', reason: 'daily_nudge_cap' };
            }
        }

        if (intent.purpose === 'relay') {
            let openRelays = 0;
            if (options.countOpenRelaysToday) {
                openRelays = await options.countOpenRelaysToday(intent, dayBounds);
            } else if (options.storage.listJobs && options.storage.listDeliveries) {
                const candidateScopes = options.scopes && options.scopes.length > 0
                    ? options.scopes.filter(s => s.nodeId === intent.nodeId && s.packId === intent.packId)
                    : (intent.coordinatorId !== undefined ? [{ ...intent, coordinatorId: intent.coordinatorId }] : []);
                const seenDeliveries = new Set<string>();
                for (const scope of candidateScopes) {
                    const jobs = await options.storage.listJobs(scope);
                    for (const job of jobs) {
                        if (job.status !== 'OPEN' && job.status !== 'HELD') continue;
                        if (Date.parse(job.expiresAt) <= now.getTime()) continue;
                        const deliveries = await options.storage.listDeliveries(scope, job.id);
                        for (const del of deliveries) {
                            if (del.recipientId !== intent.recipientId) continue;
                            if (deliveryId !== null && del.id === deliveryId) continue;
                            if (del.status === 'SENT') {
                                seenDeliveries.add(`${scope.scopeKind}:${scope.scopeRef}:${job.id}:${del.id}`);
                            }
                        }
                    }
                }
                openRelays = seenDeliveries.size;
            }
            if (openRelays >= maxOpenRelaysPerDay) {
                return { kind: 'skip', reason: 'open_relay_cap' };
            }
        }

        // 6. Extensible pack policy rules
        if (options.packRules) {
            for (const rule of options.packRules) {
                const verdict = await rule(intent, context);
                if (verdict) return verdict;
            }
        }

        // 7. Channel transport eligibility check
        if (options.adapters && options.resolveParticipant) {
            const adapter = options.adapters[intent.channel];
            if (!adapter) return { kind: 'skip', reason: 'unsupported_channel' };
            const recipient = await options.resolveParticipant(intent, intent.recipientId);
            if (!recipient || !recipient.phone?.trim()) {
                return { kind: 'skip', reason: 'missing_recipient_contact' };
            }
            const verdict = adapter.evaluateTransportPolicy(recipient, now, {
                purpose: intent.purpose,
                body: intent.body,
                scopeRef: intent.scopeRef,
            });
            if (verdict.decision === 'DENY') {
                return { kind: 'skip', reason: verdict.reasonCode };
            }
            if (verdict.decision === 'DEFER') {
                return { kind: 'defer', until: verdict.releaseAt.toISOString(), reason: verdict.reason };
            }
            if (verdict.decision === 'CONFIRM') {
                return { kind: 'skip', reason: 'confirmation_required' };
            }
        }

        return { kind: 'send' };
    };
}

export interface EventActiveWindow {
    startsAt: string;
    endsAt: string;
}

export interface EventsDispatchPolicyOptions extends ConstructionDispatchPolicyOptions {
    /** Active phase window (e.g. load-in through late-night strike). When omitted, event is treated as active. */
    eventWindow?: EventActiveWindow | null;
    /** Dynamic per-intent active window lookup (e.g. per event/scope). */
    resolveEventWindow?: (
        intent: OutboundIntent,
    ) => Promise<EventActiveWindow | null> | EventActiveWindow | null;
}

const EVENT_QUIET_GATED_PURPOSES = new Set<OutboundIntent['purpose']>([
    'missing_fact',
    'relay',
    'planning',
]);

/**
 * Events pack dispatch policy (design §8 & §10.6):
 * - Uses phase-based active event windows (load-in through late-night strike) instead of Construction quiet hours.
 * - Allows critical-urgency / show-stopper (`blocker`) intents to bypass event quiet hours.
 * - Always enforces authorization, job/goal expiry, evidence rechecks, and channel transport eligibility.
 */
export function createEventsDispatchPolicy(
    options: EventsDispatchPolicyOptions,
): DispatchDependencies['policy'] {
    return async (intent, context) => {
        const { now, goal } = context;

        // 1. Authorization & assignment scope recheck (never bypassed by urgency)
        if (goal && intent.purpose === 'missing_fact' && goal.participants.length > 0) {
            const assigned = goal.participants.some(p => p.memberId === intent.recipientId);
            if (!assigned) {
                return { kind: 'skip', reason: 'recipient_not_assigned' };
            }
        }
        if (options.isAuthorized) {
            const ok = await options.isAuthorized(intent, goal);
            if (!ok) return { kind: 'skip', reason: 'unauthorized' };
        }

        // 2. Linked CoordinationJob status & expiry check
        const { jobId } = parseJobDeliveryCorrelation(intent);
        if (jobId !== null && intent.coordinatorId !== undefined && options.storage.listJobs) {
            const jobs = await options.storage.listJobs({ ...intent, coordinatorId: intent.coordinatorId });
            const job = jobs.find(j => j.id === jobId) ?? null;
            if (job) {
                if (job.status === 'CANCELLED') return { kind: 'skip', reason: 'cancelled_job' };
                if (job.status === 'COMPLETED') return { kind: 'skip', reason: 'completed_job' };
                if (job.status === 'EXPIRED' || Date.parse(job.expiresAt) <= now.getTime()) {
                    return { kind: 'skip', reason: 'expired' };
                }
            }
        }

        // 3. Disputed goal pause & authoritative evidence recheck
        if (goal && isObjectRecord(goal.completionRule) && goal.completionRule.disputed === true) {
            return { kind: 'skip', reason: 'goal_disputed' };
        }

        if (intent.purpose === 'missing_fact') {
            const satisfied = options.isEvidenceSatisfied
                ? await options.isEvidenceSatisfied(intent, context)
                : evaluateGoalEvidenceSatisfied(intent, context);
            if (satisfied) {
                return { kind: 'skip', reason: 'evidence_satisfied' };
            }
        }

        // 4. Phase-based active event window + critical-urgency override (show-stoppers bypass event quiet hours)
        const window = options.resolveEventWindow
            ? await options.resolveEventWindow(intent)
            : (options.eventWindow ?? null);

        const isCritical = options.isCriticalUrgency?.(intent) === true || intent.purpose === 'blocker';
        if (window && !isCritical && EVENT_QUIET_GATED_PURPOSES.has(intent.purpose)) {
            const startMs = Date.parse(window.startsAt);
            const endMs = Date.parse(window.endsAt);
            const nowMs = now.getTime();
            if (Number.isFinite(startMs) && Number.isFinite(endMs) && (nowMs < startMs || nowMs > endMs)) {
                const effectiveDeadline = goal && intent.purpose === 'missing_fact'
                    ? Math.min(Date.parse(intent.expiresAt), Date.parse(goal.deadlineAt))
                    : Date.parse(intent.expiresAt);
                if (nowMs < startMs && startMs < effectiveDeadline) {
                    return { kind: 'defer', until: new Date(startMs).toISOString(), reason: 'outside_event_window' };
                }
                return { kind: 'skip', reason: 'outside_event_window' };
            }
        }

        // 5. Extensible pack policy rules
        if (options.packRules) {
            for (const rule of options.packRules) {
                const verdict = await rule(intent, context);
                if (verdict) return verdict;
            }
        }

        // 6. Channel transport eligibility check (never bypassed by urgency)
        if (options.adapters && options.resolveParticipant) {
            const adapter = options.adapters[intent.channel];
            if (!adapter) return { kind: 'skip', reason: 'unsupported_channel' };
            const recipient = await options.resolveParticipant(intent, intent.recipientId);
            if (!recipient || !recipient.phone?.trim()) {
                return { kind: 'skip', reason: 'missing_recipient_contact' };
            }
            const verdict = adapter.evaluateTransportPolicy(recipient, now, {
                purpose: intent.purpose,
                body: intent.body,
                scopeRef: intent.scopeRef,
            });
            if (verdict.decision === 'DENY') {
                return { kind: 'skip', reason: verdict.reasonCode };
            }
            if (verdict.decision === 'DEFER') {
                return { kind: 'defer', until: verdict.releaseAt.toISOString(), reason: verdict.reason };
            }
            if (verdict.decision === 'CONFIRM') {
                return { kind: 'skip', reason: 'confirmation_required' };
            }
        }

        return { kind: 'send' };
    };
}
