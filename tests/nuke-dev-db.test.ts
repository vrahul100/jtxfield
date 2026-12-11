import { describe, expect, it } from 'vitest';
import { assertSafeDevTarget, extractSupabaseRef } from '../scripts/nuke-dev-db.js';

describe('nuke-dev-db production safety guards', () => {
    const devUrl = 'postgres://postgres.devref123456:pass@aws-1-us-east-2.pooler.supabase.com:5432/postgres';
    const prodUrl = 'postgres://postgres.prodref999999:pass@aws-1-us-west-1.pooler.supabase.com:5432/postgres';

    it('extracts Supabase project refs from pooler usernames and direct hosts', () => {
        expect(extractSupabaseRef(devUrl)).toBe('devref123456');
        expect(extractSupabaseRef('https://prodref999999.supabase.co')).toBe('prodref999999');
        expect(extractSupabaseRef('postgres://postgres:pass@localhost:5432/jtxfield')).toBeNull();
    });

    it('allows a verified dev DB distinct from .env.prod', () => {
        const target = assertSafeDevTarget({
            targetUrl: devUrl,
            devEnv: { NODE_ENV: 'development', DATABASE_URL: devUrl },
            prodEnv: { NODE_ENV: 'production', DATABASE_URL: prodUrl },
            processEnv: { NODE_ENV: 'development' },
        });
        expect(target.supabaseRef).toBe('devref123456');
    });

    it('refuses if target Supabase project ref matches .env.prod (even on a different region pooler)', () => {
        const sneakProdUrl = 'postgres://postgres.prodref999999:other@aws-1-us-east-2.pooler.supabase.com:5432/postgres';
        expect(() =>
            assertSafeDevTarget({
                targetUrl: sneakProdUrl,
                devEnv: { NODE_ENV: 'development', DATABASE_URL: sneakProdUrl },
                prodEnv: { NODE_ENV: 'production', DATABASE_URL: prodUrl },
                processEnv: { NODE_ENV: 'development' },
            }),
        ).toThrow(/REFUSING TO NUKE.*prodref999999/);
    });

    it('refuses if target URL matches .env.prod SUPABASE_URL ref', () => {
        expect(() =>
            assertSafeDevTarget({
                targetUrl: prodUrl,
                devEnv: { NODE_ENV: 'development' },
                prodEnv: { SUPABASE_URL: 'https://prodref999999.supabase.co' },
                processEnv: { NODE_ENV: 'development' },
            }),
        ).toThrow(/REFUSING TO NUKE/);
    });

    it('refuses when NODE_ENV=production or VERCEL=1', () => {
        expect(() =>
            assertSafeDevTarget({
                targetUrl: devUrl,
                devEnv: { NODE_ENV: 'development' },
                prodEnv: { DATABASE_URL: prodUrl },
                processEnv: { NODE_ENV: 'production' },
            }),
        ).toThrow(/NODE_ENV is "production"/);

        expect(() =>
            assertSafeDevTarget({
                targetUrl: devUrl,
                devEnv: { NODE_ENV: 'development' },
                prodEnv: { DATABASE_URL: prodUrl },
                processEnv: { VERCEL: '1' },
            }),
        ).toThrow(/Vercel/);

        expect(() =>
            assertSafeDevTarget({
                targetUrl: devUrl,
                devEnv: { NODE_ENV: 'production' },
                prodEnv: { DATABASE_URL: prodUrl },
                processEnv: { NODE_ENV: 'development' },
            }),
        ).toThrow(/\.env\.dev has NODE_ENV=production/);
    });
});
