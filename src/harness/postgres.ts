import type { PendingQuery, Row, Sql, TransactionSql } from 'postgres';
import type {
    ActorSession, ActorSessionKey, CoordinationDelivery, CoordinationGoal, CoordinationJob,
    HarnessStorage, IntentClaim, StoredReceipt,
} from './storage.js';
import type {
    CoordinationScope, EvidenceEvent, InboundReceipt, OutboundIntent, Scope, SendResult, SourceRef, Tenant, TurnCommitment,
} from './types.js';
import { parseJobDeliveryCorrelation } from './policy.js';

type ReceiptRow = { payload: InboundReceipt; state: StoredReceipt['state']; acknowledgement: string | null };
type PayloadRow<T> = { payload: T };

export interface IntentReconciliation {
    intent: OutboundIntent;
    token: string;
}

function storedReceipt({ payload, state, acknowledgement }: ReceiptRow): StoredReceipt {
    return { receipt: payload, state, acknowledgement };
}

export class PostgresHarnessStorage implements HarnessStorage {
    constructor(private readonly sql: Sql | TransactionSql) {}

    async withTransaction<T>(work: (storage: PostgresHarnessStorage, tx: TransactionSql) => Promise<T>): Promise<T> {
        const run = async (tx: TransactionSql) => ({ value: await work(new PostgresHarnessStorage(tx), tx) });
        const result = 'savepoint' in this.sql ? await this.sql.savepoint(run) : await this.sql.begin(run);
        return result.value;
    }

    async recordReceipt(receipt: InboundReceipt): Promise<StoredReceipt> {
        const sql = this.sql;
        const { provider, accountId, eventId } = receipt.source;
        const [row] = await sql<ReceiptRow[]>`
            INSERT INTO inbound_receipts (node_id, pack_id, provider, account_id, event_id, payload)
            VALUES (${receipt.nodeId}, ${receipt.packId}, ${provider}, ${accountId}, ${eventId},
                ${JSON.stringify(receipt)}::text::jsonb)
            ON CONFLICT (provider, account_id, event_id) DO UPDATE SET event_id = EXCLUDED.event_id
            WHERE inbound_receipts.node_id = EXCLUDED.node_id AND inbound_receipts.pack_id = EXCLUDED.pack_id
            RETURNING payload, state, acknowledgement
        `;
        if (!row) throw new Error('Receipt tenant mismatch');
        return storedReceipt(row);
    }

    async appendTurnCommitment(turn: TurnCommitment): Promise<void> {
        const sql = this.sql;
        await sql`
            INSERT INTO turn_commitments (node_id, pack_id, provider, account_id, event_id, created_at, payload)
            VALUES (${turn.nodeId}, ${turn.packId}, ${turn.source.provider}, ${turn.source.accountId},
                ${turn.source.eventId}, ${turn.createdAt}, ${JSON.stringify(turn)}::text::jsonb)
            ON CONFLICT DO NOTHING
        `;
    }

    async listTurnCommitments(tenant: Tenant, source?: SourceRef): Promise<TurnCommitment[]> {
        const sql = this.sql;
        const sourceFilter = source ? sql`AND ${this.source(source)}` : sql``;
        const rows = await sql<PayloadRow<TurnCommitment>[]>`
            SELECT payload FROM turn_commitments WHERE ${this.tenant(tenant)} ${sourceFilter}
            ORDER BY created_at, event_id
        `;
        return rows.map(row => row.payload);
    }

    async completeReceipt(tenant: Tenant, source: SourceRef, acknowledgement: string): Promise<boolean> {
        const sql = this.sql;
        const rows = await sql`
            UPDATE inbound_receipts SET state = 'processed', acknowledgement = ${acknowledgement}
            WHERE ${this.tenant(tenant)} AND ${this.source(source)} AND state = 'pending'
        `;
        return rows.count === 1;
    }

    /** Serialize receipt processing and commit the acknowledgement with the handler's database effects. */
    async processReceipt(
        tenant: Tenant, source: SourceRef,
        handler: (receipt: InboundReceipt, storage: PostgresHarnessStorage, tx: TransactionSql) => Promise<string>,
    ): Promise<StoredReceipt | null> {
        return this.withTransaction(async (storage, tx) => {
            const [row] = await tx<ReceiptRow[]>`
                SELECT payload, state, acknowledgement FROM inbound_receipts
                WHERE ${storage.tenant(tenant)} AND ${storage.source(source)}
                FOR UPDATE
            `;
            if (!row) return null;
            if (row.state === 'processed') return storedReceipt(row);
            const acknowledgement = await handler(row.payload, storage, tx);
            const completed = await storage.completeReceipt(tenant, source, acknowledgement);
            if (!completed) throw new Error('Receipt was completed during processing');
            return { receipt: row.payload, state: 'processed', acknowledgement };
        });
    }

