import { collapseAuthoritativeEvidence } from '../../services/foremanAgent/evaluators.js';
import { isQuietHours, zonedDayBounds, zonedHourMinute } from '../../services/foremanAgent/time.js';
import type {
    ConciergeAction,
    ConciergeDecisionContext,
    ConciergeDecisionInput,
    ConciergeDecisionOutcome,
    ConciergeDigestContext,
    ConciergeProcess,
    ConciergeScrubContext,
    ConciergeSignal,
    ConciergeSignalContext,
    DigestSection,
} from '../concierge.js';
import {
    reconcileDueGoals,
    reconcileScopesAfterEvidence,
    targetsForEvidence,
} from '../reconcile.js';
import { normalizeLanguage } from '../translate.js';
import type { CoordinationScope, EvidenceEvent } from '../types.js';

function formatHours(hours: number): string {
    return hours.toFixed(1).replace(/\.0$/, '');
}

function looksLikeExplicitCommandOrQuestion(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return true;
    if (trimmed.endsWith('?')) return true;
    if (/^(?:hi|hey|hello|hola|help|ayuda|status|crew|projects|proyectos|goals|metas|my goals|mis metas|wrap up|eod|cierre|today|this week|hoy|esta semana|goal done|meta cumplida)\b/i.test(trimmed)) {
        return true;
    }
    if (/^(?:who|what|where|when|how|which|why|did|is|are|can|could|qui[eé]n|qu[eé]|d[oó]nde|c[oó]mo|cu[aá]ntas)\b/i.test(trimmed)) {
        return true;
    }
    if (/^(?:please\s+)?(?:ask|text|ping|tell|message|pregunta|dile|m[aá]ndale|escr[ií]bele)\b/i.test(trimmed)) {
        return true;
    }
    if (/^#\d+\b|\bticket\s*#?\s*\d+/i.test(trimmed)) return true;
    if (/\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|horas)\b/i.test(trimmed)) return true;
    return false;
}

/**
 * Process 1 — Daily & Weekly Goal Reconciliation.
 * Re-evaluates project goals silently on incoming crew evidence and on due cron checkpoints.
 */
export const dailyGoalsProcess: ConciergeProcess = {
    id: 'daily_goals',
    packId: 'construction',

    async onSignal(signal: ConciergeSignal, ctx: ConciergeSignalContext): Promise<ConciergeAction[]> {
        if (signal.kind !== 'evidence') return [];
        const targets = targetsForEvidence(signal.evidence, signal.projects);
        if (targets.length === 0) return [];
        return [{
            kind: 'silent_fix',
            key: `daily_goals:evidence:${signal.evidence.record.kind}:${signal.evidence.record.id}:${signal.evidence.record.revision}`,
            apply: async () => {
                await reconcileScopesAfterEvidence(ctx.storage, targets, ctx.nowIso, ctx.options);
            },
        }];
    },

    async scrub(now: Date, ctx: ConciergeScrubContext): Promise<ConciergeAction[]> {
        if (ctx.enableGoalReconcile === false || ctx.scopes.length === 0) return [];
        return [{
            kind: 'silent_fix',
            key: `daily_goals:due:${ctx.nodeId}:${now.toISOString()}`,
            apply: async () => {
                await reconcileDueGoals(
                    ctx.storage,
                    ctx.scopes.map(s => ({ ...s, projectName: ctx.scopeNames?.get(s.scopeRef) ?? s.scopeRef })),
                    now,
                    ctx.options,
                );
            },
        }];
    },
};

/**
 * Process 2 — Timesheet Hygiene & 4:30 PM Crew Daily Receipt.
 * Pairs with Smart Replies: crew intake stays silent all day, and this process sends
 * ONE consolidated end-of-day receipt per active worker so they can verify all tickets in 1 message.
 */
