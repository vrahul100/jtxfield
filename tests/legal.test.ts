import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { handleCrewWebhookTurnSpy } = vi.hoisted(() => ({
    handleCrewWebhookTurnSpy: vi.fn(async () => ({
        handled: true,
        ticketId: 901,
        lifecycleState: 'ACTIVE_TODAY' as const,
        reply: 'Logged 4 hours framing.',
    })),
}));

vi.mock('../src/harness/crew.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/harness/crew.js')>();
    return {
        ...actual,
        handleCrewWebhookTurn: handleCrewWebhookTurnSpy,
    };
});

import { handleTwilioWebhook } from '../src/controllers/webhook.js';
import { PostgresHarnessStorage } from '../src/harness/postgres.js';
import type { StoredReceipt } from '../src/harness/storage.js';
import { runChatTools } from '../src/services/chatTools/index.js';
import { legalInfoTool, parseLegalInfoCommand } from '../src/services/chatTools/tools/legal.js';
import {
    CURRENT_LICENSE_VERSION,
    CURRENT_PRIVACY_VERSION,
    CURRENT_TERMS_VERSION,
    getLegalUrls,
    isTermsAcceptanceReply,
    requiresTermsAcceptance,
} from '../src/services/legal.js';

interface SqlCall {
    query: string;
    values: unknown[];
}

function createWebhookHarness(initialMember: Record<string, unknown>) {
    const memberState: Record<string, unknown> = { ...initialMember };
    const calls: SqlCall[] = [];
    const receipts = new Map<string, StoredReceipt>();

    vi.spyOn(PostgresHarnessStorage.prototype, 'recordReceipt').mockImplementation(async (receipt) => {
        if (!receipts.has(receipt.source.eventId)) {
            receipts.set(receipt.source.eventId, { receipt, state: 'pending', acknowledgement: null });
        }
        return receipts.get(receipt.source.eventId)!;
    });
    vi.spyOn(PostgresHarnessStorage.prototype, 'completeReceipt').mockImplementation(async (_tenant, source, ack) => {
        const stored = receipts.get(source.eventId);
        if (stored) {
            stored.state = 'processed';
            stored.acknowledgement = ack;
        }
        return true;
    });
    vi.spyOn(PostgresHarnessStorage.prototype, 'getSession').mockResolvedValue(null);

    const tag = Object.assign(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const query = strings.join('?');
            calls.push({ query, values });

            if (query.includes('SELECT * FROM members WHERE phone_number')) {
                return [{ ...memberState }];
            }
            if (query.includes('SELECT terms_accepted_at, terms_version, terms_accepted_channel')) {
                return [{
                    terms_accepted_at: memberState.terms_accepted_at ?? null,
                    terms_version: memberState.terms_version ?? null,
                    terms_accepted_channel: memberState.terms_accepted_channel ?? null,
                }];
            }
            if (query.includes('UPDATE members') && query.includes('terms_accepted_at = NOW()')) {
                memberState.terms_accepted_at = new Date().toISOString();
                memberState.terms_version = values[0];
                memberState.terms_accepted_channel = values[1];
                return [];
            }
            if (query.includes('SELECT timezone FROM nodes')) {
                return [{ timezone: 'UTC' }];
            }
            if (query.includes('FROM members') && query.includes("status = 'active'")) {
                return [{
                    id: memberState.id,
                    full_name: memberState.full_name,
                    member_kind: memberState.member_kind ?? 'worker',
                    language_preference: memberState.language_preference ?? 'en',
                }];
            }
            if (query.includes('FROM projects')) {
                return [{ id: 101, name: 'Main Site', foreman_id: null }];
            }
            return [];
        },
        { json: (v: unknown) => v },
    ) as unknown as Sql;

    const app = new Hono();
    app.post('/twhook', (c) => handleTwilioWebhook(c, tag));

    return {
        calls,
        memberState,
        async send(Body: string, MessageSid: string, extraHeaders: Record<string, string> = {}) {
            const res = await app.request('/twhook', {
                method: 'POST',
                headers: {
                    host: 'field.example.test',
                    'x-forwarded-proto': 'https',
                    ...extraHeaders,
                },
                body: new URLSearchParams({
                    From: `whatsapp:${String(memberState.phone_number)}`,
                    AccountSid: `AC${'1'.repeat(32)}`,
                    Body,
                    MessageSid,
                    NumMedia: '0',
                }),
            });
            expect(res.status).toBe(200);
            return res.text();
        },
    };
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    handleCrewWebhookTurnSpy.mockClear();
});