    async appendEvidence(event: EvidenceEvent): Promise<void> {
        const sql = this.sql;
        await sql`
            INSERT INTO evidence_events
                (node_id, pack_id, scope_kind, scope_ref, record_kind, record_id, record_revision, occurred_at, payload)
            VALUES (${event.nodeId}, ${event.packId}, ${event.scopeKind}, ${event.scopeRef},
                ${event.record.kind}, ${event.record.id}, ${event.record.revision}, ${event.occurredAt},
                ${JSON.stringify(event)}::text::jsonb)
            ON CONFLICT DO NOTHING
        `;
    }

    async listEvidence(scope: Scope): Promise<EvidenceEvent[]> {
        const sql = this.sql;
        const rows = await sql<PayloadRow<EvidenceEvent>[]>`
            SELECT payload FROM evidence_events WHERE ${this.scope(scope)}
            ORDER BY occurred_at, record_kind, record_id, record_revision
        `;
        return rows.map(({ payload }) => payload);
    }

    async listGoals(scope: CoordinationScope): Promise<CoordinationGoal[]> {
        const sql = this.sql;
        const rows = await sql<PayloadRow<CoordinationGoal>[]>`
            SELECT payload FROM coordination_goals WHERE ${this.coordinationScope(scope)} ORDER BY id
        `;
        return rows.map(({ payload }) => payload);
    }

    async listScopeGoals(scope: Scope): Promise<CoordinationGoal[]> {
        const sql = this.sql;
        const rows = await sql<PayloadRow<CoordinationGoal>[]>`
            SELECT payload FROM coordination_goals WHERE ${this.scope(scope)} ORDER BY id, coordinator_id
        `;
        return rows.map(({ payload }) => payload);
    }

    async getGoalRevision(scope: CoordinationScope, id: number, revision: number): Promise<CoordinationGoal | null> {
        const sql = this.sql;
        const [row] = await sql<PayloadRow<CoordinationGoal>[]>`
            SELECT payload FROM coordination_goal_revisions
            WHERE ${this.coordinationScope(scope)} AND id = ${id} AND revision = ${revision}
        `;
        return row?.payload ?? null;
    }

    async saveGoal(goal: CoordinationGoal, expectedRevision: number | null): Promise<boolean> {
        if (goal.revision !== (expectedRevision ?? 0) + 1) return false;
        const sql = this.sql;
        const payload = JSON.stringify(goal);
        const change = expectedRevision === null
            ? sql`INSERT INTO coordination_goals
                (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id, revision,
                 owner_id, objective, status, deadline_at, next_checkpoint_at, payload)
                VALUES (${goal.nodeId}, ${goal.packId}, ${goal.coordinatorId}, ${goal.scopeKind}, ${goal.scopeRef},
                    ${goal.id}, ${goal.revision}, ${goal.ownerId}, ${goal.objective}, ${goal.status},
                    ${goal.deadlineAt}, ${goal.nextCheckpointAt}, ${payload}::text::jsonb)
                ON CONFLICT DO NOTHING`
            : sql`UPDATE coordination_goals
                SET revision = ${goal.revision}, owner_id = ${goal.ownerId}, objective = ${goal.objective},
                    status = ${goal.status}, deadline_at = ${goal.deadlineAt},
                    next_checkpoint_at = ${goal.nextCheckpointAt}, payload = ${payload}::text::jsonb
                WHERE ${this.coordinationScope(goal)} AND id = ${goal.id} AND revision = ${expectedRevision}`;
        const rows = await sql`
            WITH changed AS (
                ${change}
                RETURNING node_id, pack_id, coordinator_id, scope_kind, scope_ref, id, revision, payload
            )
            INSERT INTO coordination_goal_revisions
                (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id, revision, payload)
            SELECT node_id, pack_id, coordinator_id, scope_kind, scope_ref, id, revision, payload FROM changed
        `;
        return rows.count === 1;
    }

