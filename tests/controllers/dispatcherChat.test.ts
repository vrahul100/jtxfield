import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';

function createMockDispatcherSql() {
    const receipts = new Map<string, {
        nodeId: number;
        packId: string;
        provider: string;
        accountId: string;
        eventId: string;
        payload: any;
        state: 'pending' | 'processed';
        acknowledgement: string | null;
    }>();
    const commitments: Array<{ provider: string; accountId: string; eventId: string; payload: any }> = [];
    const outboundIntents: Array<{ effect_key: string; due_at: string; payload: any }> = [];

    const foreman = {
        id: 10,
        company_id: 1,
        status: 'active',
        phone_number: '+15550000100',
        full_name: 'Sam Foreman',
        domain: 'construction',
        language_preference: 'en',
        last_confirmed_project_id: 101,
        project_confirmed_at: null,
        member_kind: 'foreman',
        assigned_project_id: 101,
    };
    const mike = {
        id: 22,
        company_id: 1,
        status: 'active',
        phone_number: '+15550000122',
        full_name: 'Mike Lead',
        domain: 'construction',
        language_preference: 'en',
        last_confirmed_project_id: 101,
        project_confirmed_at: null,
        member_kind: 'worker',
        assigned_project_id: 101,
    };

    const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        const run = async () => {
            if (q.includes('FROM sessions WHERE id =')) {
                if (values[0] === 'valid-om-session') {
                    return [{ id: 'valid-om-session', userId: 7, expiresAt: Date.now() + 60_000 }];
                }
                return [];
            }

            if (q.includes('FROM users WHERE id =')) {
                return [{
                    id: 7,
                    email: 'manager1@downtown.com',
                    password_hash: 'hash',
                    role: 'OM',
                    node_id: 1,
                    full_name: 'Manager One',
                    is_active: true,
                    created_at: new Date(),
                    updated_at: new Date(),
                }];
            }

            if (q.includes("member_kind = 'foreman'")) {
                return [foreman];
            }

            if (q.includes('FROM members') && q.includes("status = 'active'")) {
                return [foreman, mike];
            }

            if (q.includes('SELECT timezone FROM nodes')) {
                return [{ timezone: 'America/Los_Angeles' }];
            }

            if (q.includes('FROM buckets')) {
                return [];
            }

            if (q.includes('FROM projects')) {
                return [{ id: 101, name: 'Westside' }];
            }

            if (q.includes('FROM actor_sessions')) {
                return [];
            }

            if (q.includes('INSERT INTO inbound_receipts')) {
                const [nodeId, packId, provider, accountId, eventId, payloadJson] = values as [
                    number, string, string, string, string, string,
                ];
                const key = `${provider}:${accountId}:${eventId}`;
                const existing = receipts.get(key);
                if (!existing) {
                    const row = {
                        nodeId,
                        packId,
                        provider,
                        accountId,
                        eventId,
                        payload: JSON.parse(payloadJson),
                        state: 'pending' as const,
                        acknowledgement: null,
                    };
                    receipts.set(key, row);
                    return [row];
                }
                return [existing];
            }

            if (q.includes('UPDATE inbound_receipts SET state =')) {
                const acknowledgement = values[0] as string;
                const tenantMeta = (values[1] as any)?.__sqlValues as [number, string] | undefined;
                const sourceMeta = (values[2] as any)?.__sqlValues as [string, string, string] | undefined;
                const [nodeId, packId] = tenantMeta ?? [];
                const [provider, accountId, eventId] = sourceMeta ?? [];
                const row = receipts.get(`${provider}:${accountId}:${eventId}`);
                if (row && row.nodeId === nodeId && row.packId === packId && row.state === 'pending') {
                    row.state = 'processed';
                    row.acknowledgement = acknowledgement;
                    const res: any = [];
                    res.count = 1;
                    return res;
                }
                const res: any = [];
                res.count = 0;
                return res;
            }

            if (q.includes('INSERT INTO turn_commitments')) {
                const [, , provider, accountId, eventId, , payloadJson] = values as [
                    number, string, string, string, string, string, string,
                ];
                commitments.push({ provider, accountId, eventId, payload: JSON.parse(payloadJson) });
                return [];
            }

            if (q.includes('FROM inbound_receipts') && q.includes('ORDER BY')) {
                const rows = [...receipts.values()]
                    .sort((a, b) => Date.parse(b.payload.receivedAt) - Date.parse(a.payload.receivedAt));
                return rows.map(r => ({
                    provider: r.provider,
                    event_id: r.eventId,
                    payload: r.payload,
                    acknowledgement: r.acknowledgement,
                }));
            }

            if (q.includes('FROM outbound_intents')) {
                return outboundIntents;
            }

            return [];
        };

        const p = run() as Promise<any> & { __sqlValues?: unknown[] };
        p.__sqlValues = values;
        return p;
    }) as any;

    return { sql, receipts, commitments, outboundIntents };
}

