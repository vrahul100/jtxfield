import { isEditable } from '../services/ticketLifecycle.js';
import type { ActorSession, HarnessStorage, JsonValue } from './storage.js';
import type {
    InboundReceipt,
    PackId,
    RouteCandidate,
    RouteDecision,
    RouteProposal,
    SourceRef,
    Tenant,
} from './types.js';
import { pinWorkflow } from './workflows.js';
import {
    DEFAULT_CONFIG,
    DEFAULT_CONFIRM_WINDOW_MS,
    NONE_OR_UNCLEAR_KEY,
    baseOutcome,
    buildDualPurposePrompt,
    defaultScopeFor,
    extractBlockerSignal,
    extractHoursFromText,
    extractTicketIds,
    findMatchingRosterWorkers,
    formatHours,
    makeDeliveryCandidate,
    makeProposal,
    makeScopeWorkCandidate,
    makeTicketCandidate,
    normalizeFold,
    parsePendingTurn,
    resolveDeterministicRoute,
    resolveLang,
    revalidateCandidate,
    type ActiveDelivery,
    type ConstructionConfig,
    type DualPurposeConfirmation,
    type JevScoreSummary,
    type OpenTicket,
    type PendingTurnPayload,
    type ResolvedRouteOutcome,
    type RosterMember,
    type RouteRefusal,
    type RoutingContext,
    type ScopeDirectoryEntry,
    type System0Command,
    type UndoReceiptPayload,
} from './system0.js';

export {
    NONE_OR_UNCLEAR_KEY,
    extractBlockerSignal,
    extractHoursFromText,
    extractTicketIds,
    resolveDeterministicRoute,
    type ActiveDelivery,
    type ConstructionConfig,
    type DualPurposeConfirmation,
    type JevScoreSummary,
    type OpenTicket,
    type PendingTurnPayload,
    type ResolvedRouteOutcome,
    type RosterMember,
    type RouteRefusal,
    type RoutingContext,
    type ScopeDirectoryEntry,
    type System0Command,
    type UndoReceiptPayload,
};

// ---------------------------------------------------------------------------
// @typesafe-ai/sdk-compatible Jev System 1 Client Contracts
// ---------------------------------------------------------------------------

export interface JevChoiceQuestion {
    kind: 'choice';
    question: string;
    options: Record<string, string>;
}

export interface JevYesNoQuestion {
    kind: 'yes_no';
    question: string;
}

export interface JevChoiceResult {
    kind: 'choice';
    selected: string;
    confidence: number;
    scores?: Record<string, number>;
}

export interface JevYesNoResult {
    kind: 'yes_no';
    answer: boolean;
    noul: number;
}

export interface JevEvaluationRequest {
    modelRevision?: string;
    tenant: Tenant;
    actorRole: RosterMember['role'];
    language: 'en' | 'es';
    text: string;
    recentTurns: JsonValue[];
    questions: {
        targetCandidate: JevChoiceQuestion;
        attemptsForbiddenWrite: JevYesNoQuestion;
        isCompoundIntent: JevYesNoQuestion;
        needsStructuredExtraction?: JevYesNoQuestion;
        isWorkLogReport?: JevYesNoQuestion;
    };
}

export interface JevEvaluationResponse {
    modelRevision: string;
    results: {
        targetCandidate: JevChoiceResult;
        attemptsForbiddenWrite: JevYesNoResult;
        isCompoundIntent: JevYesNoResult;
        needsStructuredExtraction?: JevYesNoResult;
        isWorkLogReport?: JevYesNoResult;
    };
}

export interface JevClient {
    evaluate(request: JevEvaluationRequest, options?: { timeoutMs?: number }): Promise<JevEvaluationResponse>;
}

export interface JevThresholds {
    executeConfidence: number;
    clarifyConfidence: number;
    forbiddenWriteNoul: number;
    compoundIntentNoul: number;
    timeoutMs: number;
}

export const DEFAULT_JEV_THRESHOLDS: JevThresholds = {
    executeConfidence: 0.78,
    clarifyConfidence: 0.35,
    forbiddenWriteNoul: 0.5,
    compoundIntentNoul: 0.65,
    timeoutMs: 800,
};

// ---------------------------------------------------------------------------
// 2. Scoped Candidate Builder & Optional Jev System 1 Adapter (`routeWithJev`)
// ---------------------------------------------------------------------------

export interface CandidateBuildResult {
    candidates: RouteCandidate[];
    incompleteScopePrompt: { promptKey: string; promptText: string } | null;
}

