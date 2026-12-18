import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { createApp } from '../src/app.js';
import { CURRENT_TERMS_VERSION } from '../src/services/legal.js';
import { executePlan } from '../src/services/foremanAgent/tellExecutor.js';
import { linkBucketToSiteGoals } from '../src/services/goalLinker.js';
import { runForemanQA } from '../src/services/foremanAgent/qa.js';
import { planTools, planInstructions } from '../src/services/foremanAgent/tellPlan.js';
import { PostgresHarnessStorage } from '../src/harness/postgres.js';
import { createSession } from '../src/middleware/auth.js';
import type { OutboundIntent } from '../src/harness/types.js';
import type { ForemanActor } from '../src/services/foremanAgent/handle.js';

const { send, transcribe } = vi.hoisted(() => ({
    send: vi.fn(async (intent: OutboundIntent) => ({ status: 'accepted', providerMessageId: intent.effectKey })),
    transcribe: vi.fn(),
}));
vi.mock('../src/harness/channels.js', async original => ({
    ...await original<typeof import('../src/harness/channels.js')>(),
    createHarnessDispatcher: () => ({ send }),
}));
vi.mock('../src/services/transcribe.js', () => ({ transcribeAudio: transcribe }));
vi.mock('../src/harness/jevOpenRouter.js', async original => ({
    ...await original<typeof import('../src/harness/jevOpenRouter.js')>(),
    getOpenRouterJevClientFromEnv: () => null, matchProjectWithJev: async () => null,
}));

