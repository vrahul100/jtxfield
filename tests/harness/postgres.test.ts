import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import postgres from 'postgres';
import twilio from 'twilio';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PostgresHarnessStorage } from '../../src/harness/postgres.js';
import { createTwilioSmsAdapter, twilioStatusCallbackUrl } from '../../src/harness/channels.js';
import { loadTenantTickConfigs, runHarnessTickFromSql } from '../../src/harness/runtime.js';
import type { ActorSession, CoordinationDelivery, CoordinationJob } from '../../src/harness/storage.js';
import { createApp } from '../../src/app.js';
import { handleForemanTurn, maybeForwardWorkerRelay } from '../../src/services/foremanAgent/handle.js';
import { twoProjects } from './two-projects.js';
import { FakeDispatcher } from './fakes.js';

const execFileAsync = promisify(execFile);

// Use an empty disposable database. The production migration URL is intentionally ignored.
const url = process.env.HARNESS_TEST_DATABASE_URL;

describe.skipIf(!url)('PostgreSQL harness baseline and persistence', () => {
    const sql = postgres(url!, { max: 6, connection: { TimeZone: 'UTC' } });
    const storage = new PostgresHarnessStorage(sql);
    const { cityHall, westside, now, receipt, report, hoursGoal, reminder } = twoProjects();

    async function migrate() {
        await execFileAsync('npm', ['run', 'db:harness:migrate'], {
            env: { ...process.env, HARNESS_DATABASE_URL: url },
        });
    }

    beforeAll(async () => {
        const tables = await sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`;
        if (tables.length) throw new Error('HARNESS_TEST_DATABASE_URL must point to an empty disposable database');
        await Promise.all([migrate(), migrate()]);
        await sql`INSERT INTO nodes (id, name) VALUES (1, 'Construction fixture'), (2, 'Other tenant')`;
        await sql`INSERT INTO members (id, company_id, phone_number, terms_version) VALUES (20, 1, '+15550000120', '2026-12-v1')`;
        await sql`INSERT INTO members (id, company_id, phone_number, member_kind, status, terms_version)
            VALUES (10, 1, '+15550000110', 'foreman', 'active', '2026-12-v1'), (11, 1, '+15550000111', 'foreman', 'active', '2026-12-v1')`;
        await sql`INSERT INTO projects (id, node_id, name) VALUES (101, 1, 'Westside'), (102, 1, 'City Hall')`;
    });

    afterAll(async () => {
        await sql.end();
    });

    it('serializes concurrent receipts and rolls back partial work before replay', async () => {
        const pending = { receipt, state: 'pending', acknowledgement: null };
        expect(await Promise.all([storage.recordReceipt(receipt), storage.recordReceipt(receipt)])).toEqual([pending, pending]);
        await expect(storage.recordReceipt({ ...receipt, nodeId: 2 })).rejects.toThrow('Receipt tenant mismatch');

        const writeReport = async (_receipt: typeof receipt, txStorage: PostgresHarnessStorage, tx: postgres.TransactionSql) => {
            await tx`INSERT INTO txns (id, company_id, user_id, time) VALUES (11, 1, 20, 3.5)`;
            await txStorage.appendEvidence(report);
            return 'Recorded 3.5 hours';
        };
        await expect(storage.processReceipt(receipt, receipt.source, async (...args) => {
            await writeReport(...args);
            throw new Error('Fail after writing labor and evidence');
        })).rejects.toThrow('Fail after writing labor and evidence');
        expect(await storage.listEvidence(cityHall)).toEqual([]);
        expect(await sql`SELECT id FROM txns WHERE id = 11`).toHaveLength(0);
        expect(await storage.recordReceipt({ ...receipt, text: 'duplicate contents' })).toEqual(pending);

        const processed = { receipt, state: 'processed', acknowledgement: 'Recorded 3.5 hours' };
        expect(await Promise.all([
            storage.processReceipt(receipt, receipt.source, writeReport),
            storage.processReceipt(receipt, receipt.source, writeReport),
        ])).toEqual([processed, processed]);
        await storage.appendEvidence(report);
        expect(await sql`SELECT id, time FROM txns WHERE id = 11`).toEqual([{ id: 11, time: '3.50' }]);
        expect(await storage.listEvidence(cityHall)).toEqual([report]);
        expect(await storage.listEvidence(westside)).toEqual([]);
        expect(await storage.listEvidence({ ...cityHall, packId: 'restoration' })).toEqual([]);
        expect(await storage.completeReceipt(receipt, receipt.source, 'Duplicate')).toBe(false);
    });

    it('replays an opted-in /twhook report into one project, one labor entry and one evidence revision', async () => {
        await sql`INSERT INTO projects (id, node_id, name) VALUES (103, 1, 'Workshop')`;
        const app = createApp(sql);
        const send = () => app.request('/twhook', {
            method: 'POST',
            body: new URLSearchParams({
                From: 'whatsapp:+15550000120', Body: '3.5 hours framing on Workshop',
                NumMedia: '0', AccountSid: 'fixture-account', MessageSid: 'fixture-webhook-report',
            }),
        });
        vi.stubEnv('HARNESS_NODE_IDS', '1');
        try {
            const first = await send();
            expect(first.status).toBe(200);
            const ack = await first.text();
            expect(ack).toContain('3.5');
            expect(await (await send()).text()).toBe(ack);
            const entries = await sql`SELECT time FROM txns WHERE project_id = 103`;
            expect(entries).toEqual([{ time: '3.50' }]);
            const events = await storage.listEvidence({ ...cityHall, scopeRef: '103' });
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({ hours: 3.5, source: { accountId: 'fixture-account' } });
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('preserves goal history and limits conditional job and delivery writes to their scope', async () => {
        expect(await storage.saveGoal(hoursGoal, null)).toBe(true);
        expect(await storage.saveGoal(hoursGoal, null)).toBe(false);
        const revision = { ...hoursGoal, revision: 2, objective: 'Revised plan' };
        const writes = await Promise.all([storage.saveGoal(revision, 1), storage.saveGoal(revision, 1)]);
        expect(writes.sort()).toEqual([false, true]);
        expect(await storage.listGoals(cityHall)).toEqual([revision]);
        expect(await storage.listGoals(westside)).toEqual([]);
        expect(await storage.getGoalRevision(cityHall, hoursGoal.id, 1)).toEqual(hoursGoal);

        const secondCoordinatorGoal = {
            ...hoursGoal, coordinatorId: 11, id: 1, revision: 1, ownerId: 20, objective: 'Second coordinator goal',
        };
        expect(await storage.saveGoal(secondCoordinatorGoal, null)).toBe(true);
        expect(await storage.listGoals(cityHall)).toEqual([revision]);
        expect(await storage.listScopeGoals(cityHall)).toEqual([secondCoordinatorGoal, revision]);
        expect(await storage.listScopeGoals(westside)).toEqual([]);
        expect(await storage.listScopeGoals({ ...cityHall, packId: 'restoration' })).toEqual([]);
        const projected = await sql`
            SELECT g.id, g.objective, g.status, g.revision, g.owner_id
            FROM coordination_goals g
            WHERE g.node_id = ${cityHall.nodeId} AND g.pack_id = 'construction'
              AND g.scope_kind = 'project' AND g.scope_ref = ${cityHall.scopeRef}
            ORDER BY g.deadline_at NULLS LAST, g.id
        `;
        expect(projected).toEqual([
            { id: 1, objective: 'Second coordinator goal', status: 'active', revision: 1, owner_id: 20 },
            { id: 2, objective: 'Revised plan', status: 'active', revision: 2, owner_id: 10 },
        ]);

        const job: CoordinationJob = {
            ...cityHall, id: 1, workflow: hoursGoal.workflow, goal: { id: hoursGoal.id, revision: 1 },
            idempotencyKey: 'test-job', status: 'HELD', expiresAt: reminder.expiresAt, slaAt: null,
        };
        const delivery: CoordinationDelivery = {
            ...cityHall, id: 1, jobId: job.id, recipientId: 20, channel: 'whatsapp',
            status: 'HELD', releaseAt: now, providerMessageId: null,
        };
        expect(await storage.createJob(job)).toBe(true);
        expect(await storage.createJob({ ...job, id: 2 })).toBe(false);
        expect(await storage.updateJobStatus(westside, job.id, 'HELD', 'OPEN')).toBe(false);
        expect(await storage.updateJobStatus(cityHall, job.id, 'HELD', 'OPEN')).toBe(true);
        expect(await storage.listJobs(cityHall)).toEqual([{ ...job, status: 'OPEN' }]);
        expect(await storage.createDelivery(delivery)).toBe(true);
        expect(await storage.createDelivery({ ...delivery, id: 2 })).toBe(false);
        const sent = { status: 'SENT', releaseAt: null, providerMessageId: 'SM-1' } as const;
        expect(await storage.updateDelivery(cityHall, delivery.id, 'HELD', sent)).toBe(true);
        expect(await storage.updateDelivery(cityHall, delivery.id, 'HELD', sent)).toBe(false);
        expect(await storage.listDeliveries(cityHall, job.id)).toEqual([{ ...delivery, ...sent }]);
    });

    it('claims one logical intent concurrently and recovers ambiguous or expired leases for reconciliation', async () => {
        await Promise.all([storage.enqueue(reminder), storage.enqueue(reminder)]);
        const leaseUntil = '2026-11-25T23:05:00.000Z';
        const claims = (await Promise.all([
            storage.claimDueIntents(cityHall, now, leaseUntil, 4),
            storage.claimDueIntents(cityHall, now, leaseUntil, 4),
        ])).flat();
        expect(claims).toHaveLength(1);
        expect(await storage.completeIntent(claims[0], now, { status: 'unknown' })).toBe(true);

        const crashed = { ...reminder, effectKey: 'work-crash' };
        await storage.enqueue(crashed);
        const [interrupted] = await storage.claimDueIntents(cityHall, now, leaseUntil, 1);
        expect(interrupted.intent).toEqual(crashed);
        expect(await storage.completeIntent(interrupted, leaseUntil, { status: 'accepted', providerMessageId: 'late' })).toBe(false);
        expect(await storage.claimDueIntents(cityHall, leaseUntil, reminder.expiresAt, 4)).toEqual([]);
        expect(await sql`SELECT state FROM outbound_intents ORDER BY effect_key`)
            .toEqual([{ state: 'reconcile' }, { state: 'reconcile' }]);
        const reconciliations = await storage.listIntentReconciliations(cityHall, 10);
        expect(reconciliations.map(({ token }) => token)).toEqual([claims[0].token, interrupted.token]);
        expect(await storage.resolveIntentReconciliation(reconciliations[0], {
            status: 'rejected', retryable: true,
        }, leaseUntil)).toBe(true);
        const [newAttempt] = await storage.claimDueIntents(cityHall, leaseUntil, reminder.expiresAt, 1);
        expect(await storage.completeIntent(newAttempt, leaseUntil, { status: 'unknown' })).toBe(true);
        const accepted = { status: 'accepted', providerMessageId: 'confirmed-accepted' } as const;
        expect(await storage.resolveIntentReconciliation(reconciliations[0], accepted)).toBe(false);
        const [current] = await storage.listIntentReconciliations(cityHall, 1);
        expect(await storage.resolveIntentReconciliation(current, accepted)).toBe(true);
        expect(await storage.listIntentReconciliations({ ...cityHall, nodeId: 2 }, 10)).toEqual([]);
    });

    it('retries only a rejected send and invalidates the previous token', async () => {
        const retryable = { ...reminder, effectKey: 'rejected-retry' };
        await storage.enqueue(retryable);
        const retryAt = '2026-11-25T23:03:00.000Z';
        const leaseUntil = '2026-11-25T23:05:00.000Z';
        const [first] = await storage.claimDueIntents(cityHall, now, leaseUntil, 1);
        expect(await storage.completeIntent(first, now, { status: 'rejected', retryable: true }, retryAt)).toBe(true);
        expect(await storage.claimDueIntents(cityHall, now, leaseUntil, 1)).toEqual([]);
        const [retry] = await storage.claimDueIntents(cityHall, retryAt, leaseUntil, 1);
        expect(retry.intent).toEqual(retryable);
        expect(await storage.completeIntent(first, retryAt, { status: 'accepted', providerMessageId: 'stale' })).toBe(false);
        expect(await storage.completeIntent(retry, retryAt, { status: 'accepted', providerMessageId: 'accepted-retry' })).toBe(true);
        expect(await sql`SELECT state, provider_message_id FROM outbound_intents WHERE effect_key = ${retryable.effectKey}`)
            .toEqual([{ state: 'accepted', provider_message_id: 'accepted-retry' }]);
        const expired = { ...reminder, effectKey: 'expired-before-claim', expiresAt: now };
        await storage.enqueue(expired);
        expect(await storage.claimDueIntents(cityHall, now, leaseUntil, 1)).toEqual([]);
        expect(await sql`SELECT state FROM outbound_intents WHERE effect_key = ${expired.effectKey}`)
            .toEqual([{ state: 'expired' }]);
    });

    it('builds tenant tick configs from canonical tables and protects the harness tick endpoint', async () => {
        const configs = await loadTenantTickConfigs(sql);
        const construction = configs.find(config => config.nodeId === 1 && config.packId === 'construction');
        expect(construction).toBeDefined();
        expect(construction!.scopes?.length).toBeGreaterThan(0);

        const result = await runHarnessTickFromSql(sql, {
            tenants: [construction!],
            dispatcher: new FakeDispatcher(),
            clock: () => new Date('2026-11-28T18:00:00.000Z'),
        });
        expect(result.tenants).toHaveLength(1);
        expect(result.tenants[0].nodeId).toBe(1);

        const app = createApp(sql);
        const unauthorized = await app.request('/api/internal/harness/tick');
        expect(unauthorized.status).toBe(401);
    });

    it('preserves a versioned actor session when the migration runner is repeated', async () => {
        const session: ActorSession = {
            nodeId: 1, packId: 'construction', memberId: 20, sessionDate: '2026-11-25', revision: 1,
            context: cityHall, pendingTurn: { kind: 'hours' }, lastUndoableAction: null, recentTurns: [],
            recentTargets: [], nudgeCount: 0, lastNudgeAt: null, snoozeNudgesUntil: null, shiftReconciled: false,
        };
        expect(await storage.saveSession(session, null)).toBe(true);
        expect(await storage.saveSession(session, null)).toBe(false);
        const updated = { ...session, revision: 2, nudgeCount: 1 };
        expect(await storage.saveSession(updated, 1)).toBe(true);
        expect(await storage.saveSession({ ...updated, revision: 3 }, 1)).toBe(false);
        await migrate();
        expect(await storage.getSession(session)).toEqual(updated);
        expect(await storage.getSession({ ...session, packId: 'restoration' })).toBeNull();
        expect(await storage.listEvidence(cityHall)).toEqual([report]);
        expect(await storage.listScopeGoals(cityHall)).toHaveLength(2);
        expect((await sql`SELECT filename FROM harness_schema_versions ORDER BY filename`).map(r => r.filename))
            .toEqual([
                '0001_domain.sql',
                '0002_harness.sql',
                '0003_harness_delivery_and_audit.sql',
                '0004_harness_media_jobs.sql',
                '0005_foreman_crew_assignment.sql',
                '0006_crud_schema_fixes.sql',
                '0007_cost_tracking.sql',
                '0008_project_confirmed_at_timestamptz.sql',
                '0009_buckets_timestamps_timestamptz.sql',
                '0010_gps_site_check.sql',
                '0011_location_manual_override.sql',
                '0012_whatsapp_chat_and_foreman_ops.sql',
                '0013_site_foremen.sql',
                '0014_chat_context_dial.sql',
                '0015_legal_terms_acceptance.sql',
            ]);
    });

    it('correlates evidence with the coordinator registered by phone and scopes the corrected digest', async () => {
        await sql`INSERT INTO nodes (id, name) VALUES (3, 'Harbor')`;
        await sql`INSERT INTO projects (id, node_id, name) VALUES (301, 3, 'Harbor'), (302, 3, 'Depot')`;
        await sql`INSERT INTO members (id, company_id, phone_number, full_name, member_kind, status, terms_version)
            VALUES (31, 3, '+15550000331', 'Sam', 'foreman', 'active', '2026-12-v1'),
                   (32, 3, '+15550000332', 'Morgan', 'foreman', 'active', '2026-12-v1'),
                   (33, 3, '+15550000333', 'Ana', 'worker', 'active', '2026-12-v1')`;
        await sql`UPDATE projects SET foreman_id = CASE id WHEN 301 THEN 31 ELSE 32 END WHERE node_id = 3`;
        const app = createApp(sql);
        const send = (from: string, sid: string, text: string) => app.request('/twhook', {
            method: 'POST',
            body: new URLSearchParams({
                From: `whatsapp:${from}`, Body: text, NumMedia: '0', AccountSid: 'fixture-account', MessageSid: sid,
            }),
        });
        vi.stubEnv('HARNESS_NODE_IDS', '3');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-11-25T14:00:00Z'));
        try {
            expect(await (await send('+15550000331', 'harbor-plan', 'Today: Collect Harbor crew hours')).text()).toContain('Tracking goal');
            expect(await (await send('+15550000332', 'depot-plan', 'Today: Collect Depot crew hours')).text()).toContain('Tracking goal');
            const harbor = { ...cityHall, nodeId: 3, scopeRef: '301', coordinatorId: 31 };
            const harborWork = await send('+15550000333', 'harbor-work', '3.5 hours framing on Harbor');
            expect(await harborWork.text()).toContain('3.5h');
            expect((await storage.listGoals(harbor))[0].status).toBe('completed');
            const [event] = await storage.listEvidence(harbor);
            expect(await (await send('+15550000333', 'harbor-edit', `#${event.record.id} change to 4 hours`)).text()).toContain('4h');
            expect(await storage.listTurnCommitments(harbor, event.source)).toMatchObject([{ effectKeys: [`evidence:bucket:${event.record.id}:1`] }]);
            expect(await storage.listTurnCommitments({ ...harbor, nodeId: 1 }, event.source)).toEqual([]);

            const [config] = await loadTenantTickConfigs(sql);
            expect(config.coordinators?.map(coordinator => coordinator.scopes?.map(scope => scope.scopeRef)))
                .toEqual([['301'], ['302']]);
            const dispatcher = new FakeDispatcher();
            await runHarnessTickFromSql(sql, { dispatcher, clock: () => new Date('2026-11-25T16:15:00Z') });
            const digests = dispatcher.attempts.filter(intent => intent.effectKey.startsWith('digest:'));
            expect(digests.find(intent => intent.recipientId === 31)?.body).toContain('4h logged today');
            const morganDigest = digests.find(intent => intent.recipientId === 32);
            expect(morganDigest?.body).toContain('Depot');
            expect(morganDigest?.body).not.toContain('Scope 301');

            vi.stubEnv('HARNESS_NODE_IDS', '');
            expect(await (await send('+15550000333', 'paused-work', '2 hours framing on Harbor')).text()).toContain('paused');
            expect(await storage.listEvidence(harbor)).toHaveLength(2);
            expect(await loadTenantTickConfigs(sql)).toEqual([]);
        } finally {
            vi.useRealTimers();
            vi.unstubAllEnvs();
        }
    });

    it('targets immediate relays, releases a hold, and replays a quoted answer through the outbox', async () => {
        await sql`INSERT INTO nodes (id, name) VALUES (4, 'Relay fixture')`;
        await sql`INSERT INTO projects (id, node_id, name) VALUES (401, 4, 'Downtown')`;
        const [foreman] = await sql`INSERT INTO members
            (id, company_id, phone_number, full_name, member_kind, status, last_inbound_at, terms_version)
            VALUES (41, 4, '+15550000441', 'Sam', 'foreman', 'active', '2026-11-25T15:00:00Z', '2026-12-v1')
            RETURNING id, company_id, phone_number, full_name, language_preference`;
        await sql`INSERT INTO members
            (id, company_id, phone_number, full_name, member_kind, status, last_inbound_at, terms_version)
            VALUES (42, 4, '+15550000442', 'Carlos', 'worker', 'active', '2026-11-25T15:00:00Z', '2026-12-v1'),
                   (43, 4, '+15550000443', 'Ana', 'worker', 'active', '2026-11-25T15:00:00Z', '2026-12-v1'),
                   (44, 4, '+15550000444', 'Lee', 'worker', 'active', '2026-11-20T19:00:00Z', '2026-12-v1')`;
        await sql`UPDATE projects SET foreman_id = 41 WHERE id = 401`;
        await sql`UPDATE members SET last_confirmed_project_id = 401, project_confirmed_at = '2026-11-25T15:00:00Z' WHERE id = 44`;
        await sql`INSERT INTO txns (company_id, user_id, project_id, time, created_at)
            VALUES (4, 42, 401, 3, '2026-11-25T15:00:00Z'), (4, 43, 401, 4, '2026-11-25T15:00:00Z')`;
        const unrelated = {
            ...reminder, nodeId: 4, goal: null, recipientId: 41, purpose: 'digest' as const,
            effectKey: 'older-queued-digest', releaseAt: '2026-11-25T15:00:00Z',
        };
        await storage.enqueue(unrelated);
        vi.stubEnv('HARNESS_NODE_IDS', '4');
        const dispatcher = new FakeDispatcher();
        const ask = (text: string, at: string, messageSid: string, sender = dispatcher) => handleForemanTurn({
            sql, foreman: foreman as Parameters<typeof handleForemanTurn>[0]['foreman'],
            text, hasMedia: false, messageSid, now: new Date(at), harnessStorage: storage, dispatcher: sender,
        });
        const day = '2026-11-25T16:00:00Z';
        try {
            expect(await ask('ask the Downtown crew if inspection passed', day, 'day-fan-out'))
                .toMatchObject({ reply: expect.stringContaining('Carlos & Ana') });
            expect(dispatcher.attempts.map(intent => intent.recipientId)).toEqual([42, 43]);
            expect(await ask('ask Carlos about the pipe', day, 'second-day-ask'))
                .toMatchObject({ reply: expect.stringContaining('already texted') });
            expect(await ask('ask Lee about the pipe', day, 'closed-whatsapp-window'))
                .toMatchObject({ reply: expect.stringContaining('24 hours') });
            expect(await sql`SELECT state FROM outbound_intents WHERE effect_key = ${unrelated.effectKey}`)
                .toEqual([{ state: 'queued' }]);

            vi.useFakeTimers({ toFake: ['Date'] });
            const app = createApp(sql);
            vi.setSystemTime(new Date('2026-11-25T16:01:00Z'));
            const bare = () => app.request('/twhook', {
                method: 'POST',
                body: new URLSearchParams({
                    From: 'whatsapp:+15550000443', Body: 'Absolutely.', NumMedia: '0',
                    AccountSid: 'fixture-account', MessageSid: 'fixture-bare-answer',
                }),
            });
            const bareAck = await (await bare()).text();
            expect(bareAck).toContain('queued your reply for Sam');
            expect(await (await bare()).text()).toBe(bareAck);

            const night = '2026-11-26T23:00:00Z';
            await sql`UPDATE members SET last_inbound_at = ${night} WHERE id IN (41, 42)`;
            expect(await ask('ask Carlos if the trench was included', night, 'night-ask'))
                .toMatchObject({ reply: expect.stringContaining('Queued the question until 6:30') });
            const heldDispatcher = new FakeDispatcher([{ status: 'accepted', providerMessageId: 'SM-held' }]);
            await runHarnessTickFromSql(sql, { dispatcher: heldDispatcher, clock: () => new Date('2026-11-27T06:30:00Z') });
            expect(heldDispatcher.attempts.map(intent => intent.purpose)).toEqual(['relay']);
            expect(await sql`SELECT status, provider_message_id FROM coordination_deliveries
                WHERE node_id = 4 AND provider_message_id = 'SM-held'`).toEqual([{ status: 'SENT', provider_message_id: 'SM-held' }]);

            vi.setSystemTime(new Date('2026-11-27T06:31:00Z'));
            const quote = () => app.request('/twhook', {
                method: 'POST',
                body: new URLSearchParams({
                    From: 'whatsapp:+15550000442', Body: 'Yes, trench included', NumMedia: '0',
                    AccountSid: 'fixture-account', MessageSid: 'fixture-relay-answer', OriginalRepliedMessageSid: 'SM-held',
                }),
            });
            const acknowledgements = await Promise.all([quote(), quote()]);
            const [first, replay] = await Promise.all(acknowledgements.map(response => response.text()));
            expect(first).toContain('queued your reply for Sam');
            expect(replay).toBe(first);
            expect(await sql`SELECT status FROM coordination_deliveries
                WHERE node_id = 4 AND provider_message_id = 'SM-held'`).toEqual([{ status: 'ANSWERED' }]);

            const replies = new FakeDispatcher();
            await runHarnessTickFromSql(sql, { dispatcher: replies, clock: () => new Date('2026-11-27T06:32:00Z') });
            expect(replies.attempts.filter(intent => intent.purpose === 'relay_reply')).toMatchObject([
                { recipientId: 41, body: expect.stringContaining('Yes, trench included') },
            ]);
            expect(await maybeForwardWorkerRelay({
                sql, worker: { id: 42, company_id: 4, full_name: 'Carlos', language_preference: 'en' },
                text: 'Another reply', now: new Date('2026-11-27T06:33:00Z'), hasMedia: false,
            })).toBeNull();

        } finally {
            vi.useRealTimers();
            vi.unstubAllEnvs();
        }
    });

    it('uses a signed Twilio callback to settle an uncertain attempt without resending', async () => {
        const intent = { ...reminder, nodeId: 4, effectKey: 'callback-proof', purpose: 'digest' as const, goal: null, recipientId: 41 };
        const attemptAt = '2026-11-28T20:00:00Z';
        await storage.enqueue({ ...intent, releaseAt: attemptAt, expiresAt: '2026-11-29T01:00:00Z' });
        const [claim] = await storage.claimDueIntents(intent, attemptAt, '2026-11-28T20:01:00Z', 1, intent.effectKey);
        vi.stubEnv('PUBLIC_URL', 'https://harness.example');
        vi.stubEnv('TWILIO_ACCOUNT_SID', 'test-account');
        vi.stubEnv('TWILIO_AUTH_TOKEN', 'test-token');
        vi.stubEnv('HARNESS_NODE_IDS', '4');
        try {
            const params = { AccountSid: 'test-account', MessageSid: 'SM' + 'f'.repeat(32), MessageStatus: 'sent' };
            const app = createApp(sql);
            let callbackUrl: string | null = null;
            const adapter = createTwilioSmsAdapter({
                fromSms: '+15550000400',
                fetchFn: async (_url, request) => {
                    callbackUrl = (request?.body as URLSearchParams).get('StatusCallback');
                    throw new Error('Connection omitted the response');
                },
            });
            const result = await adapter.sendFreeform('+15550000441', intent.body, claim.token);
            expect(result).toEqual({ status: 'unknown' });
            expect(await storage.completeIntent(claim, attemptAt, result)).toBe(true);
            const expectedUrl = twilioStatusCallbackUrl(claim.token)!;
            expect(callbackUrl).toBe(expectedUrl);
            const post = (signature: string) => app.request(expectedUrl, {
                method: 'POST',
                body: new URLSearchParams(params),
                headers: { 'X-Twilio-Signature': signature },
            });
            expect((await post('invalid')).status).toBe(403);
            const signature = twilio.getExpectedTwilioSignature('test-token', expectedUrl, params);
            expect((await post(signature)).status).toBe(204);
            expect((await post(signature)).status).toBe(204);
            const dispatcher = new FakeDispatcher();
            const tick = await runHarnessTickFromSql(sql, {
                dispatcher, clock: () => new Date('2026-11-28T20:05:00Z'),
            });
            expect(tick.tenants[0].reconciledCount).toBe(1);
            expect(dispatcher.attempts.some(item => item.effectKey === intent.effectKey)).toBe(false);
            expect(await sql`SELECT state, provider_message_id FROM outbound_intents WHERE effect_key = ${intent.effectKey}`)
                .toEqual([{ state: 'accepted', provider_message_id: params.MessageSid }]);
        } finally {
            vi.unstubAllEnvs();
        }
    });
});
