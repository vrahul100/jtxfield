import { describe, expect, it, vi } from 'vitest';
import type { Sql } from 'postgres';
import {
    buildSessionConversationId,
    buildWebConversationId,
    computeEstimatedCostUsd,
    estimateSmsSegments,
    getCostContext,
    patchCostContext,
    reconcileTwilioUsageCosts,
    runWithCostContext,
} from '../src/services/costTracker.js';

describe('costTracker unit calculations & context', () => {
    it('computes token, audio-hour, segment, and flat message costs accurately', () => {
        expect(
            computeEstimatedCostUsd(
                { provider: 'groq', modelOrChannel: 'openai/gpt-oss-20b', unitType: 'per_1m_tokens', inputRateUsd: 0.1, outputRateUsd: 0.5, flatRateUsd: 0 },
                2000,
                500,
            ),
        ).toBe(0.00045);

        expect(
            computeEstimatedCostUsd(
                { provider: 'groq', modelOrChannel: 'whisper-large-v3', unitType: 'per_hour', inputRateUsd: 0.111, outputRateUsd: 0, flatRateUsd: 0 },
                36,
                0,
            ),
        ).toBe(0.00111);

        expect(
            computeEstimatedCostUsd(
                { provider: 'twilio', modelOrChannel: 'sms_segment', unitType: 'per_segment', inputRateUsd: 0.0079, outputRateUsd: 0, flatRateUsd: 0 },
                2,
                0,
            ),
        ).toBe(0.0158);

        expect(
            computeEstimatedCostUsd(
                { provider: 'groq', modelOrChannel: 'canopylabs/orpheus-v1-english', unitType: 'per_1m_chars', inputRateUsd: 22.0, outputRateUsd: 0, flatRateUsd: 0 },
                500,
                0,
            ),
        ).toBe(0.011);

        expect(
            computeEstimatedCostUsd(
                { provider: 'twilio', modelOrChannel: 'whatsapp_session', unitType: 'per_message', inputRateUsd: 0, outputRateUsd: 0, flatRateUsd: 0.005 },
                1,
                0,
            ),
        ).toBe(0.005);
    });

    it('estimates GSM-7 and Unicode SMS segment counts', () => {
        expect(estimateSmsSegments('Logged 4h on Westside.')).toBe(1);
        expect(estimateSmsSegments('a'.repeat(161))).toBe(2);
        expect(estimateSmsSegments('Hola ✅'.repeat(15))).toBeGreaterThan(1);
    });

    it('propagates and patches AsyncLocalStorage cost context', async () => {
        const fakeSql = {} as Sql;
        const convId = buildSessionConversationId(1, 20, '2026-12-11');
        expect(convId).toBe('session:1:20:2026-12-11');
        expect(buildWebConversationId(1, 10, '2026-12-11')).toBe('web:1:10:2026-12-11');

        await runWithCostContext(
            { sql: fakeSql, nodeId: 1, memberId: 20, conversationId: convId, interactionId: 'SM123', surface: 'whatsapp' },
            async () => {
                expect(getCostContext()?.interactionId).toBe('SM123');
                expect(getCostContext()?.bucketId).toBeUndefined();
                patchCostContext({ bucketId: 42, projectId: 7 });
                expect(getCostContext()?.bucketId).toBe(42);
                expect(getCostContext()?.projectId).toBe(7);
            },
        );
        expect(getCostContext()).toBeUndefined();
    });

    it('reconciles Twilio exact price from Messages API and handles pending/error states', async () => {
        const updates: Array<{ id: number; actualUsd: number }> = [];
        const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
            const q = strings.join(' ');
            if (q.includes('SELECT id, provider_ref')) {
                return Promise.resolve([
                    { id: 1, provider_ref: 'SM00000000000000000000000000000001' },
                    { id: 2, provider_ref: 'SM00000000000000000000000000000002' },
                    { id: 3, provider_ref: 'SM00000000000000000000000000000003' },
                ]);
            }
            if (q.includes('UPDATE usage_events')) {
                updates.push({ id: Number(values[values.length - 1]), actualUsd: Number(values[0]) });
                return Promise.resolve([]);
            }
            return Promise.resolve([]);
        };
        (tag as any).json = (v: unknown) => v;

        const mockFetch = vi.fn(async (url: string | URL) => {
            const s = String(url);
            if (s.includes('0001')) {
                return new Response(JSON.stringify({ price: '-0.00550', price_unit: 'USD', num_segments: '1', status: 'delivered' }), { status: 200 });
            }
            if (s.includes('0002')) {
                return new Response(JSON.stringify({ price: null, status: 'sent' }), { status: 200 });
            }
            return new Response('Not found', { status: 404 });
        });

        const result = await reconcileTwilioUsageCosts(tag as unknown as Sql, {
            accountSid: 'AC123',
            authToken: 'tok',
            fetchImpl: mockFetch as unknown as typeof fetch,
            minAgeMinutes: 0,
        });

        expect(result).toEqual({ checked: 3, reconciled: 1, pending: 1, errors: 1 });
        expect(updates).toEqual([{ id: 1, actualUsd: 0.0055 }]);
    });
});