describe('Legal service constants, URL resolution, and acceptance helpers', () => {
    it('exports expected current legal document versions', () => {
        expect(CURRENT_TERMS_VERSION).toBe('2026-12-v1');
        expect(CURRENT_PRIVACY_VERSION).toBe('2026-12-v1');
        expect(CURRENT_LICENSE_VERSION).toBe('2026-12-v1');
    });

    it('resolves canonical legal URLs with env precedence and fallback', () => {
        vi.stubEnv('FRONTEND_URL', 'https://app.jentyx.test///');
        expect(getLegalUrls('https://fallback.test')).toEqual({
            baseUrl: 'https://app.jentyx.test',
            termsUrl: 'https://app.jentyx.test/legal/terms',
            privacyUrl: 'https://app.jentyx.test/legal/privacy',
            licenseUrl: 'https://app.jentyx.test/legal/license',
        });

        vi.stubEnv('FRONTEND_URL', '');
        vi.stubEnv('PUBLIC_URL', '');
        vi.stubEnv('APP_URL', '');
        expect(getLegalUrls('https://tunnel.ngrok.app/')).toEqual({
            baseUrl: 'https://tunnel.ngrok.app',
            termsUrl: 'https://tunnel.ngrok.app/legal/terms',
            privacyUrl: 'https://tunnel.ngrok.app/legal/privacy',
            licenseUrl: 'https://tunnel.ngrok.app/legal/license',
        });

        expect(getLegalUrls()).toEqual({
            baseUrl: 'http://localhost:5173',
            termsUrl: 'http://localhost:5173/legal/terms',
            privacyUrl: 'http://localhost:5173/legal/privacy',
            licenseUrl: 'http://localhost:5173/legal/license',
        });
    });

    it('checks whether accepted version requires re-acceptance', () => {
        expect(requiresTermsAcceptance(null)).toBe(true);
        expect(requiresTermsAcceptance(undefined)).toBe(true);
        expect(requiresTermsAcceptance('')).toBe(true);
        expect(requiresTermsAcceptance('2025-01-v1')).toBe(true);
        expect(requiresTermsAcceptance(CURRENT_TERMS_VERSION)).toBe(false);
    });

    it('matches EN/ES standalone acceptance replies and rejects non-matching phrases', () => {
        for (const valid of [
            'ACCEPT',
            'accept',
            '  Accept! ',
            'ACEPTAR',
            '¡Acepto!',
            'yes',
            'si',
            'sí',
            'I agree',
            'agree',
            'de acuerdo.',
        ]) {
            expect(isTermsAcceptanceReply(valid)).toBe(true);
        }

        for (const invalid of [
            '',
            '   ',
            '4 hours framing',
            'I accept the terms tomorrow',
            'no',
            'terms',
            'help',
            'accept work',
        ]) {
            expect(isTermsAcceptanceReply(invalid)).toBe(false);
        }
    });
});

