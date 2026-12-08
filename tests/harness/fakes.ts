import type {
    ActorSession, ActorSessionKey, CoordinationGoal, HarnessStorage, IntentClaim, StoredReceipt,
} from '../../src/harness/storage.js';
import type {
    CoordinationScope, Dispatcher, EvidenceEvent, InboundReceipt, OutboundIntent, Scope, SendResult, SourceRef, Tenant,
    TurnCommitment,
} from '../../src/harness/types.js';

const tenantKey = ({ nodeId, packId }: Tenant) => [nodeId, packId] as const;
const scopeKey = (scope: Scope) => [...tenantKey(scope), scope.scopeKind, scope.scopeRef] as const;
const goalScopeKey = (scope: CoordinationScope) => [...scopeKey(scope), scope.coordinatorId] as const;
const sessionKey = (session: ActorSessionKey) => JSON.stringify([...tenantKey(session), session.memberId, session.sessionDate]);
const receiptKey = ({ provider, accountId, eventId }: SourceRef) => JSON.stringify([provider, accountId, eventId]);
const intentKey = (intent: OutboundIntent) => JSON.stringify([...tenantKey(intent), intent.effectKey]);
const sameKey = (a: readonly unknown[], b: readonly unknown[]) => a.every((part, index) => part === b[index]);

function saveRevision<T extends { revision: number }>(rows: Map<string, T>, key: string, row: T, expected: number | null) {
    if ((rows.get(key)?.revision ?? null) !== expected || row.revision !== (expected ?? 0) + 1) return false;
    rows.set(key, structuredClone(row));
    return true;
}

interface IntentRow {
    intent: OutboundIntent;
    dueAt: number;
    state: 'queued' | 'sending' | 'finished' | 'reconcile';
    claim?: IntentClaim;
}

export class FakeHarnessStorage implements HarnessStorage {
    private receipts = new Map<string, StoredReceipt>();
    private evidence = new Map<string, EvidenceEvent>();
    private goals = new Map<string, CoordinationGoal>();
    private sessions = new Map<string, ActorSession>();
    private intents = new Map<string, IntentRow>();
    private turns: TurnCommitment[] = [];
    private nextClaim = 0;

    async recordReceipt(receipt: InboundReceipt) {
        const key = receiptKey(receipt.source);
        const existing = this.receipts.get(key);
        if (existing) {
            if (!sameKey(tenantKey(receipt), tenantKey(existing.receipt))) throw new Error('Receipt tenant mismatch');
            return structuredClone(existing);
        }
        const stored: StoredReceipt = { receipt, state: 'pending', acknowledgement: null };
        this.receipts.set(key, structuredClone(stored));
        return structuredClone(stored);
    }

    async completeReceipt(tenant: Tenant, source: SourceRef, acknowledgement: string) {
        const receipt = this.receipts.get(receiptKey(source));
        if (!receipt || receipt.state !== 'pending' || !sameKey(tenantKey(tenant), tenantKey(receipt.receipt))) return false;
        receipt.state = 'processed';
        receipt.acknowledgement = acknowledgement;
        return true;
    }

    async appendEvidence(event: EvidenceEvent) {
        const { kind, id, revision } = event.record;
        const key = JSON.stringify([...scopeKey(event), kind, id, revision]);
        if (!this.evidence.has(key)) this.evidence.set(key, structuredClone(event));
    }

    async listEvidence(scope: Scope) {
        return structuredClone([...this.evidence.values()].filter(event => sameKey(scopeKey(event), scopeKey(scope))));
    }

    async listGoals(scope: CoordinationScope) {
        return structuredClone([...this.goals.values()].filter(goal => sameKey(goalScopeKey(goal), goalScopeKey(scope))));
    }

    async saveGoal(goal: CoordinationGoal, expectedRevision: number | null) {
        const key = JSON.stringify([...goalScopeKey(goal), goal.id]);
        return saveRevision(this.goals, key, goal, expectedRevision);
    }

    async getSession(key: ActorSessionKey) {
        return structuredClone(this.sessions.get(sessionKey(key)) ?? null);
    }

    async saveSession(session: ActorSession, expectedRevision: number | null) {
        if (session.context && !sameKey(tenantKey(session), tenantKey(session.context))) throw new Error('Session context tenant mismatch');
        return saveRevision(this.sessions, sessionKey(session), session, expectedRevision);
    }

    async enqueue(intent: OutboundIntent) {
        const key = intentKey(intent);
        if (!this.intents.has(key)) this.intents.set(key, { intent: structuredClone(intent), dueAt: Date.parse(intent.releaseAt), state: 'queued' });
    }

    async claimDueIntents(tenant: Tenant, now: string, leaseUntil: string, limit: number, effectKey?: string) {
        const nowMs = Date.parse(now);
        if (Date.parse(leaseUntil) <= nowMs) throw new Error('Lease must expire after claim time');
        const claims: IntentClaim[] = [];
        for (const row of this.intents.values()) {
            if (!sameKey(tenantKey(row.intent), tenantKey(tenant))) continue;
            if (effectKey !== undefined && row.intent.effectKey !== effectKey) continue;
            if (row.state === 'sending' && row.claim && Date.parse(row.claim.leaseUntil) <= nowMs) row.state = 'reconcile';
            if (row.state !== 'queued' || claims.length >= limit || row.dueAt > nowMs || Date.parse(row.intent.expiresAt) <= nowMs) continue;
            row.state = 'sending';
            row.claim = { intent: row.intent, token: String(++this.nextClaim), leaseUntil };
            claims.push(structuredClone(row.claim));
        }
        return claims;
    }

    async completeIntent(claim: IntentClaim, now: string, result: SendResult, retryAt?: string) {
        const row = this.intents.get(intentKey(claim.intent));
        if (row?.state !== 'sending' || row.claim?.token !== claim.token || Date.parse(row.claim.leaseUntil) <= Date.parse(now)) return false;
        if (result.status === 'rejected' && result.retryable && retryAt) {
            row.dueAt = Date.parse(retryAt);
            row.state = 'queued';
        } else {
            row.state = result.status === 'unknown' ? 'reconcile' : 'finished';
        }
        return true;
    }

    async appendTurnCommitment(commitment: TurnCommitment) {
        this.turns.push(structuredClone(commitment));
    }

    async listTurnCommitments(tenant: Tenant, source?: SourceRef) {
        return structuredClone(this.turns.filter(turn => {
            if (!sameKey(tenantKey(turn), tenantKey(tenant))) return false;
            if (!source) return true;
            return receiptKey(turn.source) === receiptKey(source);
        }));
    }
}

export class FakeDispatcher implements Dispatcher {
    readonly attempts: OutboundIntent[] = [];

    constructor(private readonly results: SendResult[] = []) {}

    async send(intent: OutboundIntent): Promise<SendResult> {
        this.attempts.push(structuredClone(intent));
        return this.results[this.attempts.length - 1] ?? {
            status: 'accepted', providerMessageId: `fake-${this.attempts.length}`,
        };
    }
}