    async createJob(job: CoordinationJob): Promise<boolean> {
        const sql = this.sql;
        const rows = await sql`
            INSERT INTO coordination_jobs
                (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id, idempotency_key, goal_id,
                 goal_revision, status, expires_at, sla_at, payload)
            VALUES (${job.nodeId}, ${job.packId}, ${job.coordinatorId}, ${job.scopeKind}, ${job.scopeRef}, ${job.id},
                ${job.idempotencyKey}, ${job.goal?.id ?? null}, ${job.goal?.revision ?? null}, ${job.status},
                ${job.expiresAt}, ${job.slaAt}, ${JSON.stringify(job)}::text::jsonb)
            ON CONFLICT DO NOTHING
        `;
        return rows.count === 1;
    }

    async listJobs(scope: CoordinationScope): Promise<CoordinationJob[]> {
        const sql = this.sql;
        const rows = await sql<PayloadRow<CoordinationJob>[]>`
            SELECT payload FROM coordination_jobs WHERE ${this.coordinationScope(scope)} ORDER BY id
        `;
        return rows.map(({ payload }) => payload);
    }

    async updateJobStatus(
        scope: CoordinationScope, id: number, expectedStatus: CoordinationJob['status'], status: CoordinationJob['status'],
    ): Promise<boolean> {
        const sql = this.sql;
        const rows = await sql`
            UPDATE coordination_jobs SET status = ${status},
                payload = jsonb_set(payload, '{status}', to_jsonb(${status}::text))
            WHERE ${this.coordinationScope(scope)} AND id = ${id} AND status = ${expectedStatus}
        `;
        return rows.count === 1;
    }

    async createDelivery(delivery: CoordinationDelivery): Promise<boolean> {
        const sql = this.sql;
        const rows = await sql`
            INSERT INTO coordination_deliveries (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id,
                job_id, recipient_id, channel, status, release_at, provider_message_id, payload)
            VALUES (${delivery.nodeId}, ${delivery.packId}, ${delivery.coordinatorId}, ${delivery.scopeKind},
                ${delivery.scopeRef}, ${delivery.id}, ${delivery.jobId}, ${delivery.recipientId}, ${delivery.channel},
                ${delivery.status}, ${delivery.releaseAt}, ${delivery.providerMessageId}, ${JSON.stringify(delivery)}::text::jsonb)
            ON CONFLICT DO NOTHING
        `;
        return rows.count === 1;
    }

    async listDeliveries(scope: CoordinationScope, jobId: number): Promise<CoordinationDelivery[]> {
        const sql = this.sql;
        const rows = await sql<PayloadRow<CoordinationDelivery>[]>`
            SELECT payload FROM coordination_deliveries
            WHERE ${this.coordinationScope(scope)} AND job_id = ${jobId}
            ORDER BY id
        `;
        return rows.map(({ payload }) => payload);
    }

    async updateDelivery(
        scope: CoordinationScope, id: number, expectedStatus: CoordinationDelivery['status'],
        change: Pick<CoordinationDelivery, 'status' | 'releaseAt' | 'providerMessageId'>,
    ): Promise<boolean> {
        const sql = this.sql;
        const rows = await sql`
            UPDATE coordination_deliveries SET status = ${change.status},
                release_at = ${change.releaseAt}, provider_message_id = ${change.providerMessageId},
                payload = payload || ${JSON.stringify(change)}::text::jsonb
            WHERE ${this.coordinationScope(scope)} AND id = ${id} AND status = ${expectedStatus}
        `;
        return rows.count === 1;
    }

    async getSession(key: ActorSessionKey): Promise<ActorSession | null> {
        const sql = this.sql;
        const [row] = await sql<PayloadRow<ActorSession>[]>`
            SELECT payload FROM actor_sessions
            WHERE ${this.tenant(key)} AND member_id = ${key.memberId} AND session_date = ${key.sessionDate}
        `;
        return row?.payload ?? null;
    }