describe('chat.legal_info command parser and execution', () => {
    it('parses EN and ES legal commands without hijacking work logs', () => {
        expect(parseLegalInfoCommand('terms')).toEqual({ topic: 'terms' });
        expect(parseLegalInfoCommand('Terms of Service!')).toEqual({ topic: 'terms' });
        expect(parseLegalInfoCommand('tos')).toEqual({ topic: 'terms' });
        expect(parseLegalInfoCommand('términos')).toEqual({ topic: 'terms' });
        expect(parseLegalInfoCommand('condiciones')).toEqual({ topic: 'terms' });

        expect(parseLegalInfoCommand('privacy')).toEqual({ topic: 'privacy' });
        expect(parseLegalInfoCommand('privacy policy')).toEqual({ topic: 'privacy' });
        expect(parseLegalInfoCommand('privacidad')).toEqual({ topic: 'privacy' });
        expect(parseLegalInfoCommand('¿Política de privacidad?')).toEqual({ topic: 'privacy' });
        expect(parseLegalInfoCommand('Política de privacidad?')).toEqual({ topic: 'privacy' });

        expect(parseLegalInfoCommand('license')).toEqual({ topic: 'license' });
        expect(parseLegalInfoCommand('eula')).toEqual({ topic: 'license' });
        expect(parseLegalInfoCommand('licencia')).toEqual({ topic: 'license' });

        expect(parseLegalInfoCommand('legal')).toEqual({ topic: 'all' });
        expect(parseLegalInfoCommand('legal info')).toEqual({ topic: 'all' });

        // Work logs and free-form sentences must never be hijacked
        expect(parseLegalInfoCommand('4 hours framing')).toBeNull();
        expect(parseLegalInfoCommand('#12 terms agreed with client')).toBeNull();
        expect(parseLegalInfoCommand('5 hours electrical work')).toBeNull();
        expect(parseLegalInfoCommand('')).toBeNull();
    });

    it('ignores messages with media attachments', () => {
        const mockSql = (async () => []) as unknown as Sql;
        const matched = legalInfoTool.match({
            sql: mockSql,
            actor: { id: 1, company_id: 10, language_preference: 'en' },
            text: 'terms',
            hasMedia: true,
            surface: 'whatsapp',
        });
        expect(matched).toBeNull();
    });

    it('executes in EN and ES across whatsapp and web_chat surfaces', async () => {
        vi.stubEnv('FRONTEND_URL', 'https://app.jentyx.test');
        const emptySql = (async () => []) as unknown as Sql;

        const enWhatsapp = await runChatTools({
            sql: emptySql,
            actor: {
                id: 1,
                company_id: 10,
                language_preference: 'en',
                member_kind: 'worker',
                terms_version: null,
            } as any,
            text: 'TERMS',
            hasMedia: false,
            surface: 'whatsapp',
        });
        expect(enWhatsapp.handled).toBe(true);
        expect(enWhatsapp.toolId).toBe('chat.legal_info');
        expect(enWhatsapp.kind).toBe('legal_info');
        expect(enWhatsapp.reply).toContain('Jentyx Field Legal Info');
        expect(enWhatsapp.reply).toContain('https://app.jentyx.test/legal/terms');
        expect(enWhatsapp.reply).toContain('https://app.jentyx.test/legal/privacy');
        expect(enWhatsapp.reply).toContain('https://app.jentyx.test/legal/license');
        expect(enWhatsapp.reply).toContain('Pending acceptance');

        const esWebChat = await runChatTools({
            sql: emptySql,
            actor: {
                id: 2,
                company_id: 10,
                language_preference: 'es',
                member_kind: 'foreman',
                terms_version: CURRENT_TERMS_VERSION,
                terms_accepted_at: '2026-12-15T10:00:00.000Z',
                terms_accepted_channel: 'whatsapp',
            } as any,
            text: 'privacidad',
            hasMedia: false,
            surface: 'web_chat',
        });
        expect(esWebChat.handled).toBe(true);
        expect(esWebChat.toolId).toBe('chat.legal_info');
        expect(esWebChat.kind).toBe('legal_info');
        expect(esWebChat.reply).toContain('Información Legal de Jentyx Field');
        expect(esWebChat.reply).toContain('Aceptado (2026-12-v1 el 2026-12-15 vía whatsapp)');
        expect(esWebChat.reply).toContain('https://app.jentyx.test/legal/privacy');

        // Work log text is left untouched by runChatTools
        const workLog = await runChatTools({
            sql: emptySql,
            actor: { id: 1, company_id: 10, language_preference: 'en', member_kind: 'worker' },
            text: '#12 terms agreed with client',
            hasMedia: false,
            surface: 'web_chat',
        });
        expect(workLog.handled).toBe(false);
    });
});