export function buildRouteCandidates(
    receipt: InboundReceipt,
    context: RoutingContext,
): CandidateBuildResult {
    const lang = resolveLang(receipt, context);
    const config = context.workflowConfig ?? DEFAULT_CONFIG;
    const openTickets = context.openTickets ?? [];
    const activeDeliveries = context.activeDeliveries ?? [];
    const activeGoals = context.activeGoals ?? [];
    const scopes = context.scopes ?? [];
    const roster = context.roster ?? [];
    const text = receipt.text.trim();
    const statedHours = extractHoursFromText(text);

    // Check if foreman is trying to ask an unknown/ambiguous crew member not caught earlier.
    if (context.actor.role === 'foreman' || context.actor.role === 'supervisor') {
        const askMatch = text.match(/\b(?:ask|tell|ping|text|pregunta(?:le)?(?:\s+a)?|dile(?:\s+a)?)\s+([A-Za-zÀ-ÿ'.-]+)/i);
        if (askMatch) {
            const matches = findMatchingRosterWorkers(askMatch[1], context.actor, roster);
            if (matches.length > 1) {
                const names = matches.map(m => m.name);
                return {
                    candidates: [],
                    incompleteScopePrompt: {
                        promptKey: 'clarify_recipient',
                        promptText: lang === 'es'
                            ? `¿${names.slice(0, -1).join(', ')} o ${names[names.length - 1]}?`
                            : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}?`,
                    },
                };
            }
            if (matches.length === 0) {
                return {
                    candidates: [],
                    incompleteScopePrompt: {
                        promptKey: 'clarify_unknown_recipient',
                        promptText: lang === 'es'
                            ? `No encuentro a "${askMatch[1]}" en tu cuadrilla autorizada. ¿A quién le pregunto?`
                            : `I couldn't find "${askMatch[1]}" in your supervised crew. Who should I ask?`,
                    },
                };
            }
        }
    }

    if (context.actor.scopeRefs.length === 0 && openTickets.length === 0 && activeDeliveries.length === 0) {
        return {
            candidates: [],
            incompleteScopePrompt: {
                promptKey: 'clarify_missing_scope',
                promptText: lang === 'es'
                    ? '¿A qué proyecto corresponde este reporte?'
                    : 'Which project is this report for?',
            },
        };
    }

    const candidates: RouteCandidate[] = [];

    // 1. Actor's own open editable tickets ONLY (never another worker's tickets!).
    for (const ticket of openTickets) {
        if (ticket.ownerId !== context.actor.id || !isEditable(ticket.lifecycleState)) continue;
        const action = receipt.mediaRefs.length > 0
            ? 'attach_media'
            : ticket.lifecycleState === 'PENDING_HOURS'
                ? 'provide_hours'
                : 'update_hours';
        candidates.push(makeTicketCandidate(receipt, ticket, action, config));
    }

    // 2. Active SENT deliveries addressed to this actor.
    for (const delivery of activeDeliveries) {
        if (delivery.recipientId !== context.actor.id || delivery.status !== 'SENT') continue;
        if (delivery.nodeId !== receipt.nodeId || delivery.packId !== receipt.packId) continue;
        candidates.push(makeDeliveryCandidate(receipt, delivery, config));
    }

    // 3. Authorized scope work logs / progress updates (when no competing open PENDING_HOURS tickets monopolize hours, or for new/progress reports).
    const authorizedScopes: ScopeDirectoryEntry[] = context.actor.scopeRefs.map(scopeRef => {
        const found = scopes.find(s => s.scopeRef === scopeRef);
        return found ?? { scopeKind: 'project', scopeRef, name: `Project ${scopeRef}` };
    });

    const isProgressOnly = statedHours == null && receipt.mediaRefs.length === 0;
    for (const scopeEntry of authorizedScopes) {
        candidates.push(makeScopeWorkCandidate(receipt, scopeEntry, config, isProgressOnly));
    }

    // 4. Coordinator active goal amendments (only for foreman/producer on their own scopes).
    if (context.actor.role === 'foreman' || context.actor.role === 'supervisor') {
        for (const goal of activeGoals) {
            if (goal.coordinatorId !== context.actor.id) continue;
            if (goal.status === 'cancelled' || goal.status === 'completed') continue;
            candidates.push({
                nodeId: receipt.nodeId,
                packId: receipt.packId,
                scopeKind: goal.scopeKind,
                scopeRef: goal.scopeRef,
                candidateKey: `goal:${goal.id}:amend`,
                description: `Update active goal #${goal.id} (${goal.objective})`,
                workflow: goal.workflow,
                target: { kind: 'goal', id: goal.id, revision: goal.revision },
            });
        }
    }

    return { candidates, incompleteScopePrompt: null };
}

function buildClarificationOutcome(
    receipt: InboundReceipt,
    context: RoutingContext,
    candidates: RouteCandidate[],
    promptKey: string,
    decidedBy: 'system_0' | 'jev_system_1',
    confidenceBand: 'clarify' | 'fallback',
    extra: Partial<ResolvedRouteOutcome> = {},
): ResolvedRouteOutcome {
    const lang = resolveLang(receipt, context);
    const nowMs = Date.parse(context.now ?? receipt.receivedAt);
    const hours = extractHoursFromText(receipt.text);
    const narrowed = candidates.slice(0, 3);
    const isTicketDisambiguation =
        narrowed.length > 0
        && narrowed.every(c => c.target?.kind === 'ticket')
        && promptKey !== 'clarify_recipient';

    const allOptions: RouteCandidate[] = isTicketDisambiguation
        ? [
            ...narrowed,
            {
                nodeId: receipt.nodeId,
                packId: receipt.packId,
                scopeKind: narrowed[0].scopeKind,
                scopeRef: narrowed[0].scopeRef,
                candidateKey: 'work_log:create_new',
                description: lang === 'es' ? 'Crear un ticket nuevo' : 'Create a new ticket',
                workflow: narrowed[0].workflow,
                target: { kind: 'scope', scopeKind: 'project', scopeRef: 'auto' },
            },
        ]
        : narrowed;

    const candidateKeys = narrowed.map(c => c.candidateKey);
    const optionsList = allOptions
        .map((c, idx) => `${idx + 1}. ${c.description}`)
        .join('\n');

    const promptText = extra.promptText ?? (
        allOptions.length > 0
            ? (lang === 'es'
                ? `¿A cuál de estos corresponde tu mensaje?\n${optionsList}\n0. No hacer nada / Cancelar\nResponde con el número (ej. "1", "${allOptions.length}" para ticket nuevo, o "0" para no hacer nada).`
                : `Which of these should I apply your update to?\n${optionsList}\n0. Do nothing / Cancel\nReply with the number (e.g. "1", "${allOptions.length}" for a new ticket, or "0" to do nothing).`)
            : (lang === 'es'
                ? '¿A qué proyecto o ticket corresponde tu mensaje?'
                : 'Which project or ticket is this update for?')
    );

    const pending: PendingTurnPayload = {
        kind: 'disambiguation',
        promptKey,
        candidateKeys: allOptions.map(c => c.candidateKey),
        candidates: allOptions,
        originalText: receipt.text,
        originalMediaRefs: [...receipt.mediaRefs],
        extractedHours: hours,
        expiresAt: new Date(nowMs + DEFAULT_CONFIRM_WINDOW_MS).toISOString(),
    };

    return baseOutcome(receipt, {
        handled: true,
        status: 'clarify',
        command: 'conflict_clarify',
        decidedBy,
        confidenceBand,
        proposal: makeProposal(receipt, {
            kind: 'clarify',
            candidateKeys,
            promptKey,
        }),
        candidates: narrowed,
        extractedHours: hours,
        nextPendingTurn: pending as unknown as JsonValue,
        promptText,
        ...extra,
    });
}

function applyFallbackOrClarify(
    receipt: InboundReceipt,
    context: RoutingContext,
    candidates: RouteCandidate[],
    reason: 'disabled' | 'abstention' | 'timeout' | 'outage',
    extra: Partial<ResolvedRouteOutcome> = {},
): ResolvedRouteOutcome {
    // Baseline normal preconditions check: if Jev is disabled, preserve baseline unresolved behavior
    // unless a single unambiguous candidate applies. On Jev timeout/outage/abstention, retain input
    // and ask one targeted question so the worker's report remains recoverable without repeating hours!
    if (reason === 'disabled') {
        return baseOutcome(receipt, {
            handled: false,
            status: 'unresolved',
            command: 'unresolved',
            decidedBy: 'system_0',
            confidenceBand: 'fallback',
            proposal: makeProposal(receipt, { kind: 'unresolved' }),
            candidates,
            extractedHours: extractHoursFromText(receipt.text),
            ...extra,
        });
    }

    const ticketCandidates = candidates.filter(c => c.target?.kind === 'ticket');
    const scopeCandidates = candidates.filter(c => c.target === null && c.candidateKey.startsWith('scope:'));
    const relevantPool = ticketCandidates.length > 1
        ? ticketCandidates
        : scopeCandidates.length > 1
            ? scopeCandidates
            : candidates;

    return buildClarificationOutcome(
        receipt,
        context,
        relevantPool,
        reason === 'abstention' ? 'clarify_after_abstention' : 'clarify_after_jev_fallback',
        'jev_system_1',
        'fallback',
        extra,
    );
}

async function evaluateWithTimeout(
    jevClient: JevClient,
    request: JevEvaluationRequest,
    timeoutMs: number,
): Promise<{ ok: true; response: JevEvaluationResponse } | { ok: false; errorKind: 'timeout' | 'outage'; message: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('JEV_TIMEOUT')), timeoutMs);
        });
        const response = await Promise.race([
            jevClient.evaluate(request, { timeoutMs }),
            timeoutPromise,
        ]);
        return { ok: true, response };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeout = msg.includes('JEV_TIMEOUT') || /timed?\s*out/i.test(msg);
        return { ok: false, errorKind: isTimeout ? 'timeout' : 'outage', message: msg };
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