    async saveSession(session: ActorSession, expectedRevision: number | null): Promise<boolean> {
        if (session.context && (session.nodeId !== session.context.nodeId || session.packId !== session.context.packId)) {
            throw new Error('Session context tenant mismatch');
        }
        if (session.revision !== (expectedRevision ?? 0) + 1) return false;
        const sql = this.sql;
        const payload = JSON.stringify(session);
        const rows = expectedRevision === null ? await sql`
            INSERT INTO actor_sessions (node_id, pack_id, member_id, session_date, revision, payload)
            VALUES (${session.nodeId}, ${session.packId}, ${session.memberId}, ${session.sessionDate},
                ${session.revision}, ${payload}::text::jsonb)
            ON CONFLICT DO NOTHING
        ` : await sql`
            UPDATE actor_sessions SET revision = ${session.revision}, payload = ${payload}::text::jsonb
            WHERE ${this.tenant(session)} AND member_id = ${session.memberId} AND session_date = ${session.sessionDate}
                AND revision = ${expectedRevision}
        `;
        return rows.count === 1;
    }

    async enqueue(intent: OutboundIntent): Promise<void> {
        const sql = this.sql;
        await sql`
            INSERT INTO outbound_intents (node_id, pack_id, effect_key, scope_kind, scope_ref, due_at, expires_at, payload)
            VALUES (${intent.nodeId}, ${intent.packId}, ${intent.effectKey}, ${intent.scopeKind},
                ${intent.scopeRef}, ${intent.releaseAt}, ${intent.expiresAt}, ${JSON.stringify(intent)}::text::jsonb)
            ON CONFLICT DO NOTHING
        `;
    }

    async claimDueIntents(tenant: Tenant, now: string, leaseUntil: string, limit: number, effectKey?: string): Promise<IntentClaim[]> {
        if (!(Date.parse(leaseUntil) > Date.parse(now))) throw new Error('Lease must expire after claim time');
        if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Claim limit must be a nonnegative integer');
        const sql = this.sql;
        const effectFilter = effectKey === undefined ? sql`` : sql`AND effect_key = ${effectKey}`;
        const rows = await sql<{ payload: OutboundIntent; claim_token: string }[]>`
            WITH stale AS (
                SELECT effect_key FROM outbound_intents
                WHERE ${this.tenant(tenant)} AND (
                    (state = 'sending' AND lease_until <= ${now}) OR (state = 'queued' AND expires_at <= ${now})
                ) ${effectFilter}
                ORDER BY effect_key
                FOR UPDATE SKIP LOCKED
            ), recovered AS (
                UPDATE outbound_intents
                SET state = CASE WHEN state = 'sending' THEN 'reconcile' ELSE 'expired' END,
                    lease_until = NULL
                WHERE ${this.tenant(tenant)} AND effect_key IN (SELECT effect_key FROM stale)
            ), available AS (
                SELECT effect_key FROM outbound_intents
                WHERE ${this.tenant(tenant)} AND state = 'queued' AND due_at <= ${now} AND expires_at > ${now} ${effectFilter}
                ORDER BY due_at, effect_key
                LIMIT ${limit}
                FOR UPDATE SKIP LOCKED
            ), claimed AS (
                UPDATE outbound_intents
                SET state = 'sending', claim_token = gen_random_uuid(), lease_until = ${leaseUntil}
                WHERE ${this.tenant(tenant)} AND effect_key IN (SELECT effect_key FROM available)
                RETURNING payload, claim_token, due_at, effect_key
            )
            SELECT payload, claim_token FROM claimed ORDER BY due_at, effect_key
        `;
        return rows.map(({ payload, claim_token }) => ({ intent: payload, token: claim_token, leaseUntil }));
    }

    async completeIntent(claim: IntentClaim, now: string, result: SendResult, retryAt?: string): Promise<boolean> {
        const sql = this.sql;
        const retry = result.status === 'rejected' && result.retryable && retryAt !== undefined;
        const state = retry ? 'queued' : result.status === 'unknown' ? 'reconcile' : result.status;
        const providerMessageId = result.status === 'accepted' ? result.providerMessageId : null;
        const updated = sql`
            UPDATE outbound_intents SET state = ${state},
                due_at = COALESCE(${retry ? retryAt : null}::timestamptz, due_at),
                provider_message_id = ${providerMessageId},
                claim_token = CASE WHEN ${state} = 'reconcile' THEN claim_token ELSE NULL END, lease_until = NULL
            WHERE ${this.tenant(claim.intent)} AND effect_key = ${claim.intent.effectKey}
                AND state = 'sending' AND claim_token = ${claim.token} AND lease_until > ${now}
        `;
        return this.finishOutboundIntent(claim.intent, updated, providerMessageId);
    }