export const timesheetHygieneProcess: ConciergeProcess = {
    id: 'timesheet_hygiene',
    packId: 'construction',

    async scrub(now: Date, ctx: ConciergeScrubContext): Promise<ConciergeAction[]> {
        if (ctx.schedules?.enableWorkerDailyReceipt !== true) return [];
        if (ctx.scopes.length === 0 || isQuietHours(ctx.timeZone, now)) return [];

        const { hour, minute } = zonedHourMinute(ctx.timeZone, now);
        const localMins = hour * 60 + minute;
        const startMins = (ctx.schedules.workerReceiptStartHour ?? 16) * 60 + (ctx.schedules.workerReceiptStartMinute ?? 30);
        const endMins = (ctx.schedules.workerReceiptEndHour ?? 18) * 60;
        if (localMins < startMins || localMins >= endMins) return [];

        const bounds = zonedDayBounds(ctx.timeZone, now);
        const localDate = bounds.label;
        const nowIso = now.toISOString();
        const expiresAt = bounds.end.getTime() > now.getTime()
            ? bounds.end.toISOString()
            : new Date(now.getTime() + 4 * 60 * 60 * 1000).toISOString();

        // Group active labor records committed today by worker across all unique project scopes.
        const seenScopeRefs = new Set<string>();
        const workerEntries = new Map<number, { scope: CoordinationScope; items: Array<{ ticketId: number; scopeLabel: string; hours: number }> }>();

        for (const scope of ctx.scopes) {
            if (seenScopeRefs.has(scope.scopeRef)) continue;
            seenScopeRefs.add(scope.scopeRef);

            const { active } = collapseAuthoritativeEvidence(await ctx.storage.listEvidence(scope));
            const scopeLabel = ctx.scopeNames?.get(scope.scopeRef) ?? scope.scopeRef;

            for (const ev of active) {
                if (ev.effectiveDate !== localDate || ev.hours === null || ev.hours <= 0) continue;
                const bucket = workerEntries.get(ev.actorId) ?? { scope, items: [] };
                bucket.items.push({
                    ticketId: ev.record.id,
                    scopeLabel,
                    hours: ev.hours,
                });
                workerEntries.set(ev.actorId, bucket);
            }
        }

        const actions: ConciergeAction[] = [];
        for (const [workerId, data] of workerEntries.entries()) {
            const participant = ctx.resolveParticipant
                ? await ctx.resolveParticipant({ nodeId: ctx.nodeId, packId: ctx.packId }, workerId)
                : null;
            const lang = normalizeLanguage(participant?.language);
            const total = data.items.reduce((sum, item) => sum + item.hours, 0);
            const parts = data.items
                .sort((a, b) => a.ticketId - b.ticketId)
                .map(item => `#${item.ticketId} ${item.scopeLabel} ${formatHours(item.hours)}h`);
            const sampleId = data.items[0].ticketId;

            const body = lang === 'es'
                ? `Resumen de hoy (${localDate}): ${parts.join(' · ')} (${formatHours(total)}h en total). Responde "#${sampleId} cambiar a 4h" si algo falta.`
                : `Today (${localDate}): ${parts.join(' · ')} (${formatHours(total)}h total). Reply "#${sampleId} change to 4h" if anything looks off.`;

            const effectKey = `worker-receipt:${ctx.nodeId}:${ctx.packId}:member:${workerId}:date:${localDate}`;
            actions.push({
                kind: 'nudge_batched',
                intent: {
                    nodeId: ctx.nodeId,
                    packId: ctx.packId,
                    scopeKind: data.scope.scopeKind,
                    scopeRef: data.scope.scopeRef,
                    version: 1,
                    effectKey,
                    goal: null,
                    source: {
                        provider: 'harness',
                        accountId: `node-${ctx.nodeId}`,
                        eventId: effectKey,
                    },
                    coordinatorId: data.scope.coordinatorId,
                    recipientId: workerId,
                    purpose: 'digest',
                    channel: participant?.channel ?? 'whatsapp',
                    body,
                    releaseAt: nowIso,
                    expiresAt,
                },
            });
        }

        return actions;
    },
};

interface BlockedCandidate {
    scope: CoordinationScope;
    goalId: number;
    goalRevision: number;
    objective: string;
    scopeLabel: string;
    blockerQuote: string;
    reporterId: number;
}

async function findActiveBlockersForCoordinator(
    storage: ConciergeDecisionContext['storage'],
    scopes: readonly CoordinationScope[],
    coordinatorId: number,
    scopeNames?: ReadonlyMap<string, string>,
): Promise<BlockedCandidate[]> {
    const candidates: BlockedCandidate[] = [];
    const seenGoalKeys = new Set<string>();

    for (const scope of scopes) {
        if (scope.coordinatorId !== coordinatorId) continue;
        const goals = await storage.listGoals(scope);
        const blockedGoals = goals.filter(g => g.status === 'blocked');
        if (blockedGoals.length === 0) continue;

        const { active } = collapseAuthoritativeEvidence(await storage.listEvidence(scope));
        const latestBlocker = findLatestUnresolvedBlocker(active, coordinatorId);
        if (!latestBlocker) continue;

        const scopeLabel = scopeNames?.get(scope.scopeRef) ?? scope.scopeRef;
        for (const goal of blockedGoals) {
            const key = `${scope.scopeRef}:${goal.id}`;
            if (seenGoalKeys.has(key)) continue;
            seenGoalKeys.add(key);
            candidates.push({
                scope,
                goalId: goal.id,
                goalRevision: goal.revision,
                objective: goal.objective,
                scopeLabel,
                blockerQuote: latestBlocker.quote,
                reporterId: latestBlocker.actorId,
            });
        }
    }

    return candidates;
}