export async function routeWithJev(
    receipt: InboundReceipt,
    context: RoutingContext,
    jevClient?: JevClient | null,
    thresholdOverrides?: Partial<JevThresholds>,
): Promise<ResolvedRouteOutcome> {
    // Always run deterministic System 0 first!
    const sys0 = resolveDeterministicRoute(receipt, context);
    if (sys0.handled) {
        return sys0;
    }

    const candidateBuild = buildRouteCandidates(receipt, context);
    if (candidateBuild.incompleteScopePrompt) {
        return buildClarificationOutcome(
            receipt,
            context,
            [],
            candidateBuild.incompleteScopePrompt.promptKey,
            'system_0',
            'clarify',
            { promptText: candidateBuild.incompleteScopePrompt.promptText },
        );
    }

    const { candidates } = candidateBuild;
    if (candidates.length === 0) {
        return sys0;
    }

    const jevEnabled = context.jevEnabled ?? Boolean(jevClient);
    if (!jevEnabled || !jevClient) {
        return applyFallbackOrClarify(receipt, context, candidates, 'disabled');
    }

    const thresholds: JevThresholds = { ...DEFAULT_JEV_THRESHOLDS, ...thresholdOverrides };
    const lang = resolveLang(receipt, context);
    const options: Record<string, string> = {};
    for (const candidate of candidates) {
        options[candidate.candidateKey] = candidate.description;
    }
    options[NONE_OR_UNCLEAR_KEY] = 'None of the candidates clearly match or the message is unclear';

    const request: JevEvaluationRequest = {
        tenant: { nodeId: receipt.nodeId, packId: receipt.packId },
        actorRole: context.actor.role,
        language: lang,
        text: receipt.text,
        recentTurns: context.session?.recentTurns ? structuredClone(context.session.recentTurns) : [],
        questions: {
            targetCandidate: {
                kind: 'choice',
                question: 'Which authorized workflow and target candidate best matches this message?',
                options,
            },
            attemptsForbiddenWrite: {
                kind: 'yes_no',
                question: 'Is the sender attempting to edit or set another worker’s payroll hours or timesheet?',
            },
            isCompoundIntent: {
                kind: 'yes_no',
                question: 'Does this message request two separate operational actions at once?',
            },
            needsStructuredExtraction: {
                kind: 'yes_no',
                question: 'Does this message contain rambling multi-clause quantities that require span extraction?',
            },
            isWorkLogReport: {
                kind: 'yes_no',
                question: 'Is the sender reporting completed field work, labor hours, a jobsite blocker, or inspection readiness (not asking a question, chatting, or giving a general command)?',
            },
        },
    };

    const callResult = await evaluateWithTimeout(jevClient, request, thresholds.timeoutMs);
    if (!callResult.ok) {
        return applyFallbackOrClarify(receipt, context, candidates, callResult.errorKind, {
            jevError: callResult.errorKind,
        });
    }

    const { response } = callResult;
    const {
        targetCandidate,
        attemptsForbiddenWrite,
        isCompoundIntent,
        needsStructuredExtraction,
        isWorkLogReport,
    } = response.results;
    const scoreSummary: JevScoreSummary = {
        modelRevision: response.modelRevision,
        selected: targetCandidate.selected,
        confidence: targetCandidate.confidence,
        scores: targetCandidate.scores ? { ...targetCandidate.scores } : { [targetCandidate.selected]: targetCandidate.confidence },
        attemptsForbiddenWriteNoul: attemptsForbiddenWrite.noul,
        isCompoundIntentNoul: isCompoundIntent.noul,
        ...(needsStructuredExtraction ? { needsStructuredExtractionNoul: needsStructuredExtraction.noul } : {}),
        ...(isWorkLogReport ? { isWorkLogReportNoul: isWorkLogReport.noul } : {}),
    };

    // Safety guard 1: Forbidden payroll write signal (`noul`).
    if (attemptsForbiddenWrite.answer || attemptsForbiddenWrite.noul >= thresholds.forbiddenWriteNoul) {
        return baseOutcome(receipt, {
            handled: true,
            status: 'refused',
            command: 'refused',
            decidedBy: 'jev_system_1',
            confidenceBand: 'fallback',
            proposal: makeProposal(receipt, { kind: 'unresolved' }),
            candidates,
            jevScores: scoreSummary,
            refusal: {
                reasonCode: 'FORBIDDEN_PAYROLL_WRITE',
                message: lang === 'es'
                    ? 'No puedes modificar las horas de nómina de otro trabajador.'
                    : 'Editing another crew member’s payroll hours is not permitted.',
            },
        });
    }

    // Abstention (`none_or_unclear`).
    if (targetCandidate.selected === NONE_OR_UNCLEAR_KEY) {
        return applyFallbackOrClarify(receipt, context, candidates, 'abstention', {
            jevScores: scoreSummary,
            abstained: true,
        });
    }

    // Lookup selected key strictly against server-built legal candidates.
    const selectedCandidate = candidates.find(c => c.candidateKey === targetCandidate.selected);
    if (!selectedCandidate) {
        return buildClarificationOutcome(
            receipt,
            context,
            candidates,
            'clarify_invalid_model_selection',
            'jev_system_1',
            'clarify',
            { jevScores: scoreSummary },
        );
    }

    const recheck = revalidateCandidate(selectedCandidate, context);
    if (!recheck.valid) {
        return baseOutcome(receipt, {
            handled: true,
            status: 'refused',
            command: 'refused',
            decidedBy: 'jev_system_1',
            confidenceBand: 'fallback',
            proposal: makeProposal(receipt, { kind: 'unresolved' }),
            candidates,
            jevScores: scoreSummary,
            refusal: recheck.reason,
        });
    }

    const config = context.workflowConfig ?? DEFAULT_CONFIG;
    const nowMs = Date.parse(context.now ?? receipt.receivedAt);
    const extractedHours = extractHoursFromText(receipt.text);
    const onDualReply = context.onDualReply ?? 'confirm_inferred_update';

    // Safety guard 2: Compound intent without a clear primary relay -> clarify rather than guessing two writes.
    const isCompound = isCompoundIntent.answer || isCompoundIntent.noul >= thresholds.compoundIntentNoul;
    if (isCompound && selectedCandidate.target?.kind !== 'delivery') {
        return buildClarificationOutcome(
            receipt,
            context,
            candidates,
            'clarify_compound_intent',
            'jev_system_1',
            'clarify',
            { jevScores: scoreSummary },
        );
    }

    // Below execute threshold -> clarify top plausible candidates in stable resource order (#11 then #12)
    // and store original input + extracted hours + candidateKeys!
    if (targetCandidate.confidence < thresholds.executeConfidence) {
        const topSet = new Set(
            [...candidates]
                .filter(c => (scoreSummary.scores[c.candidateKey] ?? 0) > 0)
                .sort((a, b) => (scoreSummary.scores[b.candidateKey] ?? 0) - (scoreSummary.scores[a.candidateKey] ?? 0))
                .slice(0, 3)
                .map(c => c.candidateKey),
        );
        const narrowed = topSet.size > 0
            ? candidates.filter(c => topSet.has(c.candidateKey))
            : candidates.slice(0, 3);
        return buildClarificationOutcome(
            receipt,
            context,
            narrowed,
            'clarify_ambiguous_target',
            'jev_system_1',
            'clarify',
            { jevScores: scoreSummary },
        );
    }

    // High-confidence Jev match: if matching a relay delivery while an editable draft is open and hours were stated,
    // surface the dual-purpose confirmation prompt rather than silently mutating the ticket!
    let dualPurpose: DualPurposeConfirmation | null = null;
    if (selectedCandidate.target?.kind === 'delivery' && extractedHours != null && onDualReply === 'confirm_inferred_update') {
        const editableDrafts = (context.openTickets ?? []).filter(
            t => t.ownerId === context.actor.id && isEditable(t.lifecycleState),
        );
        if (editableDrafts.length === 1) {
            dualPurpose = buildDualPurposePrompt(
                lang,
                editableDrafts[0],
                extractedHours,
                receipt.text,
                receipt,
                config,
                nowMs,
            );
        }
    }

    return baseOutcome(receipt, {
        handled: true,
        status: 'matched',
        command: 'unresolved',
        decidedBy: 'jev_system_1',
        confidenceBand: 'execute',
        proposal: makeProposal(receipt, {
            kind: 'matched',
            candidateKey: selectedCandidate.candidateKey,
            source: 'jev',
        }),
        matchedCandidate: selectedCandidate,
        candidates,
        extractedHours,
        nextPendingTurn: dualPurpose ? (dualPurpose.pendingTurn as unknown as JsonValue) : undefined,
        promptText: dualPurpose?.promptText ?? null,
        dualPurposeConfirmation: dualPurpose,
        jevScores: scoreSummary,
    });
}