describe('WhatsApp First-Message Terms Gate in handleTwilioWebhook', () => {
    it('blocks unaccepted active members from logging work, keeps LOCATION OFF / TERMS / HELP unimpeded, and unlocks after ACCEPT', async () => {
        vi.stubEnv('FRONTEND_URL', '');
        vi.stubEnv('PUBLIC_URL', '');
        vi.stubEnv('APP_URL', '');
        vi.stubEnv('OPENROUTER_API_KEY', '');
        vi.stubEnv('GROQ_API_KEY', '');

        const harness = createWebhookHarness({
            id: 42,
            company_id: 10,
            status: 'active',
            phone_number: '+15550001111',
            full_name: 'Alex Worker',
            language_preference: 'en',
            member_kind: 'worker',
            terms_version: null,
            terms_accepted_at: null,
            terms_accepted_channel: null,
        });

        // 1. Work log before acceptance -> blocked with bilingual Terms prompt, zero work records created
        const gatedReply = await harness.send('4 hours framing', 'SM_GATE_WORK_1');
        expect(gatedReply).toContain('Before logging work on Jentyx Field');
        expect(gatedReply).toContain('https://field.example.test/legal/terms');
        expect(gatedReply).toContain('https://field.example.test/legal/privacy');
        expect(gatedReply).toContain('ACCEPT');
        expect(gatedReply).toContain('ACEPTAR');
        expect(handleCrewWebhookTurnSpy).not.toHaveBeenCalled();
        expect(harness.calls.some((c) => c.query.includes('INSERT INTO buckets'))).toBe(false);
        expect(harness.calls.some((c) => c.query.includes('INSERT INTO txns'))).toBe(false);

        // 2. LOCATION OFF, TERMS, and HELP execute unimpeded before acceptance
        const locOffReply = await harness.send('LOCATION OFF', 'SM_GATE_LOC_OFF_2');
        expect(locOffReply).toContain('Location site checks turned off');
        expect(harness.calls.some((c) => c.query.includes("location_consent_version = 'revoked'"))).toBe(true);

        const termsReply = await harness.send('TERMS', 'SM_GATE_TERMS_3');
        expect(termsReply).toContain('Jentyx Field Legal Info');
        expect(termsReply).toContain('/legal/terms');
        expect(termsReply).toContain('Pending acceptance');

        const helpReply = await harness.send('HELP', 'SM_GATE_HELP_4');
        expect(helpReply).toContain('What you can send me');

        // Member is still unaccepted after read-only/privacy commands
        expect(harness.memberState.terms_version).toBeNull();

        // 3. Replying ACCEPT records acceptance on members + legal_acceptances and returns localized confirmation
        const acceptReply = await harness.send('ACCEPT', 'SM_GATE_ACCEPT_5');
        expect(acceptReply).toContain('Terms accepted');
        expect(harness.memberState.terms_version).toBe(CURRENT_TERMS_VERSION);
        expect(harness.memberState.terms_accepted_channel).toBe('whatsapp');

        const auditInsert = harness.calls.find((c) => c.query.includes('INSERT INTO legal_acceptances'));
        expect(auditInsert).toBeTruthy();
        expect(auditInsert!.values).toEqual([
            42,
            10,
            CURRENT_TERMS_VERSION,
            CURRENT_PRIVACY_VERSION,
            'whatsapp',
            'SM_GATE_ACCEPT_5',
        ]);

        // 4. Subsequent work log proceeds normally past the Terms Gate
        const workReply = await harness.send('4 hours framing', 'SM_GATE_WORK_AFTER_6');
        expect(handleCrewWebhookTurnSpy).toHaveBeenCalledTimes(1);
        expect(handleCrewWebhookTurnSpy).toHaveBeenCalledWith(expect.objectContaining({
            text: '4 hours framing',
            messageSid: 'SM_GATE_WORK_AFTER_6',
        }));
        expect(workReply).toContain('Logged 4 hours framing.');
    });

    it('accepts ACEPTAR in Spanish and returns Spanish confirmation', async () => {
        vi.stubEnv('OPENROUTER_API_KEY', '');
        vi.stubEnv('GROQ_API_KEY', '');

        const harness = createWebhookHarness({
            id: 43,
            company_id: 10,
            status: 'active',
            phone_number: '+15550002222',
            full_name: 'Carlos Trabajador',
            language_preference: 'es',
            member_kind: 'worker',
            terms_version: null,
            terms_accepted_at: null,
            terms_accepted_channel: null,
        });

        const gatedEs = await harness.send('4 horas electricidad', 'SM_ES_GATE_1');
        expect(gatedEs).toContain('Antes de registrar tu trabajo');
        expect(gatedEs).toContain('ACEPTAR');
        expect(handleCrewWebhookTurnSpy).not.toHaveBeenCalled();

        const acceptEs = await harness.send('ACEPTAR', 'SM_ES_ACCEPT_2');
        expect(acceptEs).toContain('Términos aceptados');
        expect(harness.memberState.terms_version).toBe(CURRENT_TERMS_VERSION);
        const auditInsert = harness.calls.find((c) => c.query.includes('INSERT INTO legal_acceptances'));
        expect(auditInsert).toBeTruthy();
        expect(auditInsert!.values).toEqual([
            43,
            10,
            CURRENT_TERMS_VERSION,
            CURRENT_PRIVACY_VERSION,
            'whatsapp',
            'SM_ES_ACCEPT_2',
        ]);
    });
});
