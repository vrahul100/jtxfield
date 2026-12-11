#!/usr/bin/env npx tsx

/**
 * Safely nuke ONLY the DEV database defined in `.env.dev` so you can run a clean
 * migrate + reseed (`npm run db:seed:reset-dev`).
 *
 * NEVER touches production:
 *   1. Reads target URL strictly from `.env.dev` (never `.env` or `.env.prod`).
 *   2. Aborts if NODE_ENV=production, VERCEL=1, or `.env.dev` declares NODE_ENV=production.
 *   3. Parses `.env.prod` (if present) and hard-aborts if target URL, Supabase project ref,
 *      or `(username, host, database)` matches ANY prod credential.
 *   4. Requires `--yes` (or runs `--dry-run` to preview without deleting anything).
 *
 * Usage:
 *   npm run db:seed:nuke-dev
 *   npm run db:seed:reset-dev        # env:dev -> nuke dev -> migrate -> seed
 *   npx tsx scripts/nuke-dev-db.ts --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import postgres from 'postgres';

export interface ParsedDbIdentity {
    raw: string;
    host: string;
    port: string;
    username: string;
    database: string;
    supabaseRef: string | null;
    isLocal: boolean;
}

export function extractSupabaseRef(urlString: string): string | null {
    try {
        const u = new URL(urlString);
        // Pooler username format: "postgres.<project_ref>"
        const userDot = u.username.match(/^postgres\.([a-z0-9]{10,})$/i);
        if (userDot) return userDot[1].toLowerCase();
        // Direct DB or REST host format: "db.<ref>.supabase.co" or "<ref>.supabase.co"
        const hostMatch = u.hostname.match(/^(?:db\.)?([a-z0-9]{10,})\.supabase\.co$/i);
        if (hostMatch) return hostMatch[1].toLowerCase();
    } catch {
        // ignore unparseable URL
    }
    return null;
}

export function parseDbIdentity(urlString: string): ParsedDbIdentity {
    const u = new URL(urlString);
    const host = u.hostname.toLowerCase();
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    return {
        raw: urlString.trim(),
        host,
        port: u.port || '5432',
        username: decodeURIComponent(u.username || '').toLowerCase(),
        database: u.pathname.replace(/^\//, '').toLowerCase() || 'postgres',
        supabaseRef: extractSupabaseRef(urlString),
        isLocal,
    };
}

export interface SafetyCheckInput {
    targetUrl: string;
    devEnv: Record<string, string>;
    prodEnv?: Record<string, string> | null;
    processEnv?: Record<string, string | undefined>;
}

/**
 * Throws an Error if the target database could possibly be production.
 * Returns the parsed non-secret identity of the verified dev database.
 */
export function assertSafeDevTarget(input: SafetyCheckInput): ParsedDbIdentity {
    const procEnv = input.processEnv ?? process.env;
    if (procEnv.VERCEL === '1') {
        throw new Error('REFUSING TO NUKE: running inside Vercel environment.');
    }
    if ((procEnv.NODE_ENV || '').toLowerCase() === 'production') {
        throw new Error('REFUSING TO NUKE: process.env.NODE_ENV is "production".');
    }
    if ((input.devEnv.NODE_ENV || '').toLowerCase() === 'production') {
        throw new Error('REFUSING TO NUKE: .env.dev has NODE_ENV=production.');
    }

    const targetUrl = (input.targetUrl || '').trim();
    if (!targetUrl) {
        throw new Error('REFUSING TO NUKE: no DATABASE_URL found in .env.dev.');
    }

    const target = parseDbIdentity(targetUrl);

    if (!target.isLocal && (/\bprod(?:uction)?\b/i.test(target.host) || /\bprod(?:uction)?\b/i.test(target.database))) {
        throw new Error(`REFUSING TO NUKE: target looks like production (${target.host}/${target.database}).`);
    }

    // Cross-check every prod database & Supabase URL in `.env.prod`
    if (input.prodEnv) {
        const prodUrls = [
            input.prodEnv.DATABASE_URL,
            input.prodEnv.HARNESS_DATABASE_URL,
            input.prodEnv.SUPABASE_URL,
        ].filter((v): v is string => Boolean(v && v.trim()));

        for (const prodUrl of prodUrls) {
            if (prodUrl.trim() === target.raw) {
                throw new Error('REFUSING TO NUKE: target URL matches .env.prod verbatim!');
            }
            const prodRef = extractSupabaseRef(prodUrl);
            if (prodRef && target.supabaseRef && prodRef === target.supabaseRef) {
                throw new Error(`REFUSING TO NUKE: target Supabase project ref "${target.supabaseRef}" matches .env.prod!`);
            }
            try {
                const prod = parseDbIdentity(prodUrl);
                if (
                    prod.host === target.host
                    && prod.username === target.username
                    && prod.database === target.database
                ) {
                    throw new Error(
                        `REFUSING TO NUKE: target (${target.username}@${target.host}/${target.database}) matches .env.prod!`,
                    );
                }
            } catch (err) {
                if (err instanceof Error && err.message.startsWith('REFUSING TO NUKE:')) {
                    throw err;
                }
            }
        }
    }

    return target;
}