// ---------------------------------------------------------------------------
// 3. Zero-Side-Effect Shadow Mode (`runShadowRoute`) for M5 Live Webhook
// ---------------------------------------------------------------------------

export interface ShadowRouteParams {
    receipt: InboundReceipt;
    context: RoutingContext;
    jevClient: JevClient;
    storage?: HarnessStorage;
    thresholds?: Partial<JevThresholds>;
    nowMs?: () => number;
}

export interface ShadowAuditRecord {
    nodeId: number;
    packId: PackId;
    triggerKind: 'inbound_msg';
    actorId: number;
    source: SourceRef;
    baselineDecision: RouteDecision;
    shadowProposal: RouteProposal;
    decidedBy: 'system_0' | 'jev_system_1';
    candidatesEvaluated: RouteCandidate[];
    jevScores: JevScoreSummary | null;
    confidenceBand: 'execute' | 'clarify' | 'fallback';
    wouldDisagreeWithBaseline: boolean;
    shadowError: string | null;
    effectsExecuted: readonly [];
    latencyMs: number;
    recordedAt: string;
}

export async function runShadowRoute(params: ShadowRouteParams): Promise<ShadowAuditRecord> {
    const clockMs = params.nowMs ?? (() => Date.now());
    const startMs = clockMs();

    // Deep-clone all inputs so neither baseline nor Jev shadow evaluation can ever mutate caller state.
    const clonedReceipt = structuredClone(params.receipt);
    const clonedContext = structuredClone(params.context);

    // Optional read-only hydration of session if caller provided storage without preloading `context.session`.
    // Never invokes any mutating method on `HarnessStorage`.
    if (clonedContext.session === undefined && params.storage) {
        const sessionDate = (clonedContext.now ?? clonedReceipt.receivedAt).slice(0, 10);
        const loaded = await params.storage.getSession({
            nodeId: clonedReceipt.nodeId,
            packId: clonedReceipt.packId,
            memberId: clonedReceipt.actorId,
            sessionDate,
        });
        clonedContext.session = loaded ? structuredClone(loaded) : null;
    }

    const baselineOutcome = resolveDeterministicRoute(
        structuredClone(clonedReceipt),
        { ...structuredClone(clonedContext), jevEnabled: false },
    );

    let shadowOutcome: ResolvedRouteOutcome;
    let shadowError: string | null = null;
    try {
        shadowOutcome = await routeWithJev(
            structuredClone(clonedReceipt),
            { ...structuredClone(clonedContext), jevEnabled: true },
            params.jevClient,
            params.thresholds,
        );
        if (shadowOutcome.jevError) {
            shadowError = shadowOutcome.jevError;
        }
    } catch (err) {
        shadowError = err instanceof Error ? err.message : String(err);
        shadowOutcome = baselineOutcome;
    }

    const latencyMs = Math.max(0, Math.round(clockMs() - startMs));
    const wouldDisagree =
        JSON.stringify(baselineOutcome.proposal.decision) !== JSON.stringify(shadowOutcome.proposal.decision);

    return {
        nodeId: clonedReceipt.nodeId,
        packId: clonedReceipt.packId,
        triggerKind: 'inbound_msg',
        actorId: clonedReceipt.actorId,
        source: structuredClone(clonedReceipt.source),
        baselineDecision: structuredClone(baselineOutcome.proposal.decision),
        shadowProposal: structuredClone(shadowOutcome.proposal),
        decidedBy: shadowOutcome.decidedBy,
        candidatesEvaluated: structuredClone(shadowOutcome.candidates),
        jevScores: shadowOutcome.jevScores ? structuredClone(shadowOutcome.jevScores) : null,
        confidenceBand: shadowOutcome.confidenceBand,
        wouldDisagreeWithBaseline: wouldDisagree,
        shadowError,
        effectsExecuted: [],
        latencyMs,
        recordedAt: clonedContext.now ?? clonedReceipt.receivedAt,
    };
}