    async listIntentReconciliations(tenant: Tenant, limit: number): Promise<IntentReconciliation[]> {
        if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Reconciliation limit must be a nonnegative integer');
        const sql = this.sql;
        const rows = await sql<{ payload: OutboundIntent; claim_token: string }[]>`
            SELECT payload, claim_token FROM outbound_intents
            LEFT JOIN outbound_acceptance_receipts ON attempt_token = claim_token
            WHERE ${this.tenant(tenant)} AND state = 'reconcile'
            ORDER BY (attempt_token IS NULL), effect_key LIMIT ${limit}
        `;
        return rows.map(({ payload, claim_token }) => ({ intent: payload, token: claim_token }));
    }

    async recordProviderAcceptance(attemptToken: string, providerMessageId: string): Promise<void> {
        const sql = this.sql;
        await sql`
            INSERT INTO outbound_acceptance_receipts (attempt_token, provider_message_id)
            SELECT claim_token, ${providerMessageId} FROM outbound_intents
            WHERE claim_token = ${attemptToken}::uuid AND state IN ('sending', 'reconcile')
            ON CONFLICT DO NOTHING
        `;
    }

    async getProviderAcceptance(attemptToken: string): Promise<string | null> {
        const sql = this.sql;
        const [row] = await sql<{ provider_message_id: string }[]>`
            SELECT provider_message_id FROM outbound_acceptance_receipts WHERE attempt_token = ${attemptToken}::uuid
        `;
        return row?.provider_message_id ?? null;
    }

    /** Call after verifying acceptance or rejection with the provider. */
    async resolveIntentReconciliation(
        { intent, token }: IntentReconciliation, result: Exclude<SendResult, { status: 'unknown' }>, retryAt?: string,
    ): Promise<boolean> {
        const sql = this.sql;
        const retry = result.status === 'rejected' && result.retryable && retryAt !== undefined;
        const state = retry ? 'queued' : result.status;
        const providerMessageId = result.status === 'accepted' ? result.providerMessageId : null;
        const updated = sql`
            UPDATE outbound_intents SET state = ${state}, claim_token = NULL,
                due_at = COALESCE(${retry ? retryAt : null}::timestamptz, due_at),
                provider_message_id = ${providerMessageId}
            WHERE ${this.tenant(intent)} AND effect_key = ${intent.effectKey}
                AND state = 'reconcile' AND claim_token = ${token}
        `;
        return this.finishOutboundIntent(intent, updated, providerMessageId);
    }

    private async finishOutboundIntent(
        intent: OutboundIntent, updated: PendingQuery<Row[]>, providerMessageId: string | null,
    ): Promise<boolean> {
        if (intent.purpose !== 'relay' || intent.scopeRef !== 'relay' || !providerMessageId || intent.coordinatorId === undefined) {
            return (await updated).count === 1;
        }
        const { jobId, deliveryId } = parseJobDeliveryCorrelation(intent);
        const sql = this.sql;
        const [row] = await sql<{ accepted: boolean }[]>`
            WITH accepted AS (${updated} RETURNING effect_key),
            delivery AS (
                UPDATE coordination_deliveries
                SET status = 'SENT', provider_message_id = ${providerMessageId},
                    payload = payload || jsonb_build_object('status', 'SENT'::text, 'providerMessageId', ${providerMessageId}::text)
                WHERE ${this.coordinationScope({ ...intent, coordinatorId: intent.coordinatorId })}
                  AND id = ${deliveryId} AND job_id = ${jobId} AND status = 'HELD'
                  AND EXISTS (SELECT 1 FROM accepted)
            )
            SELECT EXISTS (SELECT 1 FROM accepted) AS accepted
        `;
        return row.accepted;
    }

    private tenant({ nodeId, packId }: Tenant) {
        return this.sql`node_id = ${nodeId} AND pack_id = ${packId}`;
    }

    private scope(scope: Scope) {
        return this.sql`${this.tenant(scope)} AND scope_kind = ${scope.scopeKind} AND scope_ref = ${scope.scopeRef}`;
    }

    private coordinationScope(scope: CoordinationScope) {
        return this.sql`${this.scope(scope)} AND coordinator_id = ${scope.coordinatorId}`;
    }

    private source({ provider, accountId, eventId }: SourceRef) {
        return this.sql`provider = ${provider} AND account_id = ${accountId} AND event_id = ${eventId}`;
    }
}