describe('Dispatcher Web Chat API (/api/dispatcher/*)', () => {
    it('returns 401 when unauthenticated', async () => {
        const { sql } = createMockDispatcherSql();
        const app = createApp(sql);

        const getRes = await app.request('http://localhost/api/dispatcher/messages');
        expect(getRes.status).toBe(401);

        const postRes = await app.request('http://localhost/api/dispatcher/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'status' }),
        });
        expect(postRes.status).toBe(401);
    });

    it('processes System 0 refusal via web_chat without calling Twilio and persists web_chat receipt + commitment', async () => {
        const { sql, receipts, commitments } = createMockDispatcherSql();
        const app = createApp(sql);
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        try {
            const res = await app.request('http://localhost/api/dispatcher/chat', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Cookie: 'sessionId=valid-om-session',
                },
                body: JSON.stringify({
                    text: "change Mike's hours to 3",
                    clientMessageId: 'web-msg-1',
                }),
            });

            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.ok).toBe(true);
            expect(data.id).toBe('web-msg-1');
            expect(data.decidedBy).toBe('system_0');
            expect(data.reply).toContain('Mike');

            const stored = receipts.get('web_chat:node-1:web-msg-1');
            expect(stored).toBeDefined();
            expect(stored?.state).toBe('processed');
            expect(stored?.acknowledgement).toBe(data.reply);

            expect(commitments).toHaveLength(1);
            expect(commitments[0].provider).toBe('web_chat');
            expect(commitments[0].payload.decidedBy).toBe('system_0');

            // Zero Twilio HTTP calls made
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('replays cached acknowledgement on duplicate clientMessageId', async () => {
        const { sql, commitments } = createMockDispatcherSql();
        const app = createApp(sql);

        const first = await app.request('http://localhost/api/dispatcher/chat', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Cookie: 'sessionId=valid-om-session',
            },
            body: JSON.stringify({
                text: "change Mike's hours to 3",
                clientMessageId: 'web-replay-1',
            }),
        });
        const firstJson = await first.json();
        expect(first.status).toBe(200);
        expect(firstJson.replayed).toBeUndefined();

        const second = await app.request('http://localhost/api/dispatcher/chat', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Cookie: 'sessionId=valid-om-session',
            },
            body: JSON.stringify({
                text: "change Mike's hours to 3",
                clientMessageId: 'web-replay-1',
            }),
        });
        const secondJson = await second.json();
        expect(second.status).toBe(200);
        expect(secondJson.replayed).toBe(true);
        expect(secondJson.reply).toBe(firstJson.reply);
        expect(commitments).toHaveLength(1);
    });

    it('returns chronological web_chat, whatsapp, and system messages from GET /api/dispatcher/messages', async () => {
        const { sql, receipts, outboundIntents } = createMockDispatcherSql();
        receipts.set('twilio:AC-1:SM-wa-1', {
            nodeId: 1,
            packId: 'construction',
            provider: 'twilio',
            accountId: 'AC-1',
            eventId: 'SM-wa-1',
            payload: {
                nodeId: 1,
                packId: 'construction',
                version: 1,
                source: { provider: 'twilio', accountId: 'AC-1', eventId: 'SM-wa-1' },
                actorId: 10,
                receivedAt: '2026-12-10T16:00:00.000Z',
                text: 'status',
                mediaRefs: [],
            },
            state: 'processed',
            acknowledgement: 'Westside: 3.5h logged today.',
        });
        outboundIntents.push({
            effect_key: 'blocker:101:1',
            due_at: '2026-12-10T17:00:00.000Z',
            payload: {
                purpose: 'blocker',
                body: 'Blocker on Westside: waiting on brackets',
                releaseAt: '2026-12-10T17:00:00.000Z',
            },
        });

        const app = createApp(sql);
        await app.request('http://localhost/api/dispatcher/chat', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Cookie: 'sessionId=valid-om-session',
            },
            body: JSON.stringify({
                text: "change Mike's hours to 3",
                clientMessageId: 'web-hist-1',
            }),
        });

        const res = await app.request('http://localhost/api/dispatcher/messages', {
            headers: { Cookie: 'sessionId=valid-om-session' },
        });
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.foreman.id).toBe(10);
        expect(data.messages.map((m: any) => `${m.surface}:${m.role}`)).toEqual([
            'whatsapp:user',
            'whatsapp:assistant',
            'system:assistant',
            'web_chat:user',
            'web_chat:assistant',
        ]);
    });
});