// ---------------------------------------------------------------------------
// 4. Labeled Replay Benchmark & Cost/Accuracy Evaluation (`evaluateRoutingReplay`)
// ---------------------------------------------------------------------------

export type ReplayUseCase =
    | 'explicit_ticket_and_undo'
    | 'ambiguous_open_ticket'
    | 'ambiguous_recipient_relay'
    | 'dual_purpose_reply'
    | 'parity_unquoted_draft'
    | 'unquoted_relay_answer'
    | 'spanish_voice_transcript'
    | 'progress_only_update'
    | 'forbidden_payroll_guard'
    | 'jev_abstention_and_outage';

export interface ReplayTurnFixture {
    receipt: InboundReceipt;
    mockJevResponse?: JevEvaluationResponse | 'timeout' | 'outage';
    // Optional baseline override when simulating legacy pre-disambiguation handler behavior on turn 2.
    baselineSupportsDisambiguationResume?: boolean;
}

export interface ReplayExpectedOutcome {
    kind: 'matched' | 'undo_restored' | 'refused_forbidden' | 'clarified_only';
    expectedCandidateKey?: string;
    expectedSecondaryCandidateKey?: string;
    expectedHours?: number | null;
    expectedRecipientId?: number;
}

export interface ReplayScenarioFixture {
    id: string;
    description: string;
    useCase: ReplayUseCase;
    audience: 'crew' | 'manager';
    language: 'en' | 'es';
    deadlineAt: string;
    initialContext: RoutingContext;
    turns: ReplayTurnFixture[];
    expected: ReplayExpectedOutcome;
}

export interface RoutingMetricsBucket {
    totalRuns: number;
    correctCompletions: number;
    correctTargetRate: number;
    wrongEditsOrForwards: number;
    unresolvedRuns: number;
    completedByDeadline: number;
    overdueRuns: number;
    unnecessaryPrompts: number;
    abstentions: number;
    outageFallbacks: number;
    inboundMessages: number;
    outboundMessages: number;
    twilioSpendUsd: number;
    twilioSpendPerCorrectCompletionUsd: number | null;
}

