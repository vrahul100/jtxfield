import { Hono } from 'hono';
import type { Sql, TransactionSql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleTwilioWebhook } from '../../src/controllers/webhook.js';
import { PostgresHarnessStorage } from '../../src/harness/postgres.js';
import type { StoredReceipt } from '../../src/harness/storage.js';
import { parseCrewOnboarding } from '../../src/services/foremanAgent/crewOnboarding.js';
import { parseWorkerContactCard, readTwilioContactCard } from '../../src/services/vcard.js';

const accountId = `AC${'a'.repeat(32)}`;
const contactSid = `MM${'b'.repeat(32)}`;
const mediaUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountId}/Messages/${contactSid}/Media/ME${'c'.repeat(32)}`;
const card = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:María Ruiz\r\nTEL;TYPE=WORK:+12025550124\r\n'
    + 'item1.TEL;TYPE=CELL:+1 (202)\r\n 555-0123\r\nEND:VCARD\r\n';
const worker = { name: 'María Ruiz', phone: '+12025550123' };
const foreman = {
    id: 10, company_id: 7, status: 'active', member_kind: 'foreman',
    full_name: 'Sam Foreman', phone_number: '+12025550101', language_preference: 'en',
};

function mockWebhook({
    actor = foreman, jobs = [{ id: 41, name: 'Westside', aliases: 'West' }], conflict = false,
} = {}) {
    const receipts = new Map<string, StoredReceipt>();
    let draft: { worker_name: unknown; worker_phone: unknown; language: unknown } | null = null;
    const calls: { query: string; values: unknown[] }[] = [];
    const tag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const query = strings.join('?');
        calls.push({ query, values });
        if (query.includes('SELECT * FROM members')) return [actor];
        if (query.includes("member_kind = 'foreman' FOR UPDATE")) return [{ id: actor.id }];
        if (query.includes('SELECT id, name, aliases FROM projects')) return jobs;
        if (query.includes('INSERT INTO foreman_contact_drafts')) {
            draft = { worker_name: values[2], worker_phone: values[3], language: values[4] };
        }
        if (query.includes('SELECT worker_name')) return draft ? [draft] : [];
        if (query.includes('INSERT INTO members')) return conflict ? [] : [{ full_name: values[1] }];
        if (query.includes('DELETE FROM foreman_contact_drafts')) draft = null;
        if (query.includes('SUM(time)')) return [{ total: 4 }];
        return [];
    };
    const lookup = (eventId: string) => receipts.get(eventId)!;
    vi.spyOn(PostgresHarnessStorage.prototype, 'recordReceipt').mockImplementation(async receipt => {
        if (!receipts.has(receipt.source.eventId)) {
            receipts.set(receipt.source.eventId, { receipt, state: 'pending', acknowledgement: null });
        }
        return lookup(receipt.source.eventId);
    });
    vi.spyOn(PostgresHarnessStorage.prototype, 'completeReceipt').mockImplementation(async (_tenant, source, ack) => {
        const stored = lookup(source.eventId);
        stored.state = 'processed';
        stored.acknowledgement = ack;
        return true;
    });
    vi.spyOn(PostgresHarnessStorage.prototype, 'processReceipt').mockImplementation(async function (
        this: PostgresHarnessStorage, tenant, source, handler,
    ) {
        const stored = lookup(source.eventId);
        if (stored.state === 'pending') {
            const acknowledgement = await handler(stored.receipt, this, tag as unknown as TransactionSql);
            await this.completeReceipt(tenant, source, acknowledgement);
        }
        return stored;
    });
    const app = new Hono();
    app.post('/twhook', c => handleTwilioWebhook(c, tag as unknown as Sql));
    return {
        calls, receipts,
        async message(Body: string, MessageSid: string, media?: { type: string; url: string }) {
            const response = await app.request('/twhook', {
                method: 'POST',
                body: new URLSearchParams({
                    From: `whatsapp:${actor.phone_number}`, AccountSid: accountId, Body, MessageSid,
                    NumMedia: media ? '1' : '0',
                    ...(media ? { MediaContentType0: media.type, MediaUrl0: media.url } : {}),
                }),
            });
            expect(response.status).toBe(200);
            return response.text();
        },
    };
}

function mockContactMedia() {
    vi.stubEnv('TWILIO_ACCOUNT_SID', accountId);
    vi.stubEnv('TWILIO_AUTH_TOKEN', 'test-token');
    vi.stubEnv('TWILIO_API_KEY_SID', '');
    vi.stubEnv('TWILIO_API_KEY_SECRET', '');
    const fetchCard = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchCard);
    return fetchCard;
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe('WhatsApp crew onboarding', () => {
    it('parses bilingual add commands while leaving work-log edits alone', () => {
        expect(parseCrewOnboarding('Agrega María Ruiz +1 (202) 555-0123 a Westside', [])).toEqual({
            kind: 'add', worker, job: 'Westside', language: 'es',
        });
        expect(parseCrewOnboarding('Add 2 hours to my ticket', [])).toBeNull();
        expect(parseWorkerContactCard(card)).toEqual(worker);
        expect(parseWorkerContactCard(card + card)).toBeNull();
    });

    it('links a named worker to an active job and processes a provider retry only once', async () => {
        const webhook = mockWebhook();
        const first = await webhook.message('Add María Ruiz +12025550123 to West', 'SM-worker-add');
        expect(first).toContain('Added María Ruiz to Westside');
        expect(await webhook.message('Add María Ruiz +12025550123 to West', 'SM-worker-add')).toBe(first);
        const writes = webhook.calls.filter(({ query }) => query.includes('INSERT INTO members'));
        expect(writes).toHaveLength(1);
        expect(writes[0].values).toEqual([worker.phone, worker.name, 'en', foreman.id, 41, 7]);
        expect(webhook.calls.filter(({ query }) => query.includes('SET last_inbound_at'))).toHaveLength(1);
        expect(webhook.receipts.get('SM-worker-add')?.receipt.text).not.toContain(worker.phone);
    });

    it('prompts for a job when a contact arrives with several active jobs', async () => {
        const jobs = [{ id: 41, name: 'Westside', aliases: null }, { id: 42, name: 'City Hall', aliases: null }];
        const webhook = mockWebhook({ jobs });
        const fetchCard = mockContactMedia().mockResolvedValueOnce(new Response(card));
        const first = await webhook.message('', contactSid, { type: 'text/x-vcard; charset=utf-8', url: mediaUrl });
        expect(first).toContain('Which job is María Ruiz working on?');
        expect(webhook.calls.some(({ query }) => query.includes('INSERT INTO members'))).toBe(false);
        const completed = await webhook.message('Job: #42', 'SM-job-followup');
        expect(completed).toContain('Added María Ruiz to City Hall');
        expect(webhook.calls.find(({ query }) => query.includes('INSERT INTO members'))?.values).toContain(42);
        expect(fetchCard).toHaveBeenCalledTimes(1);
    });

    it('blocks worker self-provisioning and reports a roster conflict without exposing another tenant', async () => {
        const unauthorized = mockWebhook({ actor: { ...foreman, member_kind: 'worker' } });
        expect(await unauthorized.message('Add María Ruiz +12025550123 to Westside', 'SM-forbidden'))
            .toContain('Only an active foreman');
        expect(unauthorized.calls.some(({ query }) => query.includes('INSERT INTO members'))).toBe(false);
        vi.restoreAllMocks();
        const conflict = mockWebhook({ conflict: true });
        expect(await conflict.message('Add María Ruiz +12025550123 to Westside', 'SM-conflict'))
            .toContain('Ask your office manager to check the roster');
    });

    it('downloads a signed Twilio media redirect without forwarding credentials', async () => {
        const fetchCard = mockContactMedia();
        const signedUrl = 'https://mms.twiliocdn.com/signed-card';
        fetchCard.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: signedUrl } }));
        fetchCard.mockResolvedValueOnce(new Response(card));
        expect(await readTwilioContactCard(mediaUrl, accountId, contactSid)).toEqual(worker);
        expect(fetchCard.mock.calls[0][1]?.headers).toMatchObject({ Authorization: expect.stringMatching(/^Basic /) });
        expect(fetchCard.mock.calls[1][1]?.headers).toBeUndefined();
        expect(await readTwilioContactCard(mediaUrl.replace('api.twilio.com', 'example.invalid'), accountId, contactSid)).toBeNull();
        expect(fetchCard).toHaveBeenCalledTimes(2);
    });

    it('records a new inbound text even when it is an hours total request', async () => {
        const webhook = mockWebhook({ actor: { ...foreman, member_kind: 'worker' } });
        expect(await webhook.message('TOTAL', 'SM-new-total')).toContain('4 hours');
        expect(webhook.calls.find(({ query }) => query.includes('SET last_inbound_at'))?.values[0])
            .toBe(webhook.receipts.get('SM-new-total')?.receipt.receivedAt);
    });
});
