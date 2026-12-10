import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCrewOverview } from '../../src/controllers/crewOverview.js';
import { inviteMember } from '../../src/controllers/members.js';
import { sendTwilioMessage } from '../../src/services/twilio.js';
import type { User } from '../../src/services/auth.js';

vi.mock('../../src/services/twilio.js', () => ({ sendTwilioMessage: vi.fn() }));
const send = vi.mocked(sendTwilioMessage);
const workspace = { id: 7, name: 'Westside Trades', timezone: 'America/Los_Angeles' };

function setup(query: (statement: string, values: unknown[]) => unknown[], user: Pick<User, 'role' | 'nodeId'>) {
    const sql = vi.fn((parts: TemplateStringsArray, ...values: unknown[]) => query(parts.join('?'), values));
    const app = new Hono<{ Variables: { user: Pick<User, 'role' | 'nodeId' | 'id'> } }>();
    app.use('*', async (c, next) => {
        c.set('user', { ...user, id: 52 });
        await next();
    });
    app.get('/crew', c => getCrewOverview(c, sql as unknown as Sql));
    app.post('/invite', c => inviteMember(c, sql as unknown as Sql));
    return { app, sql };
}

function invite(app: ReturnType<typeof setup>['app'], values = { nodeId: 99, phoneNumber: '+1 202 555 0107', language: 'es' }) {
    return app.request('/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values),
    });
}

afterEach(() => {
    vi.unstubAllEnvs();
    send.mockReset();
});

describe('crew desk', () => {
    it('uses the office manager workspace for counts and captured logs', async () => {
        vi.stubEnv('TWILIO_FROM_WHATSAPP', 'whatsapp:+12025550101');
        const { app } = setup((sql, values) => {
            expect(values).toContain(workspace.id);
            expect(values).not.toContain(99);
            if (sql.includes('FROM nodes')) return [workspace];
            if (sql.includes('FROM members m')) return [{ pendingInvites: 2, recentlyMessaged: 3, quiet: 4, neverMessaged: 1 }];
            if (sql.includes('AS count')) return [{ count: 5 }];
            return [{ id: 104, hasVoice: true }];
        }, { role: 'OM', nodeId: workspace.id });

        const response = await app.request('/crew?nodeId=99');
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            workspace, whatsappUrl: 'https://wa.me/12025550101',
            activity: { pendingInvites: 2, recentlyMessaged: 3, quiet: 4, needsReview: 5, recentLogs: [{ id: 104, hasVoice: true }] },
        });
    });

    it('asks a global administrator to choose a workspace before fetching crew data', async () => {
        const { app, sql } = setup(() => [workspace], { role: 'SU', nodeId: null });
        const response = await app.request('/crew');
        expect(await response.json()).toMatchObject({ workspace: null, workspaces: [workspace], activity: null });
        expect(sql).toHaveBeenCalledTimes(1);
    });

    it('saves the invited language and reports when WhatsApp could not send the message', async () => {
        send.mockResolvedValueOnce({ success: false, error: 'Provider unavailable' });
        const { app } = setup((sql, values) => {
            expect(values).toContain(workspace.id);
            expect(values).not.toContain(99);
            if (sql.includes('FROM nodes')) return [workspace];
            expect(values).toContain('es');
            return [{ id: 8, language_preference: 'es', full_name: null }];
        }, { role: 'OM', nodeId: workspace.id });
        const response = await invite(app);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ sent: false, message: expect.stringContaining('Invitation saved') });
        expect(send.mock.calls[0]?.slice(0, 3)).toEqual(['+12025550107', expect.stringContaining('Responde SI'), 'whatsapp']);
    });

    it('does not send a second invitation if the roster entry belongs to another workspace', async () => {
        const { app } = setup(sql => sql.includes('FROM nodes') ? [workspace] : [], { role: 'OM', nodeId: workspace.id });
        const response = await invite(app);
        expect(response.status).toBe(409);
        expect(send).not.toHaveBeenCalled();
    });
});