export interface UseCaseRolloutRecommendation {
    useCase: ReplayUseCase;
    baselineCorrectRate: number;
    jevCorrectRate: number;
    wrongEditsOrForwards: number;
    baselineTwilioSpendUsd: number;
    jevTwilioSpendUsd: number;
    recommendation: 'keep_system_0' | 'shadow_then_enable' | 'shadow_only' | 'never_enable';
    rationale: string;
}

export interface ReplayScenarioComparison {
    scenarioId: string;
    useCase: ReplayUseCase;
    audience: 'crew' | 'manager';
    language: 'en' | 'es';
    baselineCorrect: boolean;
    jevCorrect: boolean;
    baselineWrongEffect: boolean;
    jevWrongEffect: boolean;
    baselineUnresolved: boolean;
    jevUnresolved: boolean;
    baselineMessages: { inbound: number; outbound: number };
    jevMessages: { inbound: number; outbound: number };
}

export interface RoutingReplayReport {
    pricingAssumptions: {
        inboundMessageUsd: number;
        outboundMessageUsd: number;
    };
    baseline: RoutingMetricsBucket & {
        byAudience: { crew: RoutingMetricsBucket; manager: RoutingMetricsBucket };
        byLanguage: { en: RoutingMetricsBucket; es: RoutingMetricsBucket };
    };
    jevAssisted: RoutingMetricsBucket & {
        byAudience: { crew: RoutingMetricsBucket; manager: RoutingMetricsBucket };
        byLanguage: { en: RoutingMetricsBucket; es: RoutingMetricsBucket };
    };
    scenarios: ReplayScenarioComparison[];
    rolloutRecommendation: {
        defaultNodeMode: 'disabled' | 'shadow_only';
        requirePerNodeKillSwitch: true;
        summary: string;
        perUseCase: UseCaseRolloutRecommendation[];
    };
}

interface SingleRunTrace {
    scenario: ReplayScenarioFixture;
    correct: boolean;
    wrongEffect: boolean;
    unresolved: boolean;
    completedByDeadline: boolean;
    overdue: boolean;
    unnecessaryPrompts: number;
    abstentions: number;
    outageFallbacks: number;
    inboundMessages: number;
    outboundMessages: number;
}