function findLatestUnresolvedBlocker(
    activeEvidence: readonly EvidenceEvent[],
    coordinatorId: number,
): { quote: string; actorId: number } | null {
    const sorted = [...activeEvidence].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    const resolvedQuotes = new Set<string>();
    for (const ev of sorted) {
        if (!ev.blocker) continue;
        const norm = ev.blocker.quote.trim().toLowerCase();
        if (ev.blocker.state === 'resolved') {
            resolvedQuotes.add(norm);
            continue;
        }
        if (ev.blocker.state === 'reported' && !resolvedQuotes.has(norm) && ev.actorId !== coordinatorId) {
            return { quote: ev.blocker.quote.trim(), actorId: ev.actorId };
        }
    }
    return null;
}

/**
 * Process 3 — 2-Way Blocker Mediation.
 * When a crew member reports a blocker, the foreman gets escalated; when the foreman replies
 * with instructions ("Pick them up at Home Depot PO #44"), this process automatically relays
 * the decision back to the blocked worker without requiring an explicit "ask <name>" command.
 */
export const blockerMediationProcess: ConciergeProcess = {
    id: 'blocker_mediation',
    packId: 'construction',

    async onDecision(
        input: ConciergeDecisionInput,
        ctx: ConciergeDecisionContext,
    ): Promise<ConciergeDecisionOutcome | null> {
        const text = input.text.trim();
        if (looksLikeExplicitCommandOrQuestion(text)) return null;

        const candidates = await findActiveBlockersForCoordinator(
            ctx.storage,
            input.scopes,
            input.coordinatorId,
            input.scopeNames,
        );
        if (candidates.length === 0) return null;

        let matched: BlockedCandidate | null = null;
        if (candidates.length === 1) {
            matched = candidates[0];
        } else {
            const lower = text.toLowerCase();
            const filtered = candidates.filter(c =>
                lower.includes(c.scopeLabel.toLowerCase())
                || c.blockerQuote.toLowerCase().split(/\s+/).some(w => w.length >= 4 && lower.includes(w)),
            );
            if (filtered.length === 1) {
                matched = filtered[0];
            }
        }
        if (!matched) return null;

        const worker = input.resolveParticipant
            ? await input.resolveParticipant({ nodeId: input.nodeId, packId: input.packId }, matched.reporterId)
            : null;
        const workerName = worker?.fullName?.trim() || `member #${matched.reporterId}`;
        const foremanFirst = input.coordinatorName.trim().split(/\s+/)[0] || 'Your foreman';
        const nowIso = input.now.toISOString();
        const expiresAt = new Date(input.now.getTime() + 8 * 60 * 60 * 1000).toISOString();
        const effectKey = `blocker-mediation:${matched.scope.scopeRef}:g${matched.goalId}:r${matched.goalRevision}:${input.source.eventId}`;

        const relayBody = `Update from ${foremanFirst} (${matched.scopeLabel} — ${matched.blockerQuote}): ${text}`;
        const foremanReply = input.coordinatorLang === 'es'
            ? `Le pasé tu respuesta a ${workerName} en ${matched.scopeLabel}: "${text}".`
            : `Passed your update to ${workerName} on ${matched.scopeLabel}: "${text}".`;

        return {
            handled: true,
            reply: foremanReply,
            actions: [{
                kind: 'interrupt_now',
                intent: {
                    nodeId: input.nodeId,
                    packId: input.packId,
                    scopeKind: matched.scope.scopeKind,
                    scopeRef: matched.scope.scopeRef,
                    version: 1,
                    effectKey,
                    goal: { id: matched.goalId, revision: matched.goalRevision },
                    source: input.source,
                    coordinatorId: input.coordinatorId,
                    correlationKey: `blocker:${matched.goalId}:${matched.goalRevision}`,
                    recipientId: matched.reporterId,
                    purpose: 'relay',
                    channel: worker?.channel ?? 'whatsapp',
                    body: relayBody,
                    releaseAt: nowIso,
                    expiresAt,
                },
            }],
        };
    },

    async summarizeForDigest(ctx: ConciergeDigestContext): Promise<DigestSection | null> {
        if (ctx.recipientRole !== 'coordinator') return null;
        const blocked = await findActiveBlockersForCoordinator(
            ctx.storage,
            ctx.scopes,
            ctx.recipientId,
            ctx.scopeNames,
        );
        if (blocked.length === 0) return null;

        const title = ctx.language === 'es' ? 'Bloqueos activos' : 'Active blockers';
        const lines = blocked.map(b => `${b.scopeLabel} (#${b.goalId}): ${b.blockerQuote}`);
        return { title, lines };
    },
};

export const DEFAULT_CONSTRUCTION_PROCESSES: ConciergeProcess[] = [
    dailyGoalsProcess,
    timesheetHygieneProcess,
    blockerMediationProcess,
];
