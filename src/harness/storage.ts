import type {
    CoordinationScope, EffectWriter, EvidenceEvent, GoalStatus, InboundReceipt,
    OutboundIntent, RecordRef, SourceRef, Scope, SendResult, Tenant, TurnCommitment, WorkflowPin,
} from './types.js';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface CoordinationGoal extends CoordinationScope {
    id: number;
    revision: number;
    workflow: WorkflowPin;
    objective: string;
    ownerId: number | null;
    participants: { memberId: number; role: string; assignedAt: string }[];
    period: { startsOn: string; endsOn: string };
    deadlineAt: string;
    nextCheckpointAt: string | null;
    completionRule: JsonValue;
    status: GoalStatus;
    linkedEvidence: RecordRef[];
}

export interface CoordinationJob extends CoordinationScope {
    id: number;
    workflow: WorkflowPin;
    goal: { id: number; revision: number } | null;
    idempotencyKey: string;
    status: 'OPEN' | 'HELD' | 'COMPLETED' | 'EXPIRED' | 'CANCELLED';
    expiresAt: string;
    slaAt: string | null;
    relay?: { kind: 'relay_one' | 'fan_out'; question: string; project?: string };
}

export interface CoordinationDelivery extends CoordinationScope {
    id: number;
    jobId: number;
    recipientId: number;
    channel: OutboundIntent['channel'];
    status: 'HELD' | 'SENT' | 'ANSWERED' | 'TIMED_OUT' | 'SKIPPED_POLICY';
    releaseAt: string | null;
    providerMessageId: string | null;
}

export interface ActorSessionKey extends Tenant {
    memberId: number;
    sessionDate: string;
}

export interface ActorSession extends ActorSessionKey {
    revision: number;
    context: CoordinationScope | null;
    pendingTurn: JsonValue;
    lastUndoableAction: JsonValue;
    recentTurns: JsonValue[];
    recentTargets: JsonValue[];
    nudgeCount: number;
    lastNudgeAt: string | null;
    snoozeNudgesUntil: string | null;
    shiftReconciled: boolean;
    operationalMemory?: JsonValue;
}

export interface StoredReceipt {
    receipt: InboundReceipt;
    state: 'pending' | 'processed';
    acknowledgement: string | null;
}

export interface IntentClaim {
    intent: OutboundIntent;
    token: string;
    leaseUntil: string;
}

export interface HarnessStorage extends EffectWriter {
    recordReceipt(receipt: InboundReceipt): Promise<StoredReceipt>;
    completeReceipt(tenant: Tenant, source: SourceRef, acknowledgement: string): Promise<boolean>;
    listEvidence(scope: Scope): Promise<EvidenceEvent[]>;
    listGoals(scope: CoordinationScope): Promise<CoordinationGoal[]>;
    // A null expected revision creates the first revision. Subsequent writes use compare-and-set.
    saveGoal(goal: CoordinationGoal, expectedRevision: number | null): Promise<boolean>;
    getSession(key: ActorSessionKey): Promise<ActorSession | null>;
    saveSession(session: ActorSession, expectedRevision: number | null): Promise<boolean>;
    claimDueIntents(tenant: Tenant, now: string, leaseUntil: string, limit: number, effectKey?: string): Promise<IntentClaim[]>;
    // Unknown provider acceptance requires reconciliation before another send can be claimed.
    completeIntent(claim: IntentClaim, now: string, result: SendResult, retryAt?: string): Promise<boolean>;
    /** Optional decision ledger — Fake and Postgres adapters implement this for audit/replay. */
    appendTurnCommitment?(commitment: TurnCommitment): Promise<void>;
    listTurnCommitments?(tenant: Tenant, source?: SourceRef): Promise<TurnCommitment[]>;
}
