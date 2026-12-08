import type { CoordinationGoal, HarnessStorage, IntentClaim } from './storage.js';
import type { Dispatcher, EvidenceEvent, OutboundIntent, SendResult, Tenant } from './types.js';

export type DispatchPolicyDecision =
    | { kind: 'send' }
    | { kind: 'skip'; reason: string }
    | { kind: 'defer'; until: string; reason: string };

export interface DispatchDependencies {
    storage: Pick<HarnessStorage, 'claimDueIntents' | 'completeIntent' | 'listGoals' | 'listEvidence'>;
    dispatcher: Dispatcher;
    clock: () => Date;
    // Apply the pack's evidence rules and current recipient policy on each attempt.
    policy: (intent: OutboundIntent, context: {
        now: Date;
        goal: CoordinationGoal | null;
        evidence: EvidenceEvent[];
    }) => Promise<DispatchPolicyDecision>;
    onOutcome?: (intent: OutboundIntent, outcome: DispatchOutcome) => Promise<void> | void;
}

type Outcome =
    | { status: 'accepted'; providerMessageId: string }
    | { status: 'deferred' | 'retry_scheduled'; reason: string; retryAt: string }
    | { status: 'skipped'; reason: string }
    | { status: 'rejected' | 'reconciliation_required' | 'claim_lost' };

export type DispatchOutcome = { effectKey: string } & Outcome;

const permanentRejection = { status: 'rejected', retryable: false } as const;
const transientRejection = { status: 'rejected', retryable: true } as const;
const unknownOutcome = { status: 'unknown' } as const;

async function dispatchClaim(
    claim: IntentClaim,
    deps: DispatchDependencies,
    retryDelayMs: number,
): Promise<DispatchOutcome> {
    const { intent } = claim;
    const { effectKey } = intent;
    const leaseDeadline = Date.parse(claim.leaseUntil);
    let sendDeadline = Date.parse(intent.expiresAt);
    const finish = async (result: SendResult, outcome: Outcome, retryAt?: string): Promise<DispatchOutcome> => {
        const saved = await deps.storage.completeIntent(claim, deps.clock().toISOString(), result, retryAt);
        return saved ? { ...outcome, effectKey } : { effectKey, status: 'claim_lost' };
    };
    const skip = (reason: string) => finish(permanentRejection, { status: 'skipped', reason });
    const retry = (now: number, reason: string) => {
        const at = now + retryDelayMs;
        if (at >= sendDeadline) return finish(permanentRejection, { status: 'rejected' });
        const retryAt = new Date(at).toISOString();
        return finish(transientRejection, { status: 'retry_scheduled', reason, retryAt }, retryAt);
    };

    if (deps.clock().getTime() >= leaseDeadline) return { effectKey, status: 'claim_lost' };
    if (deps.clock().getTime() >= sendDeadline) return skip('expired');

    let decision: DispatchPolicyDecision;
    try {
        let goal: CoordinationGoal | null = null;
        if (intent.goal) {
            if (intent.coordinatorId === undefined) return skip('missing_coordinator');
            const goals = await deps.storage.listGoals({ ...intent, coordinatorId: intent.coordinatorId });
            goal = goals.find(item => item.id === intent.goal?.id) ?? null;
            if (!goal || goal.revision !== intent.goal.revision) return skip('stale_goal');
            if (goal.status === 'cancelled') return skip('cancelled_goal');
            if (intent.purpose === 'missing_fact') {
                if (goal.status !== 'active' && goal.status !== 'blocked') return skip('closed_goal');
                sendDeadline = Math.min(sendDeadline, Date.parse(goal.deadlineAt));
            }
        }

        const evidence = intent.purpose === 'missing_fact' ? await deps.storage.listEvidence(intent) : [];
        const policyTime = deps.clock();
        if (policyTime.getTime() >= leaseDeadline) return { effectKey, status: 'claim_lost' };
        if (policyTime.getTime() >= sendDeadline) return skip('expired');
        decision = await deps.policy(intent, { now: policyTime, goal, evidence });
    } catch {
        // No provider call was made, so these failures can be retried safely.
        const now = deps.clock().getTime();
        return now >= sendDeadline ? skip('expired') : retry(now, 'policy_check_failed');
    }

    const now = deps.clock().getTime();
    if (now >= leaseDeadline) return { effectKey, status: 'claim_lost' };
    if (now >= sendDeadline) return skip('expired');
    if (decision.kind === 'skip') return skip(decision.reason);
    if (decision.kind === 'defer') {
        const at = Date.parse(decision.until);
        if (!Number.isFinite(at) || at <= now) return retry(now, 'invalid_policy_deferral');
        if (at >= sendDeadline) return skip('deferral_past_deadline');
        const retryAt = new Date(at).toISOString();
        return finish(transientRejection, { status: 'deferred', reason: decision.reason, retryAt }, retryAt);
    }

    let result: SendResult;
    try {
        result = await deps.dispatcher.send(intent, claim.token);
    } catch {
        result = unknownOutcome;
    }
    if (result.status === 'unknown') return finish(result, { status: 'reconciliation_required' });
    if (result.status === 'accepted') return finish(result, result);
    if (!result.retryable) return finish(result, { status: 'rejected' });
    return retry(deps.clock().getTime(), 'provider_rejected');
}

export async function dispatchDueIntents(
    tenant: Tenant,
    deps: DispatchDependencies,
    { limit = 25, leaseMs = 60_000, retryDelayMs = 60_000, effectKey }: {
        limit?: number;
        leaseMs?: number;
        retryDelayMs?: number;
        effectKey?: string;
    } = {},
): Promise<DispatchOutcome[]> {
    if (!Number.isSafeInteger(limit) || limit < 0
        || !Number.isSafeInteger(leaseMs) || leaseMs <= 0
        || !Number.isSafeInteger(retryDelayMs) || retryDelayMs <= 0) {
        throw new RangeError('Dispatch requires a nonnegative limit and positive lease and retry durations');
    }

    const outcomes: DispatchOutcome[] = [];
    // Claim work just before processing so earlier sends cannot consume later leases.
    while (outcomes.length < limit) {
        const now = deps.clock();
        const leaseUntil = new Date(now.getTime() + leaseMs);
        const [claim] = await deps.storage.claimDueIntents(tenant, now.toISOString(), leaseUntil.toISOString(), 1, effectKey);
        if (!claim) break;
        const outcome = await dispatchClaim(claim, deps, retryDelayMs);
        await deps.onOutcome?.(claim.intent, outcome);
        outcomes.push(outcome);
    }
    return outcomes;
}