async function main() {
    const args = new Set(process.argv.slice(2));
    const dryRun = args.has('--dry-run');
    const confirmed = args.has('--yes') || args.has('-y');

    const rootDir = process.cwd();
    const devEnvPath = path.join(rootDir, '.env.dev');
    const prodEnvPath = path.join(rootDir, '.env.prod');

    if (!fs.existsSync(devEnvPath)) {
        console.error('❌ .env.dev not found. This script only operates on .env.dev.');
        process.exit(1);
    }

    const devEnv = dotenv.parse(fs.readFileSync(devEnvPath, 'utf8'));
    const prodEnv = fs.existsSync(prodEnvPath)
        ? dotenv.parse(fs.readFileSync(prodEnvPath, 'utf8'))
        : null;

    // Prefer DATABASE_URL from .env.dev (verified working dev connection)
    const targetUrl = devEnv.DATABASE_URL || devEnv.HARNESS_DATABASE_URL || '';
    const target = assertSafeDevTarget({ targetUrl, devEnv, prodEnv });

    console.log('\n======================================================');
    console.log(dryRun ? '🧪 DRY RUN — DEV DB NUKE CHECK' : '☢️  NUKING DEV DATABASE (.env.dev ONLY)');
    console.log('======================================================');
    console.log(`Target host:     ${target.host}:${target.port}`);
    console.log(`Target database: ${target.database}`);
    console.log(`Target user:     ${target.username}`);
    if (target.supabaseRef) {
        console.log(`Supabase ref:    ${target.supabaseRef}`);
    }
    console.log(`Prod guard:      ${prodEnv ? 'PASSED (verified distinct from .env.prod)' : 'PASSED (.env.prod not present)'}`);
    console.log('======================================================\n');

    if (dryRun) {
        console.log('✅ Dry run passed. Re-run with --yes (or `npm run db:seed:nuke-dev`) to drop and recreate public schema.');
        return;
    }

    if (!confirmed) {
        console.error('❌ Refusing to nuke without explicit confirmation flag.');
        console.error('   Run: npm run db:seed:nuke-dev   (or pass --yes)');
        process.exit(1);
    }

    const sql = postgres(target.raw, {
        ssl: target.isLocal ? false : 'require',
        max: 1,
        prepare: false,
        onnotice: () => {},
        connection: { application_name: 'jtxfield-nuke-dev' },
    });

    try {
        const beforeTables = await sql<{ tablename: string }[]>`
            SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
        `;
        console.log(`🧹 Dropping ${beforeTables.length} table(s) in public schema...`);

        await sql.unsafe(`
            DROP SCHEMA IF EXISTS public CASCADE;
            CREATE SCHEMA public;
            GRANT USAGE ON SCHEMA public TO public;
            DO $$
            DECLARE r text;
            BEGIN
                FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('postgres', 'anon', 'authenticated', 'service_role')
                LOOP
                    EXECUTE format('GRANT ALL ON SCHEMA public TO %I', r);
                END LOOP;
            END $$;
        `).simple();

        console.log('✅ Dev database nuked cleanly (empty public schema ready for migrate + seed).');
        console.log('   Next: npm run db:harness:setup   (or use: npm run db:seed:reset-dev)\n');
    } finally {
        await sql.end({ timeout: 5 });
    }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    main().catch((err) => {
        console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}
