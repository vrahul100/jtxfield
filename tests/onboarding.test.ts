import { expect, it } from 'vitest';
import postgres from 'postgres';
import { createApp } from '../src/app.js';
import { computeInviteStatus } from '../src/controllers/invites.js';

it('rejects expired, revoked and consumed links', () => {
    const pending = { expires_at: new Date(Date.now() + 60000) };
    expect(computeInviteStatus(pending)).toBe('pending');
    expect(computeInviteStatus({ expires_at: new Date(0) })).toBe('expired');
    expect(computeInviteStatus({ ...pending, revoked_at: new Date() })).toBe('revoked');
    expect(computeInviteStatus({ ...pending, used_at: new Date() })).toBe('used');
});

// Run only against a disposable, migrated PostgreSQL database. Creates test accounts.
it.runIf(process.env.ONBOARDING_TEST_SOCKET)('creates a company and lets exactly one invite redemption succeed', async () => {
    const sql = postgres({ path: process.env.ONBOARDING_TEST_SOCKET, database: 'postgres' });
    try {
        const app = createApp(sql);
        const post = (path: string, body: object, cookie = '') => app.request(path, {
            method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body),
        });
        const id = crypto.randomUUID();
        const owner = { companyName: 'Field Co', fullName: 'Alex Owner', email: id + '@example.org', password: 'testing123', acceptTerms: true };
        expect((await post('/api/auth/signup', { ...owner, acceptTerms: false })).status).toBe(400);
        const signup = await post('/api/auth/signup', owner);
        expect(signup.status).toBe(201);
        const { user } = await signup.json();
        expect(user).toMatchObject({ role: 'OM', requiresTermsAcceptance: false, nodeName: owner.companyName });
        expect(await sql`SELECT id FROM projects WHERE node_id = ${user.nodeId} AND is_inbox`).toHaveLength(1);
        expect((await post('/api/auth/signup', { ...owner, email: owner.email.toUpperCase() })).status).toBe(409);
        const cookie = signup.headers.get('set-cookie')!.split(';')[0];
        const email = 'delegate-' + owner.email;
        expect((await post('/api/invites', { email })).status).toBe(401);
        const link = await post('/api/invites', { email, nodeId: -1 }, cookie);
        expect(link.status).toBe(201);
        const { token, invite } = await link.json();
        expect(invite.nodeId).toBe(user.nodeId);
        const path = '/api/invites/' + token;
        expect((await app.request(path)).status).toBe(200);
        const accept = (changes = {}) => post(path + '/accept', { ...owner, email, ...changes });
        expect((await accept({ acceptTerms: false })).status).toBe(400);
        expect((await accept({ email: owner.email })).status).toBe(400);
        const responses = await Promise.all([accept(), accept()]);
        expect(responses.map(r => r.status).sort()).toEqual([201, 410]);
        const success = responses.find(r => r.status === 201)!;
        const session = await app.request('/api/auth/session', { headers: { cookie: success.headers.get('set-cookie')!.split(';')[0] } });
        expect((await session.json()).user).toMatchObject({ email, role: 'OM', nodeId: user.nodeId, requiresTermsAcceptance: false });
        expect(await sql`SELECT channel FROM legal_acceptances WHERE node_id = ${user.nodeId} ORDER BY id`).toEqual([{ channel: 'web_signup' }, { channel: 'web_invite' }]);
        await sql`UPDATE users SET role = 'SU', node_id = NULL WHERE id = ${user.id}`;
        const second = await post('/api/invites', { nodeId: user.nodeId }, cookie);
        expect(second.status).toBe(201);
        const next = await second.json();
        expect((await app.request('/api/invites/' + next.invite.id, { method: 'DELETE', headers: { cookie } })).status).toBe(200);
        expect((await app.request('/api/invites/' + next.token)).status).toBe(410);
    } finally {
        await sql.end();
    }
});
