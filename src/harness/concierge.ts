import { createHash } from 'node:crypto';
import type { ReconcileOptions } from '../services/foremanAgent/coordinator.js';
import type { Participant } from './channels.js';
import type { EvidenceProject } from './reconcile.js';
import type { HarnessStorage } from './storage.js';
import type {
    CoordinationScope,
    EvidenceEvent,
    OutboundIntent,
    PackId,
    SourceRef,
    Tenant,
} from './types.js';

/**
 * Shared Attention Budget action tiers returned by ConciergeProcess plugins.
 * Processes never call channel providers directly; the harness executes silent fixes,
 * folds digest items into one scheduled brief, coalesces non-urgent nudges per recipient,
 * and dispatches urgent interrupts immediately through the Policy Gate.
 */
export type ConciergeAction =
    | { kind: 'silent_fix'; key: string; apply: () => Promise<void> }
    | { kind: 'digest_item'; recipientId: number; sectionTitle: string; line: string }
    | { kind: 'nudge_batched'; intent: OutboundIntent }
    | { kind: 'interrupt_now'; intent: OutboundIntent };

export interface DigestSection {
    title: string;
    lines: string[];
}

export type ConciergeSignal = {
    kind: 'evidence';
    evidence: EvidenceEvent;
    projects: readonly EvidenceProject[];
};

export interface ConciergeSignalContext {
    storage: HarnessStorage;
    nowIso: string;
    options?: ReconcileOptions;
}

export interface ConciergeScheduleOptions {
    enableWorkerDailyReceipt?: boolean;
    workerReceiptStartHour?: number;
    workerReceiptStartMinute?: number;
    workerReceiptEndHour?: number;
}

export interface ConciergeScrubContext {
    storage: HarnessStorage;
    nodeId: number;
    packId: PackId;
    timeZone: string;
    scopes: readonly CoordinationScope[];
    scopeNames?: ReadonlyMap<string, string>;
    enableGoalReconcile?: boolean;
    schedules?: ConciergeScheduleOptions;
    resolveParticipant?: (tenant: Tenant, memberId: number) => Promise<Participant | null> | Participant | null;
    options?: ReconcileOptions;
}

export interface ConciergeDecisionInput {
    nodeId: number;
    packId: PackId;
    coordinatorId: number;
    coordinatorName: string;
    coordinatorLang: 'en' | 'es';
    text: string;
    source: SourceRef;
    scopes: readonly CoordinationScope[];
    scopeNames?: ReadonlyMap<string, string>;
    now: Date;
    resolveParticipant?: (tenant: Tenant, memberId: number) => Promise<Participant | null> | Participant | null;
}

export interface ConciergeDecisionContext {
    storage: HarnessStorage;
}

export interface ConciergeDecisionOutcome {
    handled: true;
    reply: string;
    actions: ConciergeAction[];
}

export interface ConciergeDigestContext {
    storage: HarnessStorage;
    tenant: Tenant;
    recipientId: number;
    recipientRole: 'coordinator' | 'crew';
    scopes: readonly CoordinationScope[];
    scopeNames?: ReadonlyMap<string, string>;
    localDate: string;
    language: 'en' | 'es';
    now: Date;
}

/**
 * Extensible business-process plugin for the Ambient Concierge harness.
 * Register new processes (e.g. Change Orders, Safety Checks, Material POs, Events Readiness)
 * on a DomainPack without changing the core tick, outbox, policy, or messaging budget.
 */
export interface ConciergeProcess {
    id: string;
    packId: PackId | '*';

    /** React silently to live field evidence or signals. */
    onSignal?(signal: ConciergeSignal, ctx: ConciergeSignalContext): Promise<ConciergeAction[]>;

    /** Periodic background scrub run by cron ticks to close gaps and keep operations humming. */
    scrub?(now: Date, ctx: ConciergeScrubContext): Promise<ConciergeAction[]>;

    /** Mediate a human reply aimed at an item this process surfaced (2-way mediation). */
    onDecision?(
        input: ConciergeDecisionInput,
        ctx: ConciergeDecisionContext,
    ): Promise<ConciergeDecisionOutcome | null>;

    /** Contribute concise lines to a recipient's single scheduled digest ($0 extra messages). */
    summarizeForDigest?(ctx: ConciergeDigestContext): Promise<DigestSection | null>;
}

export interface ApplyConciergeActionsResult {
    silentFixKeys: string[];
    enqueuedKeys: string[];
    digestItems: Array<{ recipientId: number; sectionTitle: string; line: string }>;
}

const PURPOSE_PRIORITY: Record<OutboundIntent['purpose'], number> = {
    blocker: 5,
    missing_fact: 4,
    relay: 3,
    relay_reply: 3,
    planning: 2,
    digest: 1,
};

function buildCoalescedEffectKey(
    base: OutboundIntent,
    effectKeys: string[],
): string {
    const sorted = [...new Set(effectKeys)].sort();
    const joined = sorted.join('|');
    const prefix = `batched:${base.nodeId}:${base.packId}:r${base.recipientId}`;
    if (joined.length <= 64) {
        return `${prefix}:${joined}`;
    }
    const digest = createHash('sha256').update(joined).digest('hex').slice(0, 16);
    return `${prefix}:${digest}`;
}