const note = 'Tell Carlos to finish the electrical rough-in at Hillsdale today, tell Ana to fix the back gate at Westside, and let the team know inspection is at 2';
const socket = process.env.TELL_TEST_SOCKET;
// Disposable migrated local cluster only. No external messages or model calls.
describe.skipIf(!socket)('Tell and Track PostgreSQL', () => {
    const sql = postgres({ path: socket, database: 'postgres', onnotice: () => { } });
    const app = createApp(sql);
    let foreman: ForemanActor;
    let node: number;
    let sid: string;
    let session: string;
    const now = new Date('2026-12-17T12:00:00Z');
    const input = () => ({
        sql, foreman, text: note, now, hasMedia: false, messageSid: sid,
        harnessStorage: new PostgresHarnessStorage(sql)
    });
    const execute = (text = note) => executePlan({ ...input(), text }, planInstructions(text)!);
    const web = (text: string) => app.request('/api/dispatcher/chat', {
        method: 'POST',
        headers: { cookie: 'sessionId=' + session, 'content-type': 'application/json' },
        body: JSON.stringify({ clientMessageId: sid, text, memberId: foreman.id })
    });
    const hook = (text: string, audio = false) => app.request('/twhook', {
        method: 'POST',
        body: new URLSearchParams({
            From: 'whatsapp:' + foreman.phone_number, Body: text, MessageSid: sid,
            NumMedia: audio ? '1' : '0', ...(audio ? { MediaUrl0: 'https://api.twilio.com/test.ogg', MediaContentType0: 'audio/ogg' } : {})
        })
    });
    beforeAll(() => {
        vi.stubEnv('HARNESS_NODE_IDS', '*');
        vi.stubEnv('GROQ_API_KEY', '');
        vi.stubEnv('OPENROUTER_API_KEY', '');
        vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request'); }));
    });
    afterAll(async () => { await sql.end(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
    beforeEach(async () => {
        send.mockClear();
        transcribe.mockReset().mockResolvedValue(note);
        sid = crypto.randomUUID();
        const [n] = await sql`INSERT INTO nodes(name,timezone) VALUES ('Tell test','UTC') RETURNING id`;
        node = n.id;
        await sql`INSERT INTO projects(node_id,name) VALUES (${node},'Westside'),(${node},'Hillsdale')`;
        for (const [i, name] of ['Jose', 'Carlos', 'Ana', 'Luis'].entries()) {
            const [m] = await sql`INSERT INTO members(company_id,phone_number,full_name,member_kind,status,last_inbound_at,terms_version)
              VALUES (${node},${'+1555' + String(node * 10 + i).padStart(7, '0')},${name},${i ? 'worker' : 'foreman'},'active',${now},${CURRENT_TERMS_VERSION})
              RETURNING *`;
            if (!i) foreman = m as ForemanActor;
        }
        const [user] = await sql`INSERT INTO users(email,password_hash,role,node_id,terms_version)
            VALUES (${sid + '@example.org'},'test','OM',${node},${CURRENT_TERMS_VERSION}) RETURNING id`;
        session = await createSession(sql, user.id);
    });

    it('isolates audiences, serializes simultaneous retries and replays the receipt', async () => {
        const replies = await Promise.all([execute(), execute()]);
        expect(replies[0]).toEqual(replies[1]);
        expect(await execute()).toEqual(replies[0]);
        expect(await sql`SELECT id FROM site_goals WHERE node_id=${node}`).toHaveLength(2);
        expect(send).toHaveBeenCalledTimes(3);
        const bodies = send.mock.calls.map(([m]) => m.body);
        expect(bodies.every(b => b.includes('inspection is at 2'))).toBe(true);
        expect(bodies.filter(b => b.includes('rough-in'))).toHaveLength(1);
        expect(bodies.filter(b => b.includes('gate'))).toHaveLength(1);
        expect(bodies.find(b => b.includes('Carlos'))).not.toContain('gate');
        expect(bodies.find(b => b.includes('Ana'))).not.toContain('rough-in');
    });
    it.each(['web', 'audio', 'typed', 'caption'])('runs %s through the controller', async surface => {
        // Select a zone where it is currently daytime, independent of CI time.
        const offset = new Date().getUTCHours() - 12;
        const zone = 'Etc/GMT' + (offset >= 0 ? '+' : '') + offset;
        await sql`UPDATE nodes SET timezone=${zone} WHERE id=${node}`;
        await sql`UPDATE members SET last_inbound_at=now() WHERE company_id=${node}`;
        const post = () => surface === 'web' ? web(note) : hook(surface === 'audio' ? '' : note, ['audio', 'caption'].includes(surface));
        const first = await post();
        const result = await first.text();
        expect(result).toContain('Saved');
        expect(result).toContain('3 sent');
        expect((await (await post()).text())).toContain('3 sent');
        expect(send).toHaveBeenCalledTimes(3);
        expect(transcribe).toHaveBeenCalledTimes(surface === 'audio' ? 1 : 0);
        const goals = await sql`SELECT g.title,p.name,g.source FROM site_goals g JOIN projects p ON p.id=g.project_id
            WHERE g.node_id=${node} ORDER BY g.id`;
        expect(goals).toEqual(['Hillsdale', 'Westside'].map((name, i) => ({ name, title: i ? 'Fix the back gate' : 'Finish the electrical rough-in', source: surface === 'web' ? 'web_chat' : 'whatsapp' })));
    });
    it('keeps foreign payroll out of an isolated self-report and recovers after a lost acknowledgement', async () => {
        const text = 'Tell Ana to check #12, change Carlos hours to 3, and I did 2 hours site walk at Hillsdale';
        const reply = await execute(text);
        expect(reply).toContain('Refused');
        const children = await sql`SELECT payload->>'text' AS text FROM inbound_receipts WHERE node_id=${node} AND provider='harness'`;
        expect(children).toEqual([{ text: 'I did 2 hours site walk at Hillsdale' }]);
        await sql`UPDATE inbound_receipts SET state='pending',acknowledgement=NULL WHERE node_id=${node} AND event_id=${sid}`;
        expect(await executePlan(input(), null)).toBe(reply);
        expect(send).toHaveBeenCalledTimes(1);
        const tickets = await sql`SELECT member_id,hours FROM buckets WHERE node_id=${node}`;
        expect(tickets).toHaveLength(1);
        expect(tickets[0].member_id).toBe(foreman.id);
        expect(Number(tickets[0].hours)).toBe(2);
    });

    it('rehearses the Spanglish demo and links later evidence to the correct ask', async () => {
        const reply = await execute('Tell Carlos to finish the electrical rough-in at Westside today, dile a Ana que arregle la puerta en Hillsdale y let the team know inspection is at 2');
        expect(reply).toContain('Team · 3 sent');
        const [goal] = await sql`SELECT * FROM site_goals WHERE node_id=${node} AND title LIKE '%rough-in%'`;
        const carlos = send.mock.calls.find(([m]) => m.body.includes('Carlos'))![0];
        expect(carlos.body).toContain('Westside today\ninspection is at 2');
        expect(carlos.body).not.toContain('puerta');
        const [bucket] = await sql`INSERT INTO buckets(node_id,member_id,source,from_phone,project_id,raw_text)
            VALUES (${node},${carlos.recipientId},'whatsapp','test',${goal.project_id},'4 horas electrical rough-in en Westside') RETURNING id`;
        const result = await linkBucketToSiteGoals(sql, { nodeId: node, bucketId: bucket.id }, { now });
        expect(result.primaryMatch?.goalId).toBe(goal.id);
    });

    it('refuses ambiguous goals and distinguishes existing, new and completed goals', async () => {
        await execute('At Hillsdale, finish the rough-in and fix the gate');
        sid = crypto.randomUUID();
        expect(await execute('At Hillsdale, finish the rough-in')).toContain('Already tracking');
        sid = crypto.randomUUID();
        expect(await execute('Goal done rough-in')).toContain('completed');
        sid = crypto.randomUUID();
        await execute('At Westside, fix the gate');
        sid = crypto.randomUUID();
        expect(await execute('Goal done gate')).toContain('Which goal');
        expect(send).not.toHaveBeenCalled();
    });

    it('does not substitute a sole site or guess an ambiguous name', async () => {
        await sql`UPDATE projects SET is_active=false WHERE name='Hillsdale' AND node_id=${node}`;
        await sql`UPDATE members SET full_name='Ana Smith' WHERE full_name='Luis' AND company_id=${node}`;
        const result = await execute('Tell Carlos to finish framing at Nowhere, tell Ana to fix the gate at Westside, ask the Lost crew for an update');
        expect(result).toContain('Not saved');
        expect(result).toContain('Ana · Not sent');
        expect(result).toContain('Lost · Not sent');
        expect(await sql`SELECT title FROM site_goals WHERE node_id=${node}`).toEqual([{ title: 'Fix the gate' }]);
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('preserves blocked relays and sends to distinct ticket groups only', async () => {
        await execute('Ask Carlos if ready and tell Ana to call');
        sid = crypto.randomUUID();
        const result = await execute('Tell Carlos to finish framing at Hillsdale, tell Carlos to check #14 and tell Carlos to check #15');
        expect(result).toContain('skipped');
        expect(result).toContain('Saved');
        expect(send).toHaveBeenCalledTimes(4);
        expect(send.mock.calls[2][0].body).not.toContain('#15');
    });

    it('leaves held sends on the scheduler and caps synchronous fan-out', async () => {
        await sql`INSERT INTO members(company_id,phone_number,full_name,member_kind,status,last_inbound_at)
            SELECT ${node},'test-'||${String(node)}||'-'||n,'W'||n,'worker','active',${now} FROM generate_series(1,7) n`;
        const plan = planInstructions(note)!;
        expect(await executePlan({ ...input(), now: new Date('2026-12-17T03:00Z') }, plan)).toContain('10 held');
        expect(send).not.toHaveBeenCalled();
        sid = crypto.randomUUID();
        expect(await execute()).toContain('10 skipped');
        sid = crypto.randomUUID();
        const result = await executePlan({ ...input(), now: new Date('2026-12-17T16:00Z') }, plan);
        expect(result).toContain('6 queued');
        expect(send).toHaveBeenCalledTimes(4);
        expect(result.length).toBeLessThan(1600);
    });

    it('keeps failed, unknown and successful sends separate through recovery', async () => {
        const dispatcher = {
            send: vi.fn().mockRejectedValueOnce(new Error('timeout'))
                .mockResolvedValueOnce({ status: 'rejected', retryable: false })
                .mockResolvedValue({ status: 'accepted', providerMessageId: sid })
        };
        const data = { ...input(), dispatcher };
        const reply = await executePlan(data, planInstructions(note));
        expect(reply).toContain('delivery unconfirmed');
        expect(reply).toContain('1 failed');
        expect(reply).toContain('1 sent');
        await sql`UPDATE inbound_receipts SET state='pending',acknowledgement=NULL WHERE node_id=${node}`;
        await sql`UPDATE members SET full_name='Other' WHERE company_id=${node} AND full_name='Carlos'`;
        expect(await executePlan(data, null)).toEqual(reply);
        expect(dispatcher.send).toHaveBeenCalledTimes(3);
    });

    it('recovers a crash after staging without expanding the audience or repeating writes', async () => {
        const crash = vi.spyOn(PostgresHarnessStorage.prototype, 'processReceipt')
            .mockRejectedValueOnce(new Error('interrupted'));
        try {
            await expect(execute()).rejects.toThrow('interrupted');
        } finally { crash.mockRestore(); }
        await sql`INSERT INTO members(company_id,phone_number,full_name,status) VALUES (${node},${'test-new' + node},'New','active')`;
        const reply = await executePlan(input(), null);
        expect(reply).toContain('3 sent');
        expect(send).toHaveBeenCalledTimes(3);
        expect(await sql`SELECT id FROM site_goals WHERE node_id=${node}`).toHaveLength(2);
        expect(await sql`SELECT id FROM coordination_jobs WHERE node_id=${node}`).toHaveLength(3);
    });

    it('runs one grounded tool batch after a read and isolates a malformed call', async () => {
        const text = 'Tell Carlos to finish framing at Hillsdale, let the team know inspection is at 2, and I did 2 hours at Westside';
        const relay = { name: 'relay_to_worker', arguments: { worker_name: 'Carlos', question: 'finish framing at Hillsdale' } };
        const calls = [
            { name: 'handoff_to_work_log', arguments: { reason: '99 hours invented' } },
            { name: 'create_goal', arguments: { objective: 'finish framing at Hillsdale', timeframe: 'today' } },
            relay, { name: 'update_goal_status', arguments: {} }, relay,
            { name: 'relay_to_project_crew', arguments: { project_name: 'all', question: 'inspection is at 2' } },
        ].map((tc, i) => ({ ...tc, id: String(i) }));
        const complete = vi.fn().mockResolvedValueOnce({ toolCalls: [{ name: 'list_crew', id: 'read', arguments: {} }] })
            .mockResolvedValueOnce({ toolCalls: calls });
        const data = { ...input(), text };
        const result = await runForemanQA({
            ...data, options: { complete }, actions: {
                askWorker: vi.fn(), collectProjectStatus: vi.fn(), createGoal: vi.fn(),
                executeBatch: items => executePlan(data, planTools(text, items)),
            }
        });
        expect(complete).toHaveBeenCalledTimes(2);
        expect(result.handled && result.reply).toContain('Instruction not run');
        expect(send).toHaveBeenCalledTimes(3);
        expect(await sql`SELECT hours::int FROM buckets WHERE node_id=${node}`).toEqual([{ hours: 2 }]);
    });

    it('handles mixed dispatch and payroll through the webhook without forwarding hours', async () => {
        const text = 'Tell Ana to check #12, change Carlos hours to 3, and I did 2 hours site walk at Hillsdale';
        const reply = await (await hook(text)).text();
        expect(reply).toContain('Refused');
        const jobs = await sql`SELECT payload->'relay'->>'question' AS question FROM coordination_jobs WHERE node_id=${node}`;
        expect(jobs).toEqual([{ question: 'check #12' }]);
        expect(await sql`SELECT hours::int FROM buckets WHERE node_id=${node}`).toEqual([{ hours: 2 }]);
    });

    it('serializes web retries and keeps one visible conversation pair', async () => {
        const replies = await Promise.all([web(note), web(note)]);
        const results = await Promise.all(replies.map(r => r.json()));
        expect(results[0].reply).toContain('Saved');
        expect(results[0].reply).toBe(results[1].reply);
        expect(await sql`SELECT id FROM coordination_jobs WHERE node_id=${node}`).toHaveLength(3);
        expect(await sql`SELECT id FROM site_goals WHERE node_id=${node}`).toHaveLength(2);
        expect((await web('Tell Ana to call')).status).toBe(409);
        const response = await app.request('/api/dispatcher/messages', { headers: { cookie: 'sessionId=' + session } });
        expect((await response.json()).messages).toHaveLength(2);
    });

    it('keeps a failed middle goal from rolling back independent work', async () => {
        const goals = await import('../src/services/siteGoals.js');
        const create = goals.createSiteGoals;
        const spy = vi.spyOn(goals, 'createSiteGoals').mockImplementationOnce(create)
            .mockImplementationOnce(async tx => {
                await tx`SELECT 1 / 0`;
                throw new Error('unreachable');
            });
        try {
            const reply = await execute();
            expect(reply).toContain('Goal not saved');
            expect(reply).toContain('3 sent');
            expect(await sql`SELECT title FROM site_goals WHERE node_id=${node}`).toEqual([{ title: 'Finish the electrical rough-in' }]);
        } finally { spy.mockRestore(); }
    });

    it('keeps site audiences narrow and refuses overlong instructions', async () => {
        await sql`UPDATE members SET last_confirmed_project_id=(SELECT id FROM projects WHERE node_id=${node} AND name='Westside'),
            project_confirmed_at=${now} WHERE company_id=${node} AND full_name='Luis'`;
        const reply = await execute('Ask the Westside crew for an update, tell Ana to ' + 'x'.repeat(501));
        expect(reply).toContain('Please shorten');
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0].body).toContain('Luis');
    });

    it('uses the first local day across midnight and resolves aliases', async () => {
        await sql`UPDATE nodes SET timezone='America/Los_Angeles' WHERE id=${node}`;
        await sql`UPDATE projects SET aliases='RV, Main' WHERE node_id=${node} AND name='Westside'`;
        const text = 'Tell Carlos to fix the gate at RV today and dile a Ana que termine la puerta en Hillsdale esta semana';
        const receivedAt = new Date('2026-12-18T07:59Z');
        await executePlan({ ...input(), receivedAt, text }, planInstructions(text));
        expect(await sql`SELECT due_date::text, horizon FROM site_goals WHERE node_id=${node} ORDER BY id`)
            .toEqual([{ due_date: '2026-12-17', horizon: 'today' }, { due_date: '2026-12-20', horizon: 'week' }]);
    });
    it('rolls back an interrupted staging transaction before a safe retry', async () => {
        // Fail the parent payload write after the goal and outbox inserts.
        // This trigger is restricted to this fixture's node, in a disposable cluster.
        const trigger = sql('fail_batch_' + node);
        await sql`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS
            'BEGIN RAISE EXCEPTION ''interrupted before commit''; END'`;
        try {
            await sql`CREATE TRIGGER ${trigger} BEFORE UPDATE OF payload ON inbound_receipts
                FOR EACH ROW WHEN (NEW.node_id = ${sql.unsafe(String(Number(node)))} AND NEW.payload ? 'tellTrack')
                EXECUTE FUNCTION ${trigger}()`;
            await expect(execute()).rejects.toThrow('interrupted before commit');
            expect(await sql`SELECT id FROM site_goals WHERE node_id=${node}`).toHaveLength(0);
            expect(await sql`SELECT id FROM coordination_jobs WHERE node_id=${node}`).toHaveLength(0);
            expect(send).not.toHaveBeenCalled();
        } finally {
            await sql`DROP TRIGGER IF EXISTS ${trigger} ON inbound_receipts`;
            await sql`DROP FUNCTION ${trigger}()`;
        }
        expect(await execute()).toContain('3 sent');
        expect(send).toHaveBeenCalledTimes(3);
    });

    it('never logs multiple self reports or sends private content across tenants', async () => {
        const [other] = await sql`INSERT INTO nodes(name) VALUES ('Other company') RETURNING id`;
        await sql`INSERT INTO members(company_id,full_name,phone_number,status)
            VALUES (${other.id},'Maya',${'foreign-'+other.id},'active')`;
        const result = await execute('Tell Maya to repair the door at Westside, tell Carlos to call, I did 2 hours at Westside and I worked 4 hours at Hillsdale');
        expect(result).toContain('Not sent');
        expect(result).toContain('clarify');
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0].body).not.toMatch(/Maya|repair|hours/);
        expect(await sql`SELECT id FROM buckets WHERE node_id=${node}`).toHaveLength(0);
    });
});
