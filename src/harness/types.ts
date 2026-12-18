// Versioned, JSON-serializable boundaries between intake, reconciliation and delivery.
export type PackId = 'construction' | 'restoration' | 'property_maintenance';
export interface Tenant {
    nodeId: number;
    packId: PackId;
}
export interface Scope extends Tenant {
    scopeKind: 'project' | 'property' | 'site' | 'milestone';
    scopeRef: string;
}
export interface CoordinationScope extends Scope {
    coordinatorId: number;
}
export interface SourceRef {
    provider: 'twilio' | 'harness' | 'web_chat';
    accountId: string;
    eventId: string;
}
export interface InboundReceipt extends Tenant {
    version: 1;
    source: SourceRef;
    actorId: number;
    receivedAt: string;
    text: string;
    mediaRefs: string[];
    replyToProviderId?: string;
    correlationKey?: string;
}
export interface WorkflowPin {
    template: string;
    revision: number;
}
export interface RouteCandidate extends Scope {
    candidateKey: string;
    description: string;
    workflow: WorkflowPin;
    target: { kind: 'goal' | 'delivery' | 'ticket'; id: number; revision: number } | null;
}
export type RouteDecision =
    | { kind: 'matched'; candidateKey: string; source: 'rules' | 'jev' }
    | { kind: 'clarify'; candidateKeys: string[]; promptKey: string }
    | { kind: 'unresolved' };
export interface RouteProposal extends Tenant {
    version: 1;
    source: SourceRef;
    actorId: number;
    correlationKey?: string;
    decision: RouteDecision;
}
export interface RecordRef {
    kind: 'bucket' | 'checkin' | 'incident' | 'reply';
    id: number;
    revision: number;
}
export interface BlockerSignal {
    // Verbatim evidence, produced by a deterministic parser or an explicit report.
    quote: string;
    state: 'reported' | 'resolved';
}
export interface EvidenceEvent extends Scope {
    version: 1;
    source: SourceRef;
    actorId: number;
    correlationKey?: string;
    record: RecordRef;
    occurredAt: string;
    effectiveDate: string; // Local work date, YYYY-MM-DD.
    summary: string;
    hours: number | null; // Only worker-stated hours.
    blocker: BlockerSignal | null;
    readiness: { milestone: string; ready: boolean } | null;
    retracted: boolean;
}
export type GoalStatus = 'draft' | 'active' | 'blocked' | 'completed' | 'overdue' | 'cancelled';
export interface GoalAssessment extends CoordinationScope {
    version: 1;
    goalId: number;
    expectedRevision: number;
    source?: SourceRef;
    correlationKey?: string;
    status: GoalStatus;
    evidence: RecordRef[];
    blockers?: BlockerSignal[];
    outstanding: string[];
    nextCheckpointAt: string | null;
}
export interface OutboundIntent extends Scope {
    version: 1;
    effectKey: string; // Unique within the tenant and pack for this logical effect.
    goal: { id: number; revision: number } | null;
    source: SourceRef;
    coordinatorId?: number;
    correlationKey?: string;
    recipientId: number;
    purpose: 'clarification' | 'receipt' | 'missing_fact' | 'blocker' | 'digest' | 'relay' | 'relay_reply' | 'planning';
    missingFactField?: 'hours' | 'readiness';
    channel: 'whatsapp' | 'sms';
    body: string;
    releaseAt: string;
    expiresAt: string;
}
export type SendResult =
    | { status: 'accepted'; providerMessageId: string }
    | { status: 'rejected'; retryable: boolean }
    | { status: 'unknown' };
export interface Dispatcher {
    send(intent: OutboundIntent, attemptToken?: string): Promise<SendResult>;
}
// Supply a transaction-bound writer when recording a report or applying a goal revision.
// Replaying the same scoped record revision or effect key must produce one logical event.
export interface EffectWriter {
    appendEvidence(event: EvidenceEvent): Promise<void>;
    enqueue(intent: OutboundIntent): Promise<void>;
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** One committed turn: route decision + effects. Answers "for receipt X, what happened?" */
export interface TurnCommitment extends Tenant {
    version: 1;
    source: SourceRef;
    actorId: number;
    decidedBy: 'system_0' | 'jev_system_1' | 'pack_handler' | 'reconciler' | 'tick';
    command?: string | null;
    status?: string | null;
    reply?: string | null;
    effectKeys: string[];
    policyVerdicts?: JsonValue;
    latencyMs?: number | null;
    createdAt: string;
}