/**
 * Coalesce non-urgent `nudge_batched` intents targeting the same recipient & channel
 * into ONE outbound message so adding more business processes does not multiply Twilio spend.
 */
export function coalesceBatchedIntents(intents: readonly OutboundIntent[]): OutboundIntent[] {
    if (intents.length <= 1) return [...intents];

    const groups = new Map<string, OutboundIntent[]>();
    for (const intent of intents) {
        const key = `${intent.nodeId}:${intent.packId}:${intent.recipientId}:${intent.channel}`;
        const list = groups.get(key) ?? [];
        list.push(intent);
        groups.set(key, list);
    }

    const result: OutboundIntent[] = [];
    for (const group of groups.values()) {
        if (group.length === 1) {
            result.push(group[0]);
            continue;
        }

        const primary = [...group].sort(
            (a, b) => (PURPOSE_PRIORITY[b.purpose] ?? 0) - (PURPOSE_PRIORITY[a.purpose] ?? 0),
        )[0];

        const uniqueBodies: string[] = [];
        for (const item of group) {
            const trimmed = item.body.trim();
            if (trimmed && !uniqueBodies.includes(trimmed)) {
                uniqueBodies.push(trimmed);
            }
        }

        const releaseMs = Math.min(...group.map(i => Date.parse(i.releaseAt)));
        const expiresMs = Math.min(...group.map(i => Date.parse(i.expiresAt)));
        const effectKey = buildCoalescedEffectKey(primary, group.map(i => i.effectKey));

        result.push({
            ...primary,
            effectKey,
            source: {
                provider: 'harness',
                accountId: `node-${primary.nodeId}`,
                eventId: effectKey,
            },
            body: uniqueBodies.length === 1
                ? uniqueBodies[0]
                : uniqueBodies.map(line => `• ${line}`).join('\n'),
            releaseAt: new Date(releaseMs).toISOString(),
            expiresAt: new Date(expiresMs).toISOString(),
        });
    }

    return result;
}

export async function applyConciergeActions(
    storage: HarnessStorage,
    actions: readonly ConciergeAction[],
): Promise<ApplyConciergeActionsResult> {
    const silentFixKeys: string[] = [];
    const seenFixKeys = new Set<string>();
    const batchedIntents: OutboundIntent[] = [];
    const immediateIntents: OutboundIntent[] = [];
    const digestItems: ApplyConciergeActionsResult['digestItems'] = [];

    for (const action of actions) {
        if (action.kind === 'silent_fix') {
            if (seenFixKeys.has(action.key)) continue;
            seenFixKeys.add(action.key);
            await action.apply();
            silentFixKeys.push(action.key);
        } else if (action.kind === 'digest_item') {
            digestItems.push({
                recipientId: action.recipientId,
                sectionTitle: action.sectionTitle,
                line: action.line,
            });
        } else if (action.kind === 'nudge_batched') {
            batchedIntents.push(action.intent);
        } else if (action.kind === 'interrupt_now') {
            immediateIntents.push(action.intent);
        }
    }

    const enqueuedKeys: string[] = [];
    for (const intent of immediateIntents) {
        await storage.enqueue(intent);
        enqueuedKeys.push(intent.effectKey);
    }

    const coalesced = coalesceBatchedIntents(batchedIntents);
    for (const intent of coalesced) {
        await storage.enqueue(intent);
        enqueuedKeys.push(intent.effectKey);
    }

    return { silentFixKeys, enqueuedKeys, digestItems };
}

export async function runConciergeSignal(
    processes: readonly ConciergeProcess[],
    signal: ConciergeSignal,
    ctx: ConciergeSignalContext,
): Promise<ApplyConciergeActionsResult> {
    const collected: ConciergeAction[] = [];
    for (const process of processes) {
        if (!process.onSignal) continue;
        const actions = await process.onSignal(signal, ctx);
        collected.push(...actions);
    }
    return applyConciergeActions(ctx.storage, collected);
}

export async function runConciergeScrub(
    processes: readonly ConciergeProcess[],
    now: Date,
    ctx: ConciergeScrubContext,
): Promise<ApplyConciergeActionsResult> {
    const collected: ConciergeAction[] = [];
    for (const process of processes) {
        if (!process.scrub) continue;
        const actions = await process.scrub(now, ctx);
        collected.push(...actions);
    }
    return applyConciergeActions(ctx.storage, collected);
}

export async function runConciergeDecision(
    processes: readonly ConciergeProcess[],
    input: ConciergeDecisionInput,
    storage: HarnessStorage,
): Promise<{ handled: false } | { handled: true; reply: string; enqueuedKeys: string[] }> {
    for (const process of processes) {
        if (!process.onDecision) continue;
        const outcome = await process.onDecision(input, { storage });
        if (!outcome?.handled) continue;
        const applied = await applyConciergeActions(storage, outcome.actions);
        return { handled: true, reply: outcome.reply, enqueuedKeys: applied.enqueuedKeys };
    }
    return { handled: false };
}

export async function collectConciergeDigestSections(
    processes: readonly ConciergeProcess[],
    ctx: ConciergeDigestContext,
): Promise<DigestSection[]> {
    const sections: DigestSection[] = [];
    for (const process of processes) {
        if (!process.summarizeForDigest) continue;
        const section = await process.summarizeForDigest(ctx);
        if (section && section.lines.length > 0) {
            sections.push(section);
        }
    }
    return sections;
}