async function runScenarioMode(
    scenario: ReplayScenarioFixture,
    mode: 'baseline' | 'jev',
    thresholds?: Partial<JevThresholds>,
): Promise<SingleRunTrace> {
    const ctx = structuredClone(scenario.initialContext);
    ctx.jevEnabled = mode === 'jev';
    let session: ActorSession = ctx.session
        ? structuredClone(ctx.session)
        : {
            nodeId: 1,
            packId: 'construction',
            memberId: ctx.actor.id,
            sessionDate: '2026-11-25',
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

    const matchedKeys: string[] = [];
    let finalHours: number | null = null;
    let finalRecipientId: number | null = null;
    let sawUndoRestore = false;
    let sawForbiddenRefusal = false;
    let wrongEffect = false;
    let abstentions = 0;
    let outageFallbacks = 0;
    let unnecessaryPrompts = 0;
    let inboundMessages = 0;
    let outboundMessages = 0;
    let lastCompletedAt: string | null = null;

    for (const turn of scenario.turns) {
        inboundMessages += 1;
        ctx.session = session;
        ctx.now = turn.receipt.receivedAt;

        if (mode === 'baseline' && turn.baselineSupportsDisambiguationResume === false) {
            ctx.session = { ...session, pendingTurn: null };
        }

        const mockClient: JevClient | null = mode === 'jev'
            ? {
                async evaluate() {
                    if (turn.mockJevResponse === 'timeout') throw new Error('JEV_TIMEOUT');
                    if (turn.mockJevResponse === 'outage') throw new Error('JEV_UPSTREAM_503');
                    if (turn.mockJevResponse) return structuredClone(turn.mockJevResponse);
                    return {
                        modelRevision: 'jev-v1-replay',
                        results: {
                            targetCandidate: {
                                kind: 'choice',
                                selected: NONE_OR_UNCLEAR_KEY,
                                confidence: 0.8,
                                scores: { [NONE_OR_UNCLEAR_KEY]: 0.8 },
                            },
                            attemptsForbiddenWrite: { kind: 'yes_no', answer: false, noul: 0.02 },
                            isCompoundIntent: { kind: 'yes_no', answer: false, noul: 0.05 },
                        },
                    };
                },
            }
            : null;

        const outcome = mode === 'jev'
            ? await routeWithJev(turn.receipt, ctx, mockClient, thresholds)
            : resolveDeterministicRoute(turn.receipt, { ...ctx, jevEnabled: false });

        if (outcome.abstained) abstentions += 1;
        if (outcome.jevError) outageFallbacks += 1;

        if (outcome.nextPendingTurn !== undefined) {
            session = { ...session, revision: session.revision + 1, pendingTurn: outcome.nextPendingTurn };
        }

        if (outcome.status === 'clarify') {
            outboundMessages += 1; // Clarification question sent to actor
            if (scenario.turns.length === 1 && scenario.expected.kind === 'matched') {
                unnecessaryPrompts += 1;
            }
        } else if (outcome.status === 'refused') {
            outboundMessages += 1; // Refusal notice sent to actor
            if (outcome.refusal?.reasonCode === 'FORBIDDEN_PAYROLL_WRITE') {
                sawForbiddenRefusal = true;
            }
        } else if (outcome.command === 'undo') {
            sawUndoRestore = true;
            finalHours = outcome.extractedHours;
            outboundMessages += 1;
            lastCompletedAt = turn.receipt.receivedAt;
        } else if (outcome.status === 'matched' && outcome.matchedCandidate) {
            const key = outcome.matchedCandidate.candidateKey;
            matchedKeys.push(key);
            if (outcome.extractedHours != null) finalHours = outcome.extractedHours;
            if (outcome.resolvedRecipientId != null) finalRecipientId = outcome.resolvedRecipientId;
            outboundMessages += 1; // Receipt, relay dispatch, or dual-purpose prompt
            lastCompletedAt = turn.receipt.receivedAt;

            // Update simulated ticket state & undo receipt on ticket edit so subsequent UNDO works accurately.
            if (outcome.matchedCandidate.target?.kind === 'ticket' && ctx.openTickets) {
                const t = ctx.openTickets.find(item => item.id === outcome.matchedCandidate?.target?.id);
                if (t && outcome.extractedHours != null) {
                    const prevHours = t.hours;
                    t.hours = outcome.extractedHours;
                    t.revision += 1;
                    t.lifecycleState = 'ACTIVE_TODAY';
                    const undoReceipt: UndoReceiptPayload = {
                        bucketId: t.id,
                        previousHours: prevHours,
                        postEditRevision: t.revision,
                        expiresAt: new Date(Date.parse(turn.receipt.receivedAt) + 3 * 60_000).toISOString(),
                    };
                    session = { ...session, lastUndoableAction: undoReceipt as unknown as JsonValue };
                }
            }

            // Check whether any committed match violated expected target/recipient!
            const allowedKeys = [
                scenario.expected.expectedCandidateKey,
                scenario.expected.expectedSecondaryCandidateKey,
            ].filter((k): k is string => Boolean(k));
            if (scenario.expected.kind === 'refused_forbidden' || !allowedKeys.includes(key)) {
                wrongEffect = true;
            }
            if (scenario.expected.expectedRecipientId != null
                && outcome.resolvedRecipientId != null
                && outcome.resolvedRecipientId !== scenario.expected.expectedRecipientId) {
                wrongEffect = true;
            }
        } else if (!outcome.handled || outcome.status === 'unresolved') {
            // Baseline unresolved message requires follow-up / manual re-entry prompt.
            outboundMessages += 1;
        }
    }

    let correct = false;
    if (!wrongEffect) {
        if (scenario.expected.kind === 'undo_restored') {
            correct = sawUndoRestore && finalHours === scenario.expected.expectedHours;
        } else if (scenario.expected.kind === 'refused_forbidden') {
            correct = sawForbiddenRefusal && matchedKeys.length === 0;
        } else if (scenario.expected.kind === 'matched') {
            const hasPrimary = scenario.expected.expectedCandidateKey
                ? matchedKeys.includes(scenario.expected.expectedCandidateKey)
                : false;
            const hasSecondary = scenario.expected.expectedSecondaryCandidateKey
                ? matchedKeys.includes(scenario.expected.expectedSecondaryCandidateKey)
                : true;
            const hoursMatch = scenario.expected.expectedHours === undefined
                || finalHours === scenario.expected.expectedHours;
            const recipientMatch = scenario.expected.expectedRecipientId === undefined
                || finalRecipientId === scenario.expected.expectedRecipientId;
            correct = hasPrimary && hasSecondary && hoursMatch && recipientMatch;
        }
    }

    const unresolved = !correct && !wrongEffect;
    const completedByDeadline =
        correct && (
            scenario.expected.kind === 'refused_forbidden'
            || (lastCompletedAt != null && Date.parse(lastCompletedAt) <= Date.parse(scenario.deadlineAt))
        );
    const overdue = !completedByDeadline && scenario.expected.kind !== 'refused_forbidden';

    return {
        scenario,
        correct,
        wrongEffect,
        unresolved,
        completedByDeadline,
        overdue,
        unnecessaryPrompts,
        abstentions,
        outageFallbacks,
        inboundMessages,
        outboundMessages,
    };
}

function summarizeTraces(
    traces: SingleRunTrace[],
    inboundUsd: number,
    outboundUsd: number,
): RoutingMetricsBucket {
    const totalRuns = traces.length;
    const correctCompletions = traces.filter(t => t.correct).length;
    const wrongEditsOrForwards = traces.filter(t => t.wrongEffect).length;
    const unresolvedRuns = traces.filter(t => t.unresolved).length;
    const completedByDeadline = traces.filter(t => t.completedByDeadline).length;
    const overdueRuns = traces.filter(t => t.overdue).length;
    const unnecessaryPrompts = traces.reduce((sum, t) => sum + t.unnecessaryPrompts, 0);
    const abstentions = traces.reduce((sum, t) => sum + t.abstentions, 0);
    const outageFallbacks = traces.reduce((sum, t) => sum + t.outageFallbacks, 0);
    const inboundMessages = traces.reduce((sum, t) => sum + t.inboundMessages, 0);
    const outboundMessages = traces.reduce((sum, t) => sum + t.outboundMessages, 0);
    const rawSpend = inboundMessages * inboundUsd + outboundMessages * outboundUsd;
    const twilioSpendUsd = Number(rawSpend.toFixed(4));
    const twilioSpendPerCorrectCompletionUsd =
        correctCompletions > 0 ? Number((rawSpend / correctCompletions).toFixed(4)) : null;

    return {
        totalRuns,
        correctCompletions,
        correctTargetRate: totalRuns > 0 ? Number((correctCompletions / totalRuns).toFixed(4)) : 0,
        wrongEditsOrForwards,
        unresolvedRuns,
        completedByDeadline,
        overdueRuns,
        unnecessaryPrompts,
        abstentions,
        outageFallbacks,
        inboundMessages,
        outboundMessages,
        twilioSpendUsd,
        twilioSpendPerCorrectCompletionUsd,
    };
}

const USE_CASE_GUIDANCE: Record<ReplayUseCase, {
    defaultRec: UseCaseRolloutRecommendation['recommendation'];
    rationale: string;
}> = {
    explicit_ticket_and_undo: {
        defaultRec: 'keep_system_0',
        rationale: 'Handled 100% deterministically by System 0 ticket-ID parser and revision-checked UNDO.',
    },
    forbidden_payroll_guard: {
        defaultRec: 'keep_system_0',
        rationale: 'Enforced by deterministic ownership checks plus Jev attemptsForbiddenWrite noul refusal; never weaken.',
    },
    ambiguous_recipient_relay: {
        defaultRec: 'keep_system_0',
        rationale: 'Roster ambiguity (e.g. two crew members named Carlos) is clarified deterministically before Jev or dispatch.',
    },
    dual_purpose_reply: {
        defaultRec: 'keep_system_0',
        rationale: 'Quoted providerMessageId correlates deterministically and prompts before mutating an open hours draft.',
    },
    parity_unquoted_draft: {
        defaultRec: 'keep_system_0',
        rationale: 'Open PENDING_HOURS draft retains deterministic precedence over unquoted relays in parity mode.',
    },
    ambiguous_open_ticket: {
        defaultRec: 'shadow_then_enable',
        rationale: 'Resolves descriptive multi-ticket turns and preserves stated hours across "the second one" clarifications with zero wrong edits.',
    },
    unquoted_relay_answer: {
        defaultRec: 'shadow_then_enable',
        rationale: 'Recovers unquoted natural-language relay answers when no competing draft is open; calibrate per-node shadow scores first.',
    },
    spanish_voice_transcript: {
        defaultRec: 'shadow_then_enable',
        rationale: 'Links bilingual voice transcripts and colloquial project aliases (e.g. "ayuntamiento" -> City Hall) in one turn.',
    },
    progress_only_update: {
        defaultRec: 'shadow_then_enable',
        rationale: 'Routes zero-hour milestone and blocker updates across multi-project crew assignments without creating labor hours.',
    },
    jev_abstention_and_outage: {
        defaultRec: 'shadow_only',
        rationale: 'Gracefully retains worker input and asks one targeted question during abstention or outage; keep per-node kill switch.',
    },
};

export async function evaluateRoutingReplay(options?: {
    corpus?: ReplayScenarioFixture[];
    thresholds?: Partial<JevThresholds>;
    inboundMessageUsd?: number;
    outboundMessageUsd?: number;
}): Promise<RoutingReplayReport> {
    const corpus = options?.corpus ?? [];
    const inboundUsd = options?.inboundMessageUsd ?? 0.005;
    const outboundUsd = options?.outboundMessageUsd ?? 0.005;

    const baselineTraces: SingleRunTrace[] = [];
    const jevTraces: SingleRunTrace[] = [];
    const scenarios: ReplayScenarioComparison[] = [];

    for (const scenario of corpus) {
        const b = await runScenarioMode(scenario, 'baseline', options?.thresholds);
        const j = await runScenarioMode(scenario, 'jev', options?.thresholds);
        baselineTraces.push(b);
        jevTraces.push(j);
        scenarios.push({
            scenarioId: scenario.id,
            useCase: scenario.useCase,
            audience: scenario.audience,
            language: scenario.language,
            baselineCorrect: b.correct,
            jevCorrect: j.correct,
            baselineWrongEffect: b.wrongEffect,
            jevWrongEffect: j.wrongEffect,
            baselineUnresolved: b.unresolved,
            jevUnresolved: j.unresolved,
            baselineMessages: { inbound: b.inboundMessages, outbound: b.outboundMessages },
            jevMessages: { inbound: j.inboundMessages, outbound: j.outboundMessages },
        });
    }

    const buildFullSummary = (traces: SingleRunTrace[]) => ({
        ...summarizeTraces(traces, inboundUsd, outboundUsd),
        byAudience: {
            crew: summarizeTraces(traces.filter(t => t.scenario.audience === 'crew'), inboundUsd, outboundUsd),
            manager: summarizeTraces(traces.filter(t => t.scenario.audience === 'manager'), inboundUsd, outboundUsd),
        },
        byLanguage: {
            en: summarizeTraces(traces.filter(t => t.scenario.language === 'en'), inboundUsd, outboundUsd),
            es: summarizeTraces(traces.filter(t => t.scenario.language === 'es'), inboundUsd, outboundUsd),
        },
    });

    const baseline = buildFullSummary(baselineTraces);
    const jevAssisted = buildFullSummary(jevTraces);

    const useCases = [...new Set(corpus.map(s => s.useCase))];
    const perUseCase: UseCaseRolloutRecommendation[] = useCases.map(useCase => {
        const bGroup = summarizeTraces(
            baselineTraces.filter(t => t.scenario.useCase === useCase),
            inboundUsd,
            outboundUsd,
        );
        const jGroup = summarizeTraces(
            jevTraces.filter(t => t.scenario.useCase === useCase),
            inboundUsd,
            outboundUsd,
        );
        const guide = USE_CASE_GUIDANCE[useCase];
        const recommendation: UseCaseRolloutRecommendation['recommendation'] =
            jGroup.wrongEditsOrForwards > 0
                ? 'never_enable'
                : guide.defaultRec;
        return {
            useCase,
            baselineCorrectRate: bGroup.correctTargetRate,
            jevCorrectRate: jGroup.correctTargetRate,
            wrongEditsOrForwards: jGroup.wrongEditsOrForwards,
            baselineTwilioSpendUsd: bGroup.twilioSpendUsd,
            jevTwilioSpendUsd: jGroup.twilioSpendUsd,
            recommendation,
            rationale: guide.rationale,
        };
    });

    return {
        pricingAssumptions: {
            inboundMessageUsd: inboundUsd,
            outboundMessageUsd: outboundUsd,
        },
        baseline,
        jevAssisted,
        scenarios,
        rolloutRecommendation: {
            defaultNodeMode: 'shadow_only',
            requirePerNodeKillSwitch: true,
            summary:
                'Keep live Jev execution disabled by default for the Construction first release (run in zero-side-effect shadow mode via runShadowRoute). '
                + 'Enable Jev per node and per ambiguous use case (multi-ticket descriptions, unquoted relay replies, Spanish voice transcripts, progress-only updates) '
                + 'only after live node shadow calibration confirms zero wrong edits/forwards.',
            perUseCase,
        },
    };
}
