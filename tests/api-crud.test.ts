import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Never hit live Twilio / Groq / OpenRouter during CRUD tests.
vi.mock('../src/services/twilio.js', () => ({
    sendTwilioMessage: vi.fn(async () => ({ success: true, sid: 'SM_TEST_MOCK' })),
}));

vi.mock('../src/services/transactionService.js', () => ({
    extractTransactionFromBucket: vi.fn(async () => {}),
}));

import { createApp } from '../src/app.js';
import { PostgresMediaJobQueue, processDueMediaJobsFromSql } from '../src/harness/media.js';
import { PostgresCrewDomainStore, handleCrewWebhookTurn } from '../src/harness/crew.js';
import {
    buildWorkingMemoryPacket,
    recordConversationTurn,
    recordOutboundMessage,
    runChatTools,
    runSmartChatRouter,
} from '../src/services/chatTools/index.js';
import { purgeExpiredRawCoordinates } from '../src/services/locationCheck.js';
import { createUser } from '../src/services/auth.js';
import {
    createSiteGoals,
    flagSiteGoalScopeChange,
    linkSiteGoalParent,
    listSiteFollowups,
    listSiteGoalRevisions,
    propagateMilestoneRisk,
    reviseSiteGoalDeadline,
    scheduleSiteFollowup,
} from '../src/services/siteGoals.js';
import { handleForemanTurn } from '../src/services/foremanAgent/handle.js';
import { PostgresHarnessStorage } from '../src/harness/postgres.js';
import { processDueCarryoverSweeps, processDueSiteFollowups } from '../src/services/operationalMemory/workers.js';
import { processDueForemanRecaps } from '../src/services/operationalMemory/recap.js';
import {
    buildSessionConversationId,
    reconcileTwilioUsageCosts,
    recordUsageEvent,
    runWithCostContext,
} from '../src/services/costTracker.js';

interface TestDbHandle {
    sql: Sql;
    cleanup: () => Promise<void>;
}

function findPostgresBinDir(): string | null {
    const candidates = [
        '/opt/homebrew/opt/postgresql@17/bin',
        '/opt/homebrew/opt/postgresql@16/bin',
        '/opt/homebrew/opt/postgresql@15/bin',
        '/opt/homebrew/opt/postgresql@14/bin',
        '/usr/local/opt/postgresql@17/bin',
        '/usr/local/opt/postgresql@16/bin',
        '/usr/local/opt/postgresql@15/bin',
        '/usr/local/opt/postgresql@14/bin',
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
    ];
    for (const dir of candidates) {
        if (fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'postgres'))) {
            return dir;
        }
    }
    return null;
}

async function applyAllMigrations(sql: Sql): Promise<void> {
    const migrationsDir = new URL('../db/migrations/', import.meta.url);
    const files = (await readdir(migrationsDir)).filter(f => f.endsWith('.sql')).sort();
    if (!files.length) throw new Error('No SQL migration files found in db/migrations/');
    for (const file of files) {
        const body = await readFile(new URL(file, migrationsDir), 'utf8');
        await sql.unsafe(body).simple();
    }
}

async function startTestPostgres(): Promise<TestDbHandle | null> {
    if (process.env.HARNESS_TEST_DATABASE_URL) {
        const sql = postgres(process.env.HARNESS_TEST_DATABASE_URL, { max: 5, prepare: false, onnotice: () => {} });
        await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
        await applyAllMigrations(sql);
        return {
            sql,
            cleanup: async () => {
                await sql.end();
            },
        };
    }

    const pgBin = findPostgresBinDir();
    if (!pgBin) return null;

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jtx-api-crud-pg-'));
    const dataDir = path.join(tmpRoot, 'data');
    const sockDir = path.join(tmpRoot, 'sock');
    fs.mkdirSync(sockDir);

    let pgProc: ChildProcess | null = null;
    try {
        execFileSync(
            path.join(pgBin, 'initdb'),
            ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--no-locale', '-E', 'UTF8'],
            { stdio: 'pipe' },
        );

        pgProc = spawn(
            path.join(pgBin, 'postgres'),
            ['-D', dataDir, '-k', sockDir, '-h', '', '-c', 'listen_addresses=', '-c', 'fsync=off'],
            { stdio: 'pipe' },
        );

        await new Promise<void>((resolve, reject) => {
            let stderr = '';
            const timer = setTimeout(() => reject(new Error(`Postgres startup timeout:\n${stderr}`)), 15_000);
            pgProc!.stderr?.on('data', chunk => {
                stderr += String(chunk);
                if (stderr.includes('ready to accept connections')) {
                    clearTimeout(timer);
                    resolve();
                }
            });
            pgProc!.once('exit', code => {
                clearTimeout(timer);
                reject(new Error(`Postgres exited early (${code}):\n${stderr}`));
            });
        });

        const sql = postgres({
            host: sockDir,
            port: 5432,
            database: 'postgres',
            username: 'postgres',
            max: 5,
            prepare: false,
            onnotice: () => {},
        });

        await applyAllMigrations(sql);

        return {
            sql,
            cleanup: async () => {
                await sql.end({ timeout: 5 });
                if (pgProc && !pgProc.killed) {
                    pgProc.kill('SIGTERM');
                    await new Promise<void>(resolve => {
                        const t = setTimeout(resolve, 5000);
                        pgProc!.once('exit', () => {
                            clearTimeout(t);
                            resolve();
                        });
                    });
                }
                fs.rmSync(tmpRoot, { recursive: true, force: true });
            },
        };
    } catch (err) {
        if (pgProc && !pgProc.killed) pgProc.kill('SIGKILL');
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        throw err;
    }
}

function extractSessionCookie(res: Response): string {
    const raw = res.headers.get('set-cookie') || '';
    const match = raw.match(/sessionId=([^;]+)/);
    if (!match) throw new Error(`Missing sessionId cookie in response: ${raw}`);
    return `sessionId=${match[1]}`;
}

describe('Full API CRUD integration (real PostgreSQL + migrations)', () => {
    let db: TestDbHandle | null = null;
    let sql: Sql;
    let app: ReturnType<typeof createApp>;

    let suCookie = '';
    let omCookie = '';
    let otherOmCookie = '';

    let nodeId = 0;
    let otherNodeId = 0;
    let suUserId = 0;
    let omUserId = 0;

    const generatedPdfFiles: string[] = [];

    const prevGroqKey = process.env.GROQ_API_KEY;
    const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
    const prevHarnessEnabled = process.env.HARNESS_ENABLED;

    async function req(
        method: string,
        urlPath: string,
        opts: { cookie?: string; body?: unknown } = {},
    ): Promise<{ status: number; json: any; text: string; res: Response }> {
        const headers: Record<string, string> = {};
        if (opts.cookie) headers['cookie'] = opts.cookie;
        let body: string | undefined;
        if (opts.body !== undefined) {
            headers['content-type'] = 'application/json';
            body = JSON.stringify(opts.body);
        }
        const res = await app.request(urlPath, { method, headers, body });
        const text = await res.text();
        let json: any = null;
        try {
            json = text ? JSON.parse(text) : null;
        } catch {
            json = null;
        }
        return { status: res.status, json, text, res };
    }

    beforeAll(async () => {
        process.env.GROQ_API_KEY = '';
        process.env.OPENROUTER_API_KEY = '';
        process.env.HARNESS_ENABLED = 'true';

        db = await startTestPostgres();
        if (!db) {
            throw new Error(
                'No local PostgreSQL binary or HARNESS_TEST_DATABASE_URL found. Install PostgreSQL or set HARNESS_TEST_DATABASE_URL.',
            );
        }
        sql = db.sql;
        app = createApp(sql);

        // Bootstrap SU + primary & secondary companies + OMs
        const su = await createUser(sql, {
            email: 'su@jentyx.test',
            password: 'SuPassword123!',
            role: 'SU',
            fullName: 'Super Tester',
        });
        suUserId = su.id;

        const loginSu = await req('POST', '/api/auth/login', {
            body: { email: 'su@jentyx.test', password: 'SuPassword123!' },
        });
        expect(loginSu.status).toBe(200);
        suCookie = extractSessionCookie(loginSu.res);

        // Create primary company via API
        const createdNode = await req('POST', '/api/nodes', {
            cookie: suCookie,
            body: { name: 'Apex Builders', defaultHourlyRate: '90.00' },
        });
        expect(createdNode.status).toBe(200);
        nodeId = createdNode.json.node.id;

        const createdOtherNode = await req('POST', '/api/nodes', {
            cookie: suCookie,
            body: { name: 'Rival Corp', defaultHourlyRate: '80.00' },
        });
        expect(createdOtherNode.status).toBe(200);
        otherNodeId = createdOtherNode.json.node.id;

        // Create OMs via Users API
        const createdOm = await req('POST', '/api/users', {
            cookie: suCookie,
            body: {
                email: 'om@apex.test',
                password: 'OmPassword123!',
                role: 'OM',
                nodeId,
                fullName: 'Apex Manager',
            },
        });
        expect(createdOm.status).toBe(200);
        expect(createdOm.json.user.nodeId).toBe(nodeId);
        expect(createdOm.json.user.fullName).toBe('Apex Manager');
        expect(createdOm.json.user.isActive).toBe(true);
        omUserId = createdOm.json.user.id;

        const createdOtherOm = await req('POST', '/api/users', {
            cookie: suCookie,
            body: {
                email: 'om@rival.test',
                password: 'OmPassword123!',
                role: 'OM',
                nodeId: otherNodeId,
                fullName: 'Rival Manager',
            },
        });
        expect(createdOtherOm.status).toBe(200);

        const loginOm = await req('POST', '/api/auth/login', {
            body: { email: 'om@apex.test', password: 'OmPassword123!' },
        });
        expect(loginOm.status).toBe(200);
        omCookie = extractSessionCookie(loginOm.res);

        const loginOtherOm = await req('POST', '/api/auth/login', {
            body: { email: 'om@rival.test', password: 'OmPassword123!' },
        });
        expect(loginOtherOm.status).toBe(200);
        otherOmCookie = extractSessionCookie(loginOtherOm.res);
    }, 30_000);

    afterAll(async () => {
        for (const pdf of generatedPdfFiles) {
            try {
                fs.unlinkSync(pdf);
            } catch {
                // ignore
            }
        }
        process.env.GROQ_API_KEY = prevGroqKey;
        process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
        process.env.HARNESS_ENABLED = prevHarnessEnabled;
        if (db) await db.cleanup();
    });

    it('Health, Auth session lifecycle, and RBAC guards', async () => {
        const health = await req('GET', '/api/health');
        expect(health.status).toBe(200);
        expect(health.json.status).toBe('ok');

        // Unauthenticated requests rejected
        expect((await req('GET', '/api/projects')).status).toBe(401);
        expect((await req('GET', '/api/rate-cards')).status).toBe(401);
        expect((await req('GET', '/api/nodes')).status).toBe(401);

        // OM cannot hit SU-only routes
        expect((await req('GET', '/api/nodes', { cookie: omCookie })).status).toBe(403);
        expect((await req('GET', '/api/users', { cookie: omCookie })).status).toBe(403);

        // Session check works
        const sess = await req('GET', '/api/auth/session', { cookie: omCookie });
        expect(sess.status).toBe(200);
        expect(sess.json.user.email).toBe('om@apex.test');

        // Login -> Logout invalidates session
        const tempLogin = await req('POST', '/api/auth/login', {
            body: { email: 'om@apex.test', password: 'OmPassword123!' },
        });
        const tempCookie = extractSessionCookie(tempLogin.res);
        expect((await req('POST', '/api/auth/logout', { cookie: tempCookie })).status).toBe(200);
        expect((await req('GET', '/api/auth/session', { cookie: tempCookie })).status).toBe(401);
    });

    it('Nodes CRUD (SU): create, list, update, guarded delete, clean delete', async () => {
        const create = await req('POST', '/api/nodes', {
            cookie: suCookie,
            body: { name: 'Temp Co', defaultHourlyRate: '75.00' },
        });
        expect(create.status).toBe(200);
        const tempNodeId = create.json.node.id;

        const list = await req('GET', '/api/nodes', { cookie: suCookie });
        expect(list.status).toBe(200);
        expect(list.json.nodes.some((n: any) => n.id === tempNodeId)).toBe(true);

        const update = await req('PUT', `/api/nodes/${tempNodeId}`, {
            cookie: suCookie,
            body: { name: 'Temp Co Renamed', defaultHourlyRate: '88.50' },
        });
        expect(update.status).toBe(200);
        expect(update.json.node.name).toBe('Temp Co Renamed');
        expect(Number(update.json.node.default_hourly_rate)).toBe(88.5);

        // Add a rate card on temp node so deleteNode exercises rate_cards cleanup too
        const rc = await req('POST', '/api/rate-cards', {
            cookie: suCookie,
            body: { nodeId: tempNodeId, role: 'Helper', hourlyRate: 60 },
        });
        expect(rc.status).toBe(200);

        // Guarded delete: primary node has OM user so delete must return 400
        const blocked = await req('DELETE', `/api/nodes/${nodeId}`, { cookie: suCookie });
        expect(blocked.status).toBe(400);

        // Clean delete on empty node succeeds
        const del = await req('DELETE', `/api/nodes/${tempNodeId}`, { cookie: suCookie });
        expect(del.status).toBe(200);
        expect(del.json.success).toBe(true);
    });

    it('Users CRUD (SU): create, list, update + password rotate, 404 on unknown, soft delete', async () => {
        const created = await req('POST', '/api/users', {
            cookie: suCookie,
            body: {
                email: 'temp-om@apex.test',
                password: 'InitPassword123!',
                role: 'OM',
                nodeId,
                fullName: 'Temp Manager',
            },
        });
        expect(created.status).toBe(200);
        const tempUserId = created.json.user.id;
        expect(created.json.user).toMatchObject({
            email: 'temp-om@apex.test',
            role: 'OM',
            nodeId,
            fullName: 'Temp Manager',
            isActive: true,
        });

        const list = await req('GET', '/api/users', { cookie: suCookie });
        expect(list.status).toBe(200);
        expect(list.json.users.some((u: any) => u.id === tempUserId)).toBe(true);

        const updated = await req('PUT', `/api/users/${tempUserId}`, {
            cookie: suCookie,
            body: { fullName: 'Temp Manager Updated', password: 'NewPassword456!' },
        });
        expect(updated.status).toBe(200);
        expect(updated.json.user.fullName).toBe('Temp Manager Updated');

        // New password works
        const loginNew = await req('POST', '/api/auth/login', {
            body: { email: 'temp-om@apex.test', password: 'NewPassword456!' },
        });
        expect(loginNew.status).toBe(200);

        // Non-existent user returns 404 (not 500)
        expect((await req('PUT', '/api/users/999999', { cookie: suCookie, body: { fullName: 'Ghost' } })).status).toBe(404);

        // Soft delete blocks login
        const deleted = await req('DELETE', `/api/users/${tempUserId}`, { cookie: suCookie });
        expect(deleted.status).toBe(200);
        const loginAfter = await req('POST', '/api/auth/login', {
            body: { email: 'temp-om@apex.test', password: 'NewPassword456!' },
        });
        expect(loginAfter.status).toBe(401);
    });

    it('Rate Cards CRUD (OM & SU): list, create, upsert update, case-insensitive upsert, base rate, delete', async () => {
        const initial = await req('GET', '/api/rate-cards', { cookie: omCookie });
        expect(initial.status).toBe(200);
        expect(initial.json.baseRate).toBe(90);
        expect(initial.json.rateCards).toEqual([]);

        // Create
        const created = await req('POST', '/api/rate-cards', {
            cookie: omCookie,
            body: { role: 'Electrician', hourlyRate: 115.5 },
        });
        expect(created.status).toBe(200);
        const cardId = created.json.rateCard.id;
        expect(created.json.rateCard.role).toBe('Electrician');
        expect(created.json.rateCard.hourlyRate).toBe(115.5);

        // Upsert update same role
        const updated = await req('POST', '/api/rate-cards', {
            cookie: omCookie,
            body: { role: 'Electrician', hourlyRate: 125 },
        });
        expect(updated.status).toBe(200);
        expect(updated.json.rateCard.id).toBe(cardId);
        expect(updated.json.rateCard.hourlyRate).toBe(125);

        // Case-insensitive upsert updates same row rather than creating duplicate
        const updatedCI = await req('POST', '/api/rate-cards', {
            cookie: suCookie,
            body: { nodeId, role: 'electrician', hourlyRate: 130 },
        });
        expect(updatedCI.status).toBe(200);
        expect(updatedCI.json.rateCard.id).toBe(cardId);
        expect(updatedCI.json.rateCard.hourlyRate).toBe(130);

        // Update base rate
        const baseUpdate = await req('PUT', '/api/rate-cards/base-rate', {
            cookie: omCookie,
            body: { baseRate: 95 },
        });
        expect(baseUpdate.status).toBe(200);
        expect(baseUpdate.json.baseRate).toBe(95);

        // Cross-tenant delete denied (404)
        expect((await req('DELETE', `/api/rate-cards/${cardId}`, { cookie: otherOmCookie })).status).toBe(404);

        // Owner OM deletes rate card
        const deleted = await req('DELETE', `/api/rate-cards/${cardId}`, { cookie: omCookie });
        expect(deleted.status).toBe(200);

        const afterDel = await req('GET', '/api/rate-cards', { cookie: omCookie });
        expect(afterDel.status).toBe(200);
        expect(afterDel.json.baseRate).toBe(95);
        expect(afterDel.json.rateCards).toEqual([]);
    });

    it('Projects CRUD + summary, timeline, coordination, daily-summary', async () => {
        const create = await req('POST', '/api/projects', {
            cookie: omCookie,
            body: { name: 'Westside Tower', radius: '250' },
        });
        expect(create.status).toBe(200);
        const projectId = create.json.project.id;

        const list = await req('GET', '/api/projects?search=Westside', { cookie: omCookie });
        expect(list.status).toBe(200);
        expect(list.json.projects.some((p: any) => p.id === projectId)).toBe(true);

        const update = await req('PUT', `/api/projects/${projectId}`, {
            cookie: omCookie,
            body: { name: 'Westside Plaza', aliases: 'Westside,Plaza', radius: 300, isActive: true },
        });
        expect(update.status).toBe(200);
        expect(update.json.project.name).toBe('Westside Plaza');
        expect(update.json.project.radius).toBe(300);

        // Analytics & coordination endpoints on empty project
        expect((await req('GET', `/api/projects/${projectId}/summary`, { cookie: omCookie })).status).toBe(200);
        expect((await req('GET', `/api/projects/${projectId}/timeline`, { cookie: omCookie })).status).toBe(200);
        expect((await req('GET', `/api/projects/${projectId}/coordination`, { cookie: omCookie })).status).toBe(200);
        const rollup = await req('POST', `/api/projects/${projectId}/daily-summary`, {
            cookie: omCookie,
            body: { date: '2026-12-11' },
        });
        expect(rollup.status).toBe(200);
        expect(rollup.json.totalHours).toBe(0);

        // Cross-tenant OM cannot view or delete
        expect((await req('GET', `/api/projects/${projectId}/summary`, { cookie: otherOmCookie })).status).toBe(404);
        expect((await req('DELETE', `/api/projects/${projectId}`, { cookie: otherOmCookie })).status).toBe(404);

        // Delete succeeds on empty project
        const del = await req('DELETE', `/api/projects/${projectId}`, { cookie: omCookie });
        expect(del.status).toBe(200);
        expect(del.json.success).toBe(true);
    });

    it('Members CRUD: invite, list, update pending, resend, approve, promote foreman, delete active & pending', async () => {
        // Invite pending worker #1
        const inv1 = await req('POST', '/api/members', {
            cookie: omCookie,
            body: { phoneNumber: '+15551110001', fullName: 'Sam Reyes', role: 'Foreman', language: 'en' },
        });
        expect(inv1.status).toBe(200);
        const foremanId = inv1.json.member.id;
        expect(inv1.json.member.status).toBe('pending');

        // Invite pending worker #2 (will test deleting a pending OM-invited member)
        const inv2 = await req('POST', '/api/members', {
            cookie: omCookie,
            body: { phoneNumber: '+15551110002', fullName: 'Pending Worker', role: 'Electrician' },
        });
        expect(inv2.status).toBe(200);
        const pendingId = inv2.json.member.id;

        // Resend confirmation to pending member
        expect((await req('POST', `/api/members/${foremanId}/resend-confirmation`, { cookie: omCookie })).status).toBe(200);

        // Update pending member as OM (uses COALESCE(company_id, pending_node_id))
        const updPending = await req('PUT', `/api/members/${pendingId}`, {
            cookie: omCookie,
            body: { role: 'Plumber' },
        });
        expect(updPending.status).toBe(200);
        expect(updPending.json.member.role).toBe('Plumber');

        // Delete pending member as OM (previously 403 when company_id was null!)
        const delPending = await req('DELETE', `/api/members/${pendingId}`, { cookie: omCookie });
        expect(delPending.status).toBe(200);

        // Approve Sam and promote to foreman
        expect((await req('POST', `/api/members/${foremanId}/approve`, { cookie: omCookie })).status).toBe(200);
        const promote = await req('PUT', `/api/members/${foremanId}`, {
            cookie: omCookie,
            body: { memberKind: 'foreman', language: 'en' },
        });
        expect(promote.status).toBe(200);
        expect(promote.json.member.member_kind).toBe('foreman');

        // Invite & approve active crew worker rv
        const inv3 = await req('POST', '/api/members', {
            cookie: omCookie,
            body: { phoneNumber: '+15551110003', fullName: 'rv', role: 'Carpenter' },
        });
        expect(inv3.status).toBe(200);
        const rvId = inv3.json.member.id;
        expect((await req('POST', `/api/members/${rvId}/approve`, { cookie: omCookie })).status).toBe(200);
        // List + search
        const listed = await req('GET', '/api/members?search=Sam&status=active', { cookie: omCookie });
        expect(listed.status).toBe(200);
        expect(listed.json.members.some((m: any) => m.id === foremanId)).toBe(true);

        // Soft delete active member (create a throwaway one so Sam & rv stay active for downstream tests)
        const inv4 = await req('POST', '/api/members', {
            cookie: omCookie,
            body: { phoneNumber: '+15551110004', fullName: 'Temp Crew' },
        });
        const tempCrewId = inv4.json.member.id;
        expect((await req('POST', `/api/members/${tempCrewId}/approve`, { cookie: omCookie })).status).toBe(200);
        expect((await req('DELETE', `/api/members/${tempCrewId}`, { cookie: omCookie })).status).toBe(200);
    });

    it('Worklog, Transactions, Timesheets, CO Packets, Reports, Integrations, and Dispatcher Chat end-to-end', async () => {
        // Create active project + lookup active crew member rv & foreman Sam
        const proj = await req('POST', '/api/projects', {
            cookie: omCookie,
            body: { name: 'Downtown Hub', radius: '150' },
        });
        expect(proj.status).toBe(200);
        const projectId = proj.json.project.id;

        const [rv] = await sql`SELECT id, phone_number FROM members WHERE company_id = ${nodeId} AND full_name = 'rv'`;
        const [sam] = await sql`SELECT id FROM members WHERE company_id = ${nodeId} AND member_kind = 'foreman'`;
        expect(rv).toBeTruthy();
        expect(sam).toBeTruthy();
        const assigned = await req('PUT', `/api/projects/${projectId}/foreman`, {
            cookie: omCookie, body: { previousForemanId: null, foremanId: sam.id },
        });
        expect(assigned.status).toBe(200);
        expect(assigned.json.project.foreman_id).toBe(sam.id);

        // Mark rv as recently active so WhatsApp 24h relay window is open for dispatcher chat test
        await sql`UPDATE members SET last_inbound_at = NOW() WHERE id = ${rv.id}`;

        // Seed 2 tickets (buckets) + 1 transaction
        const [bucket1] = await sql`
            INSERT INTO buckets (
                member_id, node_id, project_id, source, from_phone, raw_text, summary,
                hours, status, lifecycle_state, potential_change, is_flagged, flag_type, flag_reason
            ) VALUES (
                ${rv.id}, ${nodeId}, ${projectId}, 'whatsapp', ${rv.phone_number},
                '4 hours framing on Downtown Hub', 'Framing partition walls',
                4.0, 'pending_review', 'ACTIVE_TODAY', true, true, 'change_order', 'Extra wall added'
            ) RETURNING *
        `;
        const [bucket2] = await sql`
            INSERT INTO buckets (
                member_id, node_id, project_id, source, from_phone, raw_text, summary,
                hours, status, lifecycle_state
            ) VALUES (
                ${rv.id}, ${nodeId}, ${projectId}, 'whatsapp', ${rv.phone_number},
                '2 hours cleanup on Downtown Hub', 'Site cleanup',
                2.0, 'submitted', 'ACTIVE_TODAY'
            ) RETURNING *
        `;
        const [txn1] = await sql`
            INSERT INTO txns (
                bucket_id, company_id, user_id, project_id, job, scope_description,
                time, labor, material, potential_change, status
            ) VALUES (
                ${bucket1.id}, ${nodeId}, ${rv.id}, ${projectId}, 'Framing', 'Partition walls',
                4.0, 'Framing crew', '2x4 studs', true, 'PENDING'
            ) RETURNING *
        `;

        // --- WORKLOG CRUD ---
        const wlList = await req('GET', `/api/worklog?projectId=${projectId}&potentialChange=true&search=Framing`, {
            cookie: omCookie,
        });
        expect(wlList.status).toBe(200);
        expect(wlList.json.buckets.some((b: any) => b.id === bucket1.id)).toBe(true);

        const wlOne = await req('GET', `/api/worklog/${bucket1.id}`, { cookie: omCookie });
        expect(wlOne.status).toBe(200);
        expect(wlOne.json.bucket.id).toBe(bucket1.id);

        // Cross-tenant OM cannot view or edit
        expect((await req('GET', `/api/worklog/${bucket1.id}`, { cookie: otherOmCookie })).status).toBe(404);
        expect((await req('PUT', `/api/worklog/${bucket1.id}`, { cookie: otherOmCookie, body: { hours: 1 } })).status).toBe(403);

        const wlUpdate = await req('PUT', `/api/worklog/${bucket1.id}`, {
            cookie: omCookie,
            body: { summary: 'Framing partition walls (updated)', hours: 4.5, is_flagged: false },
        });
        expect(wlUpdate.status).toBe(200);

        expect((await req('POST', `/api/worklog/${bucket1.id}/approve`, { cookie: omCookie })).status).toBe(200);
        expect((await req('POST', `/api/worklog/${bucket2.id}/reject`, { cookie: omCookie })).status).toBe(200);

        // Project with tickets cannot be deleted
        expect((await req('DELETE', `/api/projects/${projectId}`, { cookie: omCookie })).status).toBe(400);

        // Project analytics with real tickets & JSON.parseSafe path
        const projSummary = await req('GET', `/api/projects/${projectId}/summary`, { cookie: omCookie });
        expect(projSummary.status).toBe(200);
        expect(projSummary.json.stats.totalTickets).toBe(2);
        const projTimeline = await req('GET', `/api/projects/${projectId}/timeline`, { cookie: omCookie });
        expect(projTimeline.status).toBe(200);
        expect(projTimeline.json.totalEntries).toBe(2);

        // --- TRANSACTIONS CRUD ---
        const txList = await req('GET', `/api/transactions?projectId=${projectId}&search=Framing`, {
            cookie: omCookie,
        });
        expect(txList.status).toBe(200);
        expect(txList.json.transactions.some((t: any) => t.id === txn1.id)).toBe(true);

        const txUpdate = await req('PUT', `/api/transactions/${txn1.id}`, {
            cookie: omCookie,
            body: { labor: '2 carpenters', material: '2x4 studs + drywall', time: 4.5 },
        });
        expect(txUpdate.status).toBe(200);
        expect(txUpdate.json.transaction.labor).toBe('2 carpenters');
        expect(Number(txUpdate.json.transaction.time)).toBe(4.5);

        // --- TIMESHEETS CRUD (OM & SU) ---
        const tsList = await req('GET', '/api/timesheets', { cookie: omCookie });
        expect(tsList.status).toBe(200);
        expect(tsList.json.timesheets.length).toBeGreaterThan(0);
        const weekStart = tsList.json.timesheets[0].week_start;

        const tsDetails = await req(
            'GET',
            `/api/timesheets/${rv.id}/details?weekStart=${encodeURIComponent(weekStart)}`,
            { cookie: omCookie },
        );
        expect(tsDetails.status).toBe(200);
        expect(tsDetails.json.tickets.length).toBeGreaterThan(0);

        // Approve as SU (verifies nodeId fallback when user.nodeId is null!)
        const tsApprove = await req('POST', '/api/timesheets/approve', {
            cookie: suCookie,
            body: { memberId: rv.id, weekStart, totalHours: 4.5, billableHours: 4.5, nonScopeHours: 0 },
        });
        expect(tsApprove.status).toBe(200);
        expect(tsApprove.json.timesheet.node_id).toBe(nodeId);

        // Duplicate approve returns 400
        const tsDup = await req('POST', '/api/timesheets/approve', {
            cookie: omCookie,
            body: { memberId: rv.id, weekStart, totalHours: 4.5 },
        });
        expect(tsDup.status).toBe(400);

        const tsCsv = await req('GET', '/api/timesheets/export/csv', { cookie: omCookie });
        expect(tsCsv.status).toBe(200);
        expect(tsCsv.text).toContain('Worker,Week Start,Total Hours');
        expect(tsCsv.text).toContain('"rv"');

        // --- CO PACKETS CRUD (OM & SU) ---
        const coCreateSu = await req('POST', '/api/copackets', {
            cookie: suCookie,
            body: {
                title: 'CO #1 Extra Framing',
                gcContact: 'gc@client.test',
                coverNote: 'Added partition wall per RFI',
                markup: 15,
                bucketIds: [bucket1.id],
            },
        });
        expect(coCreateSu.status).toBe(200);
        const packetId = coCreateSu.json.packet.id;
        expect(coCreateSu.json.packet.node_id).toBe(nodeId);

        const coList = await req('GET', '/api/copackets', { cookie: omCookie });
        expect(coList.status).toBe(200);
        expect(coList.json.packets.some((p: any) => p.id === packetId)).toBe(true);

        const coGen = await req('POST', `/api/copackets/${packetId}/generate`, { cookie: omCookie });
        expect(coGen.status).toBe(200);
        expect(coGen.json.packet.status).toBe('submitted');
        expect(coGen.json.packet.pdf_url).toMatch(/^\/pdfs\/co_packet_/);
        generatedPdfFiles.push(path.join(process.cwd(), 'frontend', 'public', coGen.json.packet.pdf_url));

        // --- REPORTS, CREW OVERVIEW & INTEGRATIONS ---
        const repSummary = await req('GET', '/api/reports/summary', { cookie: omCookie });
        expect(repSummary.status).toBe(200);
        expect(repSummary.json.summary.totalHours).toBeGreaterThanOrEqual(4.5);

        const repHeader = await req('GET', '/api/reports/header-stats', { cookie: omCookie });
        expect(repHeader.status).toBe(200);
        expect(typeof repHeader.json.weeklyBillable).toBe('number');

        const crewOverview = await req('GET', '/api/crew/overview', { cookie: omCookie });
        expect(crewOverview.status).toBe(200);
        expect(crewOverview.json.workspace.id).toBe(nodeId);

        const integration = await req('POST', '/api/integrations/interest', {
            cookie: omCookie,
            body: { integrationName: 'QuickBooks Online', notes: 'Need weekly sync' },
        });
        expect(integration.status).toBe(200);
        expect(integration.json.interest.integration_name).toBe('QuickBooks Online');
        expect(integration.json.interest.user_email).toBe('om@apex.test');
        expect(integration.json.interest.company_name).toBe('Apex Builders');

        // --- DISPATCHER CHAT (Foreman status + relay referencing #ticket) ---
        const dispMsgs = await req('GET', '/api/dispatcher/messages', { cookie: omCookie });
        expect(dispMsgs.status).toBe(200);
        expect(dispMsgs.json.foreman.id).toBe(sam.id);

        const chatStatus = await req('POST', '/api/dispatcher/chat', {
            cookie: omCookie,
            body: { text: 'status' },
        });
        expect(chatStatus.status).toBe(200);
        expect(chatStatus.json.ok).toBe(true);
        expect(chatStatus.json.reply).toContain('rv');

        // Relay mentioning rv's ticket #bucket1.id must NOT be blocked with "Only rv can change hours"
        const chatRelay = await req('POST', '/api/dispatcher/chat', {
            cookie: omCookie,
            body: { text: `tell rv to update #${bucket1.id} & add more details` },
        });
        expect(chatRelay.status).toBe(200);
        expect(chatRelay.json.ok).toBe(true);
        expect(chatRelay.json.reply).not.toContain('can change hours');
        expect(chatRelay.json.interactionCostUsd).toBeUndefined();

        // SU dispatcher chat includes interactionCostUsd
        const chatSu = await req('POST', '/api/dispatcher/chat', {
            cookie: suCookie,
            body: { text: 'status', nodeId, memberId: sam.id },
        });
        expect(chatSu.status).toBe(200);
        expect(typeof chatSu.json.interactionCostUsd).toBe('number');
    });

    it('Usage & Costs (SU only): metering, idempotency, summary, conversation drilldown, rates, and Twilio reconciliation', async () => {
        await sql`DELETE FROM usage_events`;
        // OM is forbidden from all internal cost analytics endpoints
        expect((await req('GET', '/api/costs/summary', { cookie: omCookie })).status).toBe(403);
        expect((await req('GET', '/api/costs/conversations', { cookie: omCookie })).status).toBe(403);
        expect((await req('GET', '/api/costs/rates', { cookie: omCookie })).status).toBe(403);
        expect((await req('POST', '/api/costs/reconcile-twilio', { cookie: omCookie })).status).toBe(403);

        const [rv] = await sql`SELECT id FROM members WHERE company_id = ${nodeId} AND full_name = 'rv'`;
        const [bucket] = await sql`SELECT id, project_id FROM buckets WHERE node_id = ${nodeId} ORDER BY id ASC LIMIT 1`;
        const convId = buildSessionConversationId(nodeId, rv.id, '2026-12-11');
        const msgSid = 'SM00000000000000000000000000000099';

        // Turn 1: WhatsApp inbound + TwiML reply + async Groq Vision on same interaction
        await runWithCostContext({
            sql,
            nodeId,
            memberId: rv.id,
            conversationId: convId,
            interactionId: msgSid,
            surface: 'whatsapp',
            bucketId: bucket.id,
            projectId: bucket.project_id,
        }, async () => {
            await recordUsageEvent({
                category: 'messaging_in',
                provider: 'twilio',
                modelOrChannel: 'whatsapp_inbound',
                providerRef: msgSid,
                inputUnits: 1,
            });
            // Duplicate providerRef retry must be ignored (no double-counting)
            await recordUsageEvent({
                category: 'messaging_in',
                provider: 'twilio',
                modelOrChannel: 'whatsapp_inbound',
                providerRef: msgSid,
                inputUnits: 1,
            });
            await recordUsageEvent({
                category: 'messaging_out',
                provider: 'twilio',
                modelOrChannel: 'whatsapp_session',
                inputUnits: 1,
            });
            await recordUsageEvent({
                category: 'vision',
                provider: 'groq',
                modelOrChannel: 'qwen/qwen3.6-27b',
                providerRef: 'chatcmpl-test-vision-1',
                inputUnits: 1500,
                outputUnits: 300,
                latencyMs: 420,
            });
        });

        // Turn 2: $0-LLM deterministic turn (Twilio only)
        await runWithCostContext({
            sql,
            nodeId,
            memberId: rv.id,
            conversationId: convId,
            interactionId: 'SM00000000000000000000000000000100',
            surface: 'whatsapp',
        }, async () => {
            await recordUsageEvent({
                category: 'messaging_in',
                provider: 'twilio',
                modelOrChannel: 'whatsapp_inbound',
                providerRef: 'SM00000000000000000000000000000100',
                inputUnits: 1,
            });
        });

        // Reconcile Twilio exact billed price against real Postgres
        const rec = await reconcileTwilioUsageCosts(sql, {
            accountSid: 'AC_TEST',
            authToken: 'TOK_TEST',
            minAgeMinutes: 0,
            fetchImpl: (async (url: string | URL) => {
                if (String(url).includes(msgSid)) {
                    return new Response(JSON.stringify({ price: '-0.00620', price_unit: 'USD', num_segments: '1', status: 'received' }), { status: 200 });
                }
                return new Response(JSON.stringify({ price: '-0.00500', price_unit: 'USD', num_segments: '1', status: 'received' }), { status: 200 });
            }) as unknown as typeof fetch,
        });
        expect(rec.reconciled).toBe(2);

        // Summary endpoint
        const summary = await req('GET', `/api/costs/summary?nodeId=${nodeId}`, { cookie: suCookie });
        expect(summary.status).toBe(200);
        expect(summary.json.summary.conversationCount).toBe(1);
        expect(summary.json.summary.interactionCount).toBe(2);
        expect(summary.json.summary.totalEvents).toBe(4); // duplicate msgSid was deduplicated
        expect(summary.json.summary.reconciledEvents).toBe(2);
        expect(summary.json.summary.zeroLlmTurnRate).toBe(50);
        expect(summary.json.summary.totalCostUsd).toBeGreaterThan(0.016);

        // Ranked conversations endpoint
        const convList = await req('GET', `/api/costs/conversations?nodeId=${nodeId}&sort=cost`, { cookie: suCookie });
        expect(convList.status).toBe(200);
        expect(convList.json.conversations).toHaveLength(1);
        expect(convList.json.conversations[0].conversationId).toBe(convId);
        expect(convList.json.conversations[0].ticketIds).toContain(bucket.id);

        // Conversation drilldown endpoint
        const detail = await req('GET', `/api/costs/conversations/${encodeURIComponent(convId)}`, { cookie: suCookie });
        expect(detail.status).toBe(200);
        expect(detail.json.interactionCount).toBe(2);
        expect(detail.json.interactions[0].events.some((e: any) => e.costSource === 'reconciled' && e.actualCostUsd === 0.0062)).toBe(true);

        // Provider rate card list & update
        const rates = await req('GET', '/api/costs/rates', { cookie: suCookie });
        expect(rates.status).toBe(200);
        expect(rates.json.rates.length).toBeGreaterThan(5);
        const firstRate = rates.json.rates[0];
        const updRate = await req('PUT', `/api/costs/rates/${firstRate.id}`, {
            cookie: suCookie,
            body: { flatRateUsd: firstRate.flatRateUsd, notes: 'Verified in CRUD test' },
        });
        expect(updRate.status).toBe(200);
        expect(updRate.json.rate.notes).toBe('Verified in CRUD test');

        // Async media_jobs SQL pipeline: verifies media_jobs columns + mismatch flag without setting potential_change
        const [mismatchBucket] = await sql`
            INSERT INTO buckets (
                member_id, node_id, project_id, source, from_phone, raw_text, summary,
                hours, status, lifecycle_state, potential_change, is_flagged
            ) VALUES (
                ${rv.id}, ${nodeId}, ${bucket.project_id}, 'whatsapp', '+15551110003',
                'electrical work, 3 hours', 'Electrical work',
                3.0, 'submitted', 'ACTIVE_TODAY', false, false
            ) RETURNING id
        `;
        await new PostgresMediaJobQueue(sql).enqueue({
            nodeId,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: String(bucket.project_id),
            source: { provider: 'twilio', accountId: 'AC_TEST', eventId: 'MM_MEDIA_TEST_1' },
            bucketId: mismatchBucket.id,
            actorId: rv.id,
            rawText: 'electrical work, 3 hours',
            imageUrls: ['https://example.test/dirt.jpg'],
            audioUrls: [],
        });
        const mediaOutcomes = await processDueMediaJobsFromSql(sql, { nodeId, packId: 'construction' }, {
            copyMedia: async (job) => ({ imageUrls: job.imageUrls, audioUrls: [] }),
            interpretImage: async () => ({
                theme: 'Landscaping — Soil trench',
                isMismatch: true,
                mismatchReason: 'Photo shows outdoor dirt/mulch, but text says electrical work',
            }),
        });
        expect(mediaOutcomes).toHaveLength(1);
        expect(mediaOutcomes[0].status).toBe('completed');
        const [flaggedRow] = await sql`
            SELECT is_flagged, flag_type, flag_reason, potential_change
            FROM buckets WHERE id = ${mismatchBucket.id}
        `;
        expect(flaggedRow.is_flagged).toBe(true);
        expect(flaggedRow.flag_type).toBe('media_mismatch');
        expect(flaggedRow.flag_reason).toContain('dirt/mulch');
        expect(flaggedRow.potential_change).toBe(false);
    });

    it('GPS Site Check end-to-end: picker, race safety, carry-forward, anti-nag, revocation, reports, and retention purge', async () => {
        // 1. Enable GPS Site Check on company node via API
        const enableRes = await req('PUT', `/api/nodes/${nodeId}`, {
            cookie: suCookie,
            body: {
                name: 'Apex Builders',
                gpsSiteCheckEnabled: true,
                defaultGeofenceRadiusM: 250,
                locationRetentionDays: 30,
            },
        });
        expect(enableRes.status).toBe(200);
        expect(enableRes.json.node.gps_site_check_enabled).toBe(true);
        expect(enableRes.json.node.location_retention_days).toBe(30);

        // 2. Create two geocoded sites (Site Alpha & Site Beta, ~2 km apart)
        const siteARes = await req('POST', '/api/projects', {
            cookie: omCookie,
            body: {
                name: 'Site Alpha GPS',
                address: '100 Main St',
                latitude: 30.2672,
                longitude: -97.7431,
                radius: 250,
            },
        });
        expect(siteARes.status).toBe(200);
        const siteAId = siteARes.json.project.id as number;

        const siteBRes = await req('POST', '/api/projects', {
            cookie: omCookie,
            body: {
                name: 'Site Beta GPS',
                address: '500 North Blvd',
                latitude: 30.2852,
                longitude: -97.7431,
                radius: 250,
            },
        });
        expect(siteBRes.status).toBe(200);
        const siteBId = siteBRes.json.project.id as number;

        // 3. Create an active crew member and opt them into GPS checks
        const [gpsWorker] = await sql`
            INSERT INTO members (phone_number, full_name, status, company_id, role, member_kind, language_preference)
            VALUES ('+15557778899', 'Carlos GPS', 'active', ${nodeId}, 'General Labor', 'worker', 'en')
            RETURNING id, phone_number, full_name, language_preference
        `;
        const optInRes = await req('PUT', `/api/members/${gpsWorker.id}`, {
            cookie: omCookie,
            body: { locationConsent: true },
        });
        expect(optInRes.status).toBe(200);
        expect(optInRes.json.member.location_consent_at).toBeTruthy();

        const member = {
            id: Number(gpsWorker.id),
            company_id: nodeId,
            full_name: 'Carlos GPS',
            phone_number: '+15557778899',
            language_preference: 'en',
        };
        const t0 = new Date();

        // 4. Picker mode: worker logs hours with no cached project -> PENDING_PROJECT + picker link
        const turn1 = await handleCrewWebhookTurn({
            sql,
            member,
            text: '4 hours drywall',
            messageSid: 'SM_GPS_PICK_1',
            now: t0,
        });
        expect(turn1.handled).toBe(true);
        expect(turn1.lifecycleState).toBe('PENDING_PROJECT');
        const pickerMatch = turn1.reply.match(/\/loc\/([A-Za-z0-9_-]+)/);
        expect(pickerMatch).toBeTruthy();
        const pickerToken = pickerMatch![1];

        // 4a. GET /api/loc/:token MUST be read-only (WhatsApp link preview safe)
        const preview1 = await req('GET', `/api/loc/${pickerToken}`);
        expect(preview1.status).toBe(200);
        expect(preview1.json.ok).toBe(true);
        expect(preview1.json.mode).toBe('picker');
        const preview2 = await req('GET', `/api/loc/${pickerToken}`);
        expect(preview2.status).toBe(200);
        expect(preview2.json.ok).toBe(true);

        // 4b. Weak GPS accuracy (>150m) returns low_accuracy_pick without consuming token
        const weakPost = await req('POST', `/api/loc/${pickerToken}`, {
            body: { latitude: 30.2673, longitude: -97.7431, accuracyMeters: 280 },
        });
        expect(weakPost.status).toBe(200);
        expect(weakPost.json.status).toBe('low_accuracy_pick');

        // 4c. Clean GPS fix at Site Alpha resolves PENDING_PROJECT via shared CrewCoordinator transition
        const pickPost = await req('POST', `/api/loc/${pickerToken}`, {
            body: { latitude: 30.2673, longitude: -97.7431, accuracyMeters: 18 },
        });
        expect(pickPost.status).toBe(200);
        expect(pickPost.json.status).toBe('confirmed');
        expect(pickPost.json.projectId).toBe(siteAId);

        // Verify ticket committed, txns synced, direct location saved, and wa_received_timestamp recorded
        const [ticket1Row] = await sql`
            SELECT id, project_id, lifecycle_state, location_status, location_source,
                   latitude, longitude, wa_received_timestamp, wa_sent_timestamp
            FROM buckets WHERE id = ${turn1.ticketId!}
        `;
        expect(ticket1Row.project_id).toBe(siteAId);
        expect(ticket1Row.lifecycle_state).toBe('ACTIVE_TODAY');
        expect(ticket1Row.location_status).toBe('confirmed');
        expect(ticket1Row.location_source).toBe('direct');
        expect(Number(ticket1Row.latitude)).toBeCloseTo(30.2673, 4);
        expect(ticket1Row.wa_received_timestamp).toBeTruthy();
        expect(ticket1Row.wa_sent_timestamp).toBeNull();

        const txns1 = await sql`SELECT time, project_id FROM txns WHERE bucket_id = ${turn1.ticketId!}`;
        expect(txns1).toHaveLength(1);
        expect(Number(txns1[0].time)).toBe(4);
        expect(txns1[0].project_id).toBe(siteAId);

        // 4d. Replay of consumed token MUST fail with 409
        const replay = await req('POST', `/api/loc/${pickerToken}`, {
            body: { latitude: 30.2673, longitude: -97.7431, accuracyMeters: 18 },
        });
        expect(replay.status).toBe(409);

        // 5. Carry-forward on same job: 2nd log at Site Alpha inherits check WITHOUT copying raw coordinates & without prompting
        const turn2 = await handleCrewWebhookTurn({
            sql,
            member,
            text: '2 hours taping at Site Alpha GPS',
            messageSid: 'SM_GPS_CARRY_2',
            now: new Date(t0.getTime() + 10 * 60_000),
        });
        expect(turn2.handled).toBe(true);
        expect(turn2.lifecycleState).toBe('ACTIVE_TODAY');
        expect(turn2.reply).not.toContain('/loc/');

        const [ticket2Row] = await sql`
            SELECT location_status, location_source, location_inherited_from_bucket_id, latitude, longitude
            FROM buckets WHERE id = ${turn2.ticketId!}
        `;
        expect(ticket2Row.location_status).toBe('confirmed');
        expect(ticket2Row.location_source).toBe('inherited');
        expect(ticket2Row.location_inherited_from_bucket_id).toBe(turn1.ticketId);
        expect(ticket2Row.latitude).toBeNull();
        expect(ticket2Row.longitude).toBeNull();

        // 6. Job switch to Site Beta triggers confirm link, clears Site A carry-forward, and anti-nag prevents 2nd prompt if skipped
        const turn3 = await handleCrewWebhookTurn({
            sql,
            member,
            text: '3 hours electrical at Site Beta GPS',
            messageSid: 'SM_GPS_SWITCH_3',
            now: new Date(t0.getTime() + 20 * 60_000),
        });
        expect(turn3.handled).toBe(true);
        expect(turn3.lifecycleState).toBe('ACTIVE_TODAY');
        const confirmMatch = turn3.reply.match(/\/loc\/([A-Za-z0-9_-]+)/);
        expect(confirmMatch).toBeTruthy();
        const confirmToken = confirmMatch![1];

        // Worker skips the link and logs again on Site Beta -> anti-nag MUST NOT prompt again!
        const turn4 = await handleCrewWebhookTurn({
            sql,
            member,
            text: '1 hour cleanup at Site Beta GPS',
            messageSid: 'SM_GPS_ANTINAG_4',
            now: new Date(t0.getTime() + 25 * 60_000),
        });
        expect(turn4.handled).toBe(true);
        expect(turn4.reply).not.toContain('/loc/');

        // Now worker taps the Site Beta confirm link from off-site (~5 km away) -> marked off_site, hours still saved
        const offSitePost = await req('POST', `/api/loc/${confirmToken}`, {
            body: { latitude: 30.3300, longitude: -97.7431, accuracyMeters: 15 },
        });
        expect(offSitePost.status).toBe(200);
        expect(offSitePost.json.status).toBe('off_site');
        const txns3 = await sql`SELECT time FROM txns WHERE bucket_id = ${turn3.ticketId!}`;
        expect(txns3).toHaveLength(1);
        expect(Number(txns3[0].time)).toBe(3);

        // Because the prior check on Site Beta was off_site (e.g. logged on the drive in),
        // the next log on Site Beta offers a fresh optional 📍 confirm link once they arrive on site.
        const turn4b = await handleCrewWebhookTurn({
            sql,
            member,
            text: '1 hour wiring at Site Beta GPS',
            messageSid: 'SM_GPS_OFFSITE_RETRY_4B',
            now: new Date(t0.getTime() + 27 * 60_000),
        });
        expect(turn4b.handled).toBe(true);
        expect(turn4b.reply).toContain('/loc/');

        // 7. Race condition: PENDING_PROJECT resolved by WhatsApp reply BEFORE stale web tap
        // Expire project cache to force a fresh picker
        await sql`
            UPDATE members SET last_confirmed_project_id = NULL, project_confirmed_at = NULL
            WHERE id = ${gpsWorker.id}
        `;
        const turn5 = await handleCrewWebhookTurn({
            sql,
            member,
            text: '2 hours framing',
            messageSid: 'SM_GPS_RACE_5',
            now: new Date(t0.getTime() + 30 * 60_000),
        });
        expect(turn5.lifecycleState).toBe('PENDING_PROJECT');
        const raceToken = turn5.reply.match(/\/loc\/([A-Za-z0-9_-]+)/)![1];

        // WhatsApp resolves project first!
        const waResolve = await handleCrewWebhookTurn({
            sql,
            member,
            text: 'Site Alpha GPS',
            messageSid: 'SM_GPS_RACE_WA_6',
            now: new Date(t0.getTime() + 31 * 60_000),
        });
        expect(waResolve.lifecycleState).toBe('ACTIVE_TODAY');
        // Should not double-prompt for a ticket that already received a picker link
        expect(waResolve.reply).not.toContain('/loc/');

        // Stale web tap arrives late -> returns already_resolved and does NOT overwrite project
        const staleTap = await req('POST', `/api/loc/${raceToken}`, {
            body: { latitude: 30.2852, longitude: -97.7431, accuracyMeters: 15 },
        });
        expect(staleTap.status).toBe(200);
        expect(staleTap.json.status).toBe('already_resolved');
        const [raceBucket] = await sql`SELECT project_id FROM buckets WHERE id = ${turn5.ticketId!}`;
        expect(raceBucket.project_id).toBe(siteAId);

        // 8. Consent revocation invalidates unconsumed token (403 consent_revoked)
        await sql`
            UPDATE members SET last_confirmed_project_id = NULL, project_confirmed_at = NULL
            WHERE id = ${gpsWorker.id}
        `;
        const turn7 = await handleCrewWebhookTurn({
            sql,
            member,
            text: '1 hour demo',
            messageSid: 'SM_GPS_REVOKE_7',
            now: new Date(t0.getTime() + 40 * 60_000),
        });
        const revokeToken = turn7.reply.match(/\/loc\/([A-Za-z0-9_-]+)/)![1];
        const revokeRes = await req('PUT', `/api/members/${gpsWorker.id}`, {
            cookie: omCookie,
            body: { locationConsent: false },
        });
        expect(revokeRes.status).toBe(200);
        const revokedTap = await req('POST', `/api/loc/${revokeToken}`, {
            body: { latitude: 30.2673, longitude: -97.7431, accuracyMeters: 15 },
        });
        expect(revokedTap.status).toBe(403);
        expect(revokedTap.json.reason).toBe('consent_revoked');

        // 9. Worklog locationStatus filter & Reports summary honest breakdown
        const wlConfirmed = await req('GET', `/api/worklog?locationStatus=confirmed&limit=50`, { cookie: omCookie });
        expect(wlConfirmed.status).toBe(200);
        const ids = wlConfirmed.json.buckets.map((b: any) => b.id);
        expect(ids).toContain(turn1.ticketId);
        expect(ids).toContain(turn2.ticketId);
        expect(ids).not.toContain(turn3.ticketId);

        const [{ today_str: todayStr }] = await sql`SELECT CURRENT_DATE::text AS today_str`;
        const repRes = await req('GET', `/api/reports/summary?startDate=${todayStr}&endDate=${todayStr}`, { cookie: omCookie });
        expect(repRes.status).toBe(200);
        expect(repRes.json.summary.siteChecks.directConfirmed).toBeGreaterThanOrEqual(1);
        expect(repRes.json.summary.siteChecks.carriedForward).toBeGreaterThanOrEqual(1);
        expect(repRes.json.summary.siteChecks.offSite).toBeGreaterThanOrEqual(1);

        // 10. Retention purge strips raw coordinates older than location_retention_days while keeping audit status
        await sql`
            UPDATE buckets
            SET location_captured_at = NOW() - INTERVAL '45 days'
            WHERE id = ${turn1.ticketId!}
        `;
        const purged = await purgeExpiredRawCoordinates(sql);
        expect(purged).toBeGreaterThanOrEqual(1);
        const [afterPurge] = await sql`
            SELECT latitude, longitude, location_status, location_source, location_distance_m
            FROM buckets WHERE id = ${turn1.ticketId!}
        `;
        expect(afterPurge.latitude).toBeNull();
        expect(afterPurge.longitude).toBeNull();
        expect(afterPurge.location_status).toBe('confirmed');
        expect(afterPurge.location_source).toBe('direct');
        expect(afterPurge.location_distance_m).not.toBeNull();

        // 11. Lock-free CAS burst-media append honors Postgres ticket status & reviewed_at
        const pgDomain = new PostgresCrewDomainStore(sql);
        const openTicket = (await pgDomain.getTicket(nodeId, turn4.ticketId!))!;
        openTicket.mediaRefs = ['https://example.test/cas-open.jpg'];
        openTicket.updatedAt = new Date().toISOString();
        expect(await pgDomain.appendBurstMediaAtomic(openTicket, todayStr)).toBe(true);

        // Manager approves ticket via API -> sets reviewed_at = NOW()
        const approveRes = await req('POST', `/api/worklog/${turn4.ticketId!}/approve`, { cookie: omCookie });
        expect(approveRes.status).toBe(200);

        // Concurrent/late CAS append against approved ticket MUST update 0 rows and return false
        openTicket.mediaRefs = ['https://example.test/cas-open.jpg', 'https://example.test/cas-late.jpg'];
        openTicket.updatedAt = new Date().toISOString();
        expect(await pgDomain.appendBurstMediaAtomic(openTicket, todayStr)).toBe(false);
        const [approvedRow] = await sql`SELECT image_urls FROM buckets WHERE id = ${turn4.ticketId!}`;
        expect(approvedRow.image_urls).toBe('["https://example.test/cas-open.jpg"]');

        // 12. Manual manager site verification override (honest audit trail, never fakes GPS) + on-demand GPS check request
        const deniedOverride = await req('POST', `/api/worklog/${turn4.ticketId!}/location-override`, {
            cookie: otherOmCookie,
            body: { status: 'confirmed', note: 'Cross-tenant attempt' },
        });
        expect(deniedOverride.status).toBe(403);

        const overrideRes = await req('POST', `/api/worklog/${turn4.ticketId!}/location-override`, {
            cookie: omCookie,
            body: { status: 'confirmed', note: 'Foreman confirmed on site (basement no signal)' },
        });
        expect(overrideRes.status).toBe(200);
        expect(overrideRes.json.bucket.location_status).toBe('confirmed');
        expect(overrideRes.json.bucket.location_source).toBe('manual_override');
        expect(overrideRes.json.bucket.location_override_note).toContain('basement no signal');
        expect(overrideRes.json.bucket.location_override_by_name).toBeTruthy();

        const [manualRow] = await sql`SELECT latitude, longitude, location_source FROM buckets WHERE id = ${turn4.ticketId!}`;
        expect(manualRow.latitude).toBeNull();
        expect(manualRow.longitude).toBeNull();
        expect(manualRow.location_source).toBe('manual_override');

        // Reports summary counts manualVerified separately from directConfirmed
        const repAfterManual = await req('GET', `/api/reports/summary?startDate=${todayStr}&endDate=${todayStr}`, { cookie: omCookie });
        expect(repAfterManual.status).toBe(200);
        expect(repAfterManual.json.summary.siteChecks.manualVerified).toBeGreaterThanOrEqual(1);

        // Revert manual override back to not_confirmed
        const revertRes = await req('POST', `/api/worklog/${turn4.ticketId!}/location-override`, {
            cookie: omCookie,
            body: { status: 'not_confirmed' },
        });
        expect(revertRes.status).toBe(200);
        expect(revertRes.json.bucket.location_status).toBe('not_confirmed');
        expect(revertRes.json.bucket.location_source).toBeNull();

        // Request GPS check blocks opted-out worker (from step 8), then succeeds after re-enabling consent
        const reqBlocked = await req('POST', `/api/worklog/${turn4.ticketId!}/request-location-check`, { cookie: omCookie });
        expect(reqBlocked.status).toBe(400);

        await req('PUT', `/api/members/${gpsWorker.id}`, { cookie: omCookie, body: { locationConsent: true } });
        const reqOk = await req('POST', `/api/worklog/${turn4.ticketId!}/request-location-check`, { cookie: omCookie });
        expect(reqOk.status).toBe(200);
        expect(reqOk.json.ok).toBe(true);
        expect(reqOk.json.token).toBeTruthy();
        expect(reqOk.json.url).toContain(`/loc/${reqOk.json.token}`);
    });

    it('WhatsApp Track 1 Chat Utilities & Track 2 Foreman Site Ops end-to-end', async () => {
        // Ensure we have a foreman and a worker in this company node
        const [foremanRow] = await sql`
            INSERT INTO members (phone_number, full_name, status, company_id, role, member_kind, language_preference)
            VALUES ('+15559990001', 'Foreman Ops', 'active', ${nodeId}, 'Foreman', 'foreman', 'en')
            RETURNING id, company_id, full_name, member_kind, language_preference
        `;
        const [workerRow] = await sql`
            INSERT INTO members (phone_number, full_name, status, company_id, role, member_kind, language_preference)
            VALUES ('+15559990002', 'Diego Ops', 'active', ${nodeId}, 'Electrician', 'worker', 'en')
            RETURNING id, company_id, full_name, member_kind, language_preference
        `;

        const foreman = {
            id: Number(foremanRow.id),
            company_id: nodeId,
            full_name: 'Foreman Ops',
            member_kind: 'foreman',
            language_preference: 'en',
        };
        const worker = {
            id: Number(workerRow.id),
            company_id: nodeId,
            full_name: 'Diego Ops',
            member_kind: 'worker',
            language_preference: 'en',
        };

        // 1. Track 1: Outbound message log + quote-reply "Translate to Spanish"
        await recordOutboundMessage(sql, {
            nodeId,
            memberId: worker.id,
            providerMessageId: 'SM_PHOTO_MISMATCH_99',
            channel: 'whatsapp',
            body: '⚠️ Photo check on ticket #37: the photo may not match "Electric work".',
        });

        let capturedTranslateInput: { text: string; targetLanguage: string } | null = null;
        const translateRes = await runChatTools({
            sql,
            actor: worker,
            text: 'Translate to Spanish',
            hasMedia: false,
            replyToProviderId: 'SM_PHOTO_MISMATCH_99',
            translateFn: async (input) => {
                capturedTranslateInput = input;
                return '⚠️ Revisión de foto en ticket #37: la foto puede no coincidir con "Trabajo eléctrico".';
            },
        });
        expect(translateRes.handled).toBe(true);
        expect(translateRes.toolId).toBe('chat.translate');
        expect(translateRes.kind).toBe('translate');
        expect(capturedTranslateInput?.text).toContain('Photo check on ticket #37');
        expect(capturedTranslateInput?.targetLanguage).toBe('es');
        expect(translateRes.reply).toContain('Revisión de foto');

        // 2. Track 1: Persistent language preference switch
        const langRes = await runChatTools({
            sql,
            actor: worker,
            text: 'Speak Spanish',
            hasMedia: false,
        });
        expect(langRes.handled).toBe(true);
        expect(langRes.toolId).toBe('chat.language_preference');
        expect(langRes.kind).toBe('set_language');
        const [workerAfterLang] = await sql`SELECT language_preference FROM members WHERE id = ${worker.id}`;
        expect(workerAfterLang.language_preference).toBe('es');

        // 3. Track 1: Self-service sites, site address (with Google Maps link), and role-aware Help
        const workerHelp = await runChatTools({
            sql,
            actor: { ...worker, language_preference: 'en' },
            text: 'Help',
            hasMedia: false,
        });
        expect(workerHelp.handled).toBe(true);
        expect(workerHelp.toolId).toBe('chat.help');
        expect(workerHelp.reply).toContain('Translate');
        expect(workerHelp.reply).not.toContain('New site:');

        const foremanHelp = await runChatTools({
            sql,
            actor: foreman,
            text: 'Help',
            hasMedia: false,
        });
        expect(foremanHelp.handled).toBe(true);
        expect(foremanHelp.toolId).toBe('chat.help');
        expect(foremanHelp.reply).toContain('New site:');

        // 4. Track 2 RBAC enforced uniformly by registry: worker cannot run foreman site/crew ops
        const workerDenied = await runChatTools({
            sql,
            actor: worker,
            text: 'New site: Unauthorized Lot',
            hasMedia: false,
        });
        expect(workerDenied.handled).toBe(true);
        expect(workerDenied.toolId).toBe('foreman.site_management');
        expect(workerDenied.kind).toBe('forbidden');

        // Worker dropping a WhatsApp Location Pin gets a friendly redirect to receipt link
        const workerPin = await runChatTools({
            sql,
            actor: worker,
            text: '',
            hasMedia: false,
            location: { latitude: 30.27, longitude: -97.74 },
        });
        expect(workerPin.handled).toBe(true);
        expect(workerPin.toolId).toBe('foreman.pending_action');
        expect(workerPin.kind).toBe('worker_location_pin_hint');

        // 5. Track 2: Foreman creates a new site with geocoding, updates radius + aliases, and sets WhatsApp Location Pin
        const createSite = await runChatTools({
            sql,
            actor: foreman,
            text: 'New site: Oakridge Plaza, 1200 Main St, Austin TX',
            hasMedia: false,
            geocodeFn: async () => ({ latitude: 30.2711, longitude: -97.7437 }),
        });
        expect(createSite.handled).toBe(true);
        expect(createSite.toolId).toBe('foreman.site_management');
        expect(createSite.kind).toBe('create_site');
        expect(createSite.reply).toContain('Oakridge Plaza');
        const [oakridge] = await sql`
            SELECT id, name, address, latitude, longitude, radius, aliases, is_active
            FROM projects
            WHERE node_id = ${nodeId} AND name = 'Oakridge Plaza'
        `;
        expect(oakridge).toBeTruthy();
        expect(Number(oakridge.latitude)).toBeCloseTo(30.2711, 4);
        expect(oakridge.address).toContain('1200 Main St');

        // Track 1: Address lookup on newly created site returns street + Google Maps link
        const addrRes = await runChatTools({
            sql,
            actor: { ...worker, language_preference: 'en' },
            text: 'Address for Oakridge',
            hasMedia: false,
        });
        expect(addrRes.handled).toBe(true);
        expect(addrRes.toolId).toBe('chat.site_directory');
        expect(addrRes.reply).toContain('1200 Main St');
        expect(addrRes.reply).toContain('maps.google.com');

        // Update geofence radius & add aliases
        const radiusRes = await runChatTools({
            sql,
            actor: foreman,
            text: 'Set Oakridge radius 400m',
            hasMedia: false,
        });
        expect(radiusRes.handled).toBe(true);
        expect(radiusRes.toolId).toBe('foreman.site_management');
        expect(radiusRes.kind).toBe('update_site_radius');

        const aliasRes = await runChatTools({
            sql,
            actor: foreman,
            text: 'Add alias for Oakridge: oak, plaza',
            hasMedia: false,
        });
        expect(aliasRes.handled).toBe(true);
        expect(aliasRes.kind).toBe('add_site_aliases');

        // Arm WhatsApp Location Pin then drop pin via registry
        const armPin = await runChatTools({
            sql,
            actor: foreman,
            text: 'Set pin for Oakridge',
            hasMedia: false,
        });
        expect(armPin.handled).toBe(true);
        expect(armPin.kind).toBe('arm_site_pin');

        const dropPin = await runChatTools({
            sql,
            actor: foreman,
            text: '',
            hasMedia: false,
            location: { latitude: 30.2999, longitude: -97.7555, address: '1200 Main St, Austin, TX' },
        });
        expect(dropPin.handled).toBe(true);
        expect(dropPin.toolId).toBe('foreman.pending_action');
        expect(dropPin.kind).toBe('site_pin_saved');

        const [oakridgeUpdated] = await sql`
            SELECT latitude, longitude, radius, aliases FROM projects WHERE id = ${oakridge.id}
        `;
        expect(Number(oakridgeUpdated.latitude)).toBeCloseTo(30.2999, 4);
        expect(Number(oakridgeUpdated.radius)).toBe(400);
        expect(oakridgeUpdated.aliases).toContain('oak');
        expect(oakridgeUpdated.aliases).toContain('plaza');

        // 6. Track 2: Move worker to Oakridge -> updates temporary site context, clears last_site_check_project_id
        await sql`
            UPDATE members
            SET last_site_check_project_id = ${oakridge.id}
            WHERE id = ${worker.id}
        `;
        const moveRes = await runChatTools({
            sql,
            actor: foreman,
            text: 'Move Diego Ops to Oakridge',
            hasMedia: false,
        });
        expect(moveRes.handled).toBe(true);
        expect(moveRes.toolId).toBe('foreman.crew_roster');
        expect(moveRes.kind).toBe('move_worker');
        const [movedWorker] = await sql`
            SELECT assigned_project_id, last_confirmed_project_id, last_site_check_project_id
            FROM members WHERE id = ${worker.id}
        `;
        expect(movedWorker.assigned_project_id).toBeNull();
        expect(Number(movedWorker.last_confirmed_project_id)).toBe(Number(oakridge.id));
        expect(movedWorker.last_site_check_project_id).toBeNull();

        // 7. Track 2 Destructive safeguard: Remove worker -> NO cancels, then YES deactivates
        const removePrompt1 = await runChatTools({
            sql,
            actor: foreman,
            text: 'Remove Diego Ops',
            hasMedia: false,
        });
        expect(removePrompt1.handled).toBe(true);
        expect(removePrompt1.toolId).toBe('foreman.crew_roster');
        expect(removePrompt1.kind).toBe('confirm_deactivate_worker');
        expect(removePrompt1.reply).toContain('YES');

        const cancelRemove = await runChatTools({
            sql,
            actor: foreman,
            text: 'NO',
            hasMedia: false,
        });
        expect(cancelRemove.handled).toBe(true);
        expect(cancelRemove.toolId).toBe('foreman.pending_action');
        expect(cancelRemove.kind).toBe('confirm_cancelled');
        const [stillActive] = await sql`SELECT status FROM members WHERE id = ${worker.id}`;
        expect(stillActive.status).toBe('active');

        const removePrompt2 = await runChatTools({
            sql,
            actor: foreman,
            text: 'Remove Diego Ops',
            hasMedia: false,
        });
        expect(removePrompt2.kind).toBe('confirm_deactivate_worker');

        const confirmRemove = await runChatTools({
            sql,
            actor: foreman,
            text: 'YES',
            hasMedia: false,
        });
        expect(confirmRemove.handled).toBe(true);
        expect(confirmRemove.kind).toBe('deactivate_worker_confirmed');
        const [nowInactive] = await sql`SELECT status FROM members WHERE id = ${worker.id}`;
        expect(nowInactive.status).toBe('inactive');

        // 8. Track 2 Destructive safeguard: Close site -> YES sets is_active = false
        const closePrompt = await runChatTools({
            sql,
            actor: foreman,
            text: 'Close site Oakridge Plaza',
            hasMedia: false,
        });
        expect(closePrompt.handled).toBe(true);
        expect(closePrompt.toolId).toBe('foreman.site_management');
        expect(closePrompt.kind).toBe('confirm_close_site');

        const confirmClose = await runChatTools({
            sql,
            actor: foreman,
            text: 'YES',
            hasMedia: false,
        });
        expect(confirmClose.handled).toBe(true);
        expect(confirmClose.kind).toBe('close_site_confirmed');
        const [closedSite] = await sql`SELECT is_active FROM projects WHERE id = ${oakridge.id}`;
        expect(closedSite.is_active).toBe(false);

        // 9. Web Chat Bar (POST /api/dispatcher/chat) shares the exact same Chat Tools registry
        const webHelpRes = await req('POST', '/api/dispatcher/chat', {
            cookie: omCookie,
            body: { text: 'My sites' },
        });
        expect(webHelpRes.status).toBe(200);
        expect(webHelpRes.json.ok).toBe(true);
        expect(webHelpRes.json.decidedBy).toBe('chat.site_directory');

        // Flat SMB model: every Field Lead sees all active company sites without a foreman_id wall
        expect(webHelpRes.json.reply).toContain('Downtown Hub');
        expect(webHelpRes.json.reply).toContain('Site Alpha GPS');
        const [alpha] = await sql`SELECT id FROM projects WHERE node_id = ${nodeId} AND name = 'Site Alpha GPS'`;
        const [hub] = await sql`SELECT id, foreman_id FROM projects WHERE node_id = ${nodeId} AND name = 'Downtown Hub'`;
        const assign = (id: number, foremanId: number | null, previousForemanId: number | null = null, cookie = omCookie) =>
            req('PUT', `/api/projects/${id}/foreman`, { cookie, body: { foremanId, previousForemanId } });
        expect((await assign(alpha.id, hub.foreman_id, null, otherOmCookie)).status).toBe(409);
        expect((await assign(alpha.id, hub.foreman_id)).status).toBe(200);
        expect((await assign(alpha.id, foreman.id)).status).toBe(409);
        const webAddCrewRes = await req('POST', '/api/dispatcher/chat', {
            cookie: omCookie,
            body: { text: 'Add Juan Perez +12025550199 to Site Alpha GPS' },
        });
        expect(webAddCrewRes.status).toBe(200);
        expect(webAddCrewRes.json.ok).toBe(true);
        expect(webAddCrewRes.json.decidedBy).toBe('foreman.crew_onboarding');
        expect(webAddCrewRes.json.reply).toContain('Added Juan Perez to Site Alpha GPS');
        const [addedJuan] = await sql`
            SELECT id, full_name, status, member_kind, assigned_project_id, foreman_member_id FROM members WHERE phone_number = '+12025550199'
        `;
        expect(addedJuan).toBeTruthy();
        expect(addedJuan.full_name).toBe('Juan Perez');
        expect(addedJuan.status).toBe('active');
        expect(addedJuan.assigned_project_id).toBeNull();
        expect(addedJuan.foreman_member_id).toBeNull();
        expect((await assign(alpha.id, addedJuan.id, hub.foreman_id)).status).toBe(409);
        const sitesForJuan = async () => {
            const list = await req('GET', '/api/projects?limit=100', { cookie: omCookie });
            return list.json.projects.filter((site: any) =>
                site.crew_today?.some((person: any) => person.id === addedJuan.id)).map((site: any) => site.id);
        };
        expect(await sitesForJuan()).toEqual([alpha.id]);
        await sql`INSERT INTO buckets (node_id, member_id, project_id, source, from_phone)
            VALUES (${nodeId}, ${addedJuan.id}, ${hub.id}, 'sms', '+12025550199')`;
        expect(await sitesForJuan()).toEqual([hub.id]);
        const directory = await req('GET', '/api/members?limit=100', { cookie: omCookie });
        expect(directory.json.members.find((m: any) => m.id === addedJuan.id).last_site).toBe('Downtown Hub');
        expect(directory.json.members.find((m: any) => m.id === hub.foreman_id).managed_sites)
            .toEqual(expect.arrayContaining(['Downtown Hub', 'Site Alpha GPS']));
        expect((await assign(alpha.id, null, hub.foreman_id)).status).toBe(200);
        expect((await assign(alpha.id, foreman.id)).status).toBe(200);
        await sql`UPDATE members SET member_kind = 'worker' WHERE id = ${foreman.id}`;
        expect((await sql`SELECT foreman_id FROM projects WHERE id = ${alpha.id}`)[0].foreman_id).toBeNull();

        // Flat SMB model: an Office user (Boss / delegated Office Manager) on a company with ZERO
        // promoted Field Leads can still use the Web Chat Bar immediately on Day 1!
        const day1Msgs = await req('GET', '/api/dispatcher/messages', { cookie: otherOmCookie });
        expect(day1Msgs.status).toBe(200);
        expect(day1Msgs.json.foreman).toBeTruthy();
        const day1Chat = await req('POST', '/api/dispatcher/chat', {
            cookie: otherOmCookie,
            body: { text: 'New site: North Yard, 100 Oak St' },
        });
        expect(day1Chat.status).toBe(200);
        expect(day1Chat.json.ok).toBe(true);
        expect(day1Chat.json.decidedBy).toBe('foreman.site_management');
        expect(day1Chat.json.reply).toContain('North Yard');
    });

    it('Chat Context Window Dial, Working-Memory Packet, Ticket Translation, and Unified LLM Tool Router end-to-end', async () => {
        // 1. Configure context window dial via PUT /api/nodes/:id (and verify clamping)
        const clampHighRes = await req('PUT', `/api/nodes/${nodeId}`, {
            cookie: suCookie,
            body: { name: 'Apex Builders', chatContextMessages: 99 },
        });
        expect(clampHighRes.status).toBe(200);
        expect(clampHighRes.json.node.chat_context_messages).toBe(30);

        const setZeroRes = await req('PUT', `/api/nodes/${nodeId}`, {
            cookie: suCookie,
            body: { name: 'Apex Builders', chatContextMessages: 0 },
        });
        expect(setZeroRes.status).toBe(200);
        expect(setZeroRes.json.node.chat_context_messages).toBe(0);

        // Create a dedicated worker and a Spanish voice-note ticket
        const [esWorkerRow] = await sql`
            INSERT INTO members (phone_number, full_name, status, company_id, role, member_kind, language_preference)
            VALUES ('+15558880011', 'Mateo Context', 'active', ${nodeId}, 'Electrician', 'worker', 'en')
            RETURNING id, company_id, full_name, phone_number, member_kind, language_preference
        `;
        const esWorker = {
            id: Number(esWorkerRow.id),
            company_id: nodeId,
            full_name: 'Mateo Context',
            phone_number: '+15558880011',
            member_kind: 'worker',
            language_preference: 'en',
        };
        const [siteRow] = await sql`
            SELECT id, name FROM projects WHERE node_id = ${nodeId} AND is_active IS TRUE AND is_inbox IS NOT TRUE LIMIT 1
        `;
        const [esBucket] = await sql`
            INSERT INTO buckets (
                member_id, node_id, project_id, source, from_phone, raw_text, summary,
                hours, status, lifecycle_state
            ) VALUES (
                ${esWorker.id}, ${nodeId}, ${siteRow.id}, 'whatsapp', ${esWorker.phone_number},
                '4 horas instalando cableado eléctrico en el segundo piso',
                'Instalando cableado eléctrico en el segundo piso',
                4.0, 'submitted', 'ACTIVE_TODAY'
            ) RETURNING id
        `;
        const ticketId = Number(esBucket.id);

        // 2. Record 4 conversation turns and verify dial = 0 vs dial = 2
        await recordConversationTurn(sql, { nodeId, memberId: esWorker.id, role: 'user', text: 'Turn 1: hello' });
        await recordConversationTurn(sql, { nodeId, memberId: esWorker.id, role: 'assistant', text: 'Turn 2: hi there' });
        await recordConversationTurn(sql, { nodeId, memberId: esWorker.id, role: 'user', text: '[voice] 4 horas instalando cableado eléctrico' });
        await recordConversationTurn(sql, { nodeId, memberId: esWorker.id, role: 'assistant', text: `Got it. 4h on ticket #${ticketId} · ${siteRow.name}.` });

        const statelessPacket = await buildWorkingMemoryPacket(sql, esWorker);
        expect(statelessPacket.contextLimit).toBe(0);
        expect(statelessPacket.recentTurns).toHaveLength(0);
        expect(statelessPacket.recentTickets.some((t) => t.id === ticketId)).toBe(true);

        const setDial2Res = await req('PUT', `/api/nodes/${nodeId}`, {
            cookie: suCookie,
            body: { name: 'Apex Builders', chatContextMessages: 2 },
        });
        expect(setDial2Res.status).toBe(200);
        expect(setDial2Res.json.node.chat_context_messages).toBe(2);

        const dial2Packet = await buildWorkingMemoryPacket(sql, esWorker);
        expect(dial2Packet.contextLimit).toBe(2);
        expect(dial2Packet.recentTurns).toHaveLength(2);
        expect(dial2Packet.recentTurns[0].text).toContain('cableado');
        expect(dial2Packet.recentTurns[1].text).toContain(`#${ticketId}`);

        // 3. Screenshot regression: non-detail question/command mentioning #id MUST NOT corrupt the ticket!
        const nonDetailCrewTurn = await handleCrewWebhookTurn({
            sql,
            member: esWorker,
            text: `why was #${ticketId} flagged?`,
            messageSid: 'SM_NON_DETAIL_GUARD_1',
        });
        expect(nonDetailCrewTurn.handled).toBe(false);
        const [untouchedBucket] = await sql`SELECT raw_text, summary FROM buckets WHERE id = ${ticketId}`;
        expect(untouchedBucket.raw_text).not.toContain('why was');
        expect(untouchedBucket.summary).not.toContain('why was');

        // 4. Screenshot regression: "translate #<id> to english" translates actual ticket text without corrupting ticket
        const ticketTranslateRes = await runChatTools({
            sql,
            actor: esWorker,
            text: `translate #${ticketId} to english`,
            hasMedia: false,
            translateFn: async ({ text, targetLanguage }) => {
                expect(text).toContain('cableado eléctrico');
                expect(targetLanguage).toBe('en');
                return '4 hours installing electrical wiring on the second floor';
            },
        });
        expect(ticketTranslateRes.handled).toBe(true);
        expect(ticketTranslateRes.toolId).toBe('chat.translate');
        expect(ticketTranslateRes.kind).toBe('translate_ticket');
        expect(ticketTranslateRes.reply).toContain('4 hours installing electrical wiring');

        // 5. Tier 2 Unified Context-Aware LLM Tool Router:
        //    - Passes exact dialed history (2 messages) + working-memory system prompt
        //    - Exposes only worker tools to a worker
        //    - Executes translate_ticket(save_to_ticket=true) cleanly
        let capturedHistoryCount = -1;
        let capturedToolNames: string[] = [];
        const smartRes = await runSmartChatRouter(
            {
                sql,
                actor: esWorker,
                text: `please put ticket #${ticketId} in english and save it`,
                hasMedia: false,
                translateFn: async () => 'Installing electrical wiring on the second floor',
            },
            {
                complete: async ({ messages, tools }) => {
                    capturedHistoryCount = messages.length - 2;
                    capturedToolNames = tools.map((t) => t.function.name);
                    return {
                        content: null,
                        toolCalls: [{
                            id: 'call_translate_1',
                            name: 'translate_ticket',
                            arguments: { ticket_id: ticketId, target_language: 'en', save_to_ticket: true },
                        }],
                    };
                },
            },
        );
        expect(capturedHistoryCount).toBe(2);
        expect(capturedToolNames).toContain('translate_ticket');
        expect(capturedToolNames).not.toContain('create_site');
        expect(smartRes.handled).toBe(true);
        expect(smartRes.toolId).toBe('chat.smart_router:translate_ticket');
        expect(smartRes.reply).toContain('Installing electrical wiring on the second floor');
        const [savedBucket] = await sql`SELECT summary FROM buckets WHERE id = ${ticketId}`;
        expect(savedBucket.summary).toBe('Installing electrical wiring on the second floor');

        // Restore node dial to default 8
        await req('PUT', `/api/nodes/${nodeId}`, {
            cookie: suCookie,
            body: { name: 'Apex Builders', chatContextMessages: 8 },
        });
    });

    describe('GA Legal & Compliance E2E', () => {
        it('GET /api/legal/current returns public version metadata', async () => {
            const res = await req('GET', '/api/legal/current');
            expect(res.status).toBe(200);
            expect(res.json.termsVersion).toBe('2026-12-v1');
            expect(res.json.privacyVersion).toBe('2026-12-v1');
            expect(res.json.licenseVersion).toBe('2026-12-v1');
            expect(res.json.effectiveDate).toBeTruthy();
        });

        it('Web auth flow enforces Terms gate, rejects outdated version, records audit trail, and exposes status on /api/users', async () => {
            const createdUser = await createUser(sql, {
                email: 'legal-om@apex.test',
                password: 'LegalPassword123!',
                role: 'OM',
                nodeId,
                fullName: 'Legal Compliance OM',
            });

            const loginRes = await req('POST', '/api/auth/login', {
                body: { email: 'legal-om@apex.test', password: 'LegalPassword123!' },
            });
            expect(loginRes.status).toBe(200);
            expect(loginRes.json.user.requiresTermsAcceptance).toBe(true);
            expect(loginRes.json.user.termsVersion).toBeNull();
            expect(loginRes.json.user.termsAcceptedAt).toBeNull();
            const legalOmCookie = extractSessionCookie(loginRes.res);

            const sessionBefore = await req('GET', '/api/auth/session', { cookie: legalOmCookie });
            expect(sessionBefore.status).toBe(200);
            expect(sessionBefore.json.user.requiresTermsAcceptance).toBe(true);

            const outdatedRes = await req('POST', '/api/auth/accept-terms', {
                cookie: legalOmCookie,
                body: { termsVersion: '2025-01-v1', privacyVersion: '2025-01-v1' },
            });
            expect(outdatedRes.status).toBe(400);

            const acceptRes = await req('POST', '/api/auth/accept-terms', {
                cookie: legalOmCookie,
                body: { termsVersion: '2026-12-v1', privacyVersion: '2026-12-v1' },
            });
            expect(acceptRes.status).toBe(200);
            expect(acceptRes.json.success).toBe(true);
            expect(acceptRes.json.user.termsVersion).toBe('2026-12-v1');
            expect(acceptRes.json.user.requiresTermsAcceptance).toBe(false);
            expect(acceptRes.json.user.termsAcceptedAt).toBeTruthy();

            const [userRow] = await sql`
                SELECT terms_version, terms_accepted_at
                FROM users
                WHERE id = ${createdUser.id}
            `;
            expect(userRow.terms_version).toBe('2026-12-v1');
            expect(userRow.terms_accepted_at).toBeTruthy();

            const auditRows = await sql`
                SELECT actor_type, actor_id, node_id, terms_version, privacy_version, channel
                FROM legal_acceptances
                WHERE actor_type = 'user' AND actor_id = ${createdUser.id}
            `;
            expect(auditRows).toHaveLength(1);
            expect(auditRows[0]).toMatchObject({
                actor_type: 'user',
                actor_id: createdUser.id,
                node_id: nodeId,
                terms_version: '2026-12-v1',
                privacy_version: '2026-12-v1',
                channel: 'web_gate',
            });

            const sessionAfter = await req('GET', '/api/auth/session', { cookie: legalOmCookie });
            expect(sessionAfter.status).toBe(200);
            expect(sessionAfter.json.user.requiresTermsAcceptance).toBe(false);
            expect(sessionAfter.json.user.termsVersion).toBe('2026-12-v1');

            const usersListRes = await req('GET', '/api/users', { cookie: suCookie });
            expect(usersListRes.status).toBe(200);
            const listedUser = usersListRes.json.users.find((u: any) => u.id === createdUser.id);
            expect(listedUser).toBeTruthy();
            expect(listedUser.termsVersion).toBe('2026-12-v1');
            expect(listedUser.termsAcceptedAt).toBeTruthy();
        });

        it('WhatsApp Admin Invite flow records Terms acceptance when pending member replies YES', async () => {
            const inviteRes = await req('POST', '/api/members', {
                cookie: omCookie,
                body: {
                    phoneNumber: '+15553330001',
                    fullName: 'Invited Legal Worker',
                    role: 'Carpenter',
                    language: 'en',
                },
            });
            expect(inviteRes.status).toBe(200);
            const invitedMemberId = Number(inviteRes.json.member.id);
            expect(inviteRes.json.member.status).toBe('pending');

            const yesRes = await app.request('/twhook', {
                method: 'POST',
                body: new URLSearchParams({
                    From: 'whatsapp:+15553330001',
                    Body: 'YES',
                    NumMedia: '0',
                    MessageSid: 'SM_LEGAL_INVITE_YES_1',
                }),
            });
            expect(yesRes.status).toBe(200);
            const yesTwiml = await yesRes.text();
            expect(yesTwiml).toContain('Welcome');

            const [memberRow] = await sql`
                SELECT status, company_id, terms_version, terms_accepted_channel, terms_accepted_at
                FROM members
                WHERE id = ${invitedMemberId}
            `;
            expect(memberRow.status).toBe('active');
            expect(memberRow.company_id).toBe(nodeId);
            expect(memberRow.terms_version).toBe('2026-12-v1');
            expect(memberRow.terms_accepted_channel).toBe('whatsapp');
            expect(memberRow.terms_accepted_at).toBeTruthy();

            const auditRows = await sql`
                SELECT actor_type, actor_id, node_id, terms_version, channel, provider_message_id
                FROM legal_acceptances
                WHERE actor_type = 'member' AND actor_id = ${invitedMemberId}
            `;
            expect(auditRows).toHaveLength(1);
            expect(auditRows[0]).toMatchObject({
                actor_type: 'member',
                actor_id: invitedMemberId,
                node_id: nodeId,
                terms_version: '2026-12-v1',
                channel: 'whatsapp',
                provider_message_id: 'SM_LEGAL_INVITE_YES_1',
            });
        });

        it('WhatsApp First-Message Terms Gate blocks unaccepted work logs, allows TERMS, records ACEPTAR, then creates bucket', async () => {
            const [gateWorker] = await sql`
                INSERT INTO members (
                    phone_number, full_name, status, company_id, role, member_kind, language_preference
                )
                VALUES (
                    '+15553330002', 'Gate Legal Worker', 'active', ${nodeId}, 'Electrician', 'worker', 'en'
                )
                RETURNING id
            `;
            const gateWorkerId = Number(gateWorker.id);

            const sendWa = async (Body: string, MessageSid: string) => {
                const res = await app.request('/twhook', {
                    method: 'POST',
                    body: new URLSearchParams({
                        From: 'whatsapp:+15553330002',
                        Body,
                        NumMedia: '0',
                        MessageSid,
                    }),
                });
                expect(res.status).toBe(200);
                return res.text();
            };

            const blockedReply = await sendWa('4 hours electrical', 'SM_LEGAL_GATE_1');
            expect(blockedReply).toContain('Before logging work');
            expect(blockedReply).toContain('/legal/terms');
            expect(blockedReply).toContain('/legal/privacy');
            expect(blockedReply).toContain('ACCEPT');
            expect(blockedReply).toContain('ACEPTAR');
            expect(await sql`SELECT id FROM buckets WHERE member_id = ${gateWorkerId}`).toHaveLength(0);

            const termsReply = await sendWa('TERMS', 'SM_LEGAL_TERMS_2');
            expect(termsReply).toContain('/legal/terms');
            expect(termsReply).toContain('/legal/privacy');
            expect(termsReply).toContain('/legal/license');
            expect(termsReply).toContain('Pending acceptance');
            expect(await sql`SELECT id FROM buckets WHERE member_id = ${gateWorkerId}`).toHaveLength(0);

            const acceptReply = await sendWa('ACEPTAR', 'SM_LEGAL_ACEPTAR_3');
            expect(acceptReply).toContain('Terms accepted');

            const [acceptedMember] = await sql`
                SELECT terms_version, terms_accepted_channel, terms_accepted_at
                FROM members
                WHERE id = ${gateWorkerId}
            `;
            expect(acceptedMember.terms_version).toBe('2026-12-v1');
            expect(acceptedMember.terms_accepted_channel).toBe('whatsapp');
            expect(acceptedMember.terms_accepted_at).toBeTruthy();

            const auditRows = await sql`
                SELECT actor_type, actor_id, terms_version, channel, provider_message_id
                FROM legal_acceptances
                WHERE actor_type = 'member' AND actor_id = ${gateWorkerId}
            `;
            expect(auditRows).toHaveLength(1);
            expect(auditRows[0]).toMatchObject({
                actor_type: 'member',
                actor_id: gateWorkerId,
                terms_version: '2026-12-v1',
                channel: 'whatsapp',
                provider_message_id: 'SM_LEGAL_ACEPTAR_3',
            });

            const workReply = await sendWa('4 hours electrical', 'SM_LEGAL_WORK_4');
            expect(workReply).not.toContain('Before logging work');
            const createdBuckets = await sql`
                SELECT id, raw_text
                FROM buckets
                WHERE member_id = ${gateWorkerId}
            `;
            expect(createdBuckets).toHaveLength(1);
            expect(createdBuckets[0].raw_text).toContain('4 hours electrical');
        });

        it('Dispatcher Web Chat Bar responds to TERMS via chat.legal_info with legal URLs', async () => {
            const chatRes = await req('POST', '/api/dispatcher/chat', {
                cookie: omCookie,
                body: { text: 'TERMS' },
            });
            expect(chatRes.status).toBe(200);
            expect(chatRes.json.ok).toBe(true);
            expect(chatRes.json.decidedBy).toBe('chat.legal_info');
            expect(chatRes.json.reply).toContain('/legal/terms');
            expect(chatRes.json.reply).toContain('/legal/privacy');
            expect(chatRes.json.reply).toContain('/legal/license');
        });
    });

    describe('Fluid Goal Linking — Site Goals CRUD, Auto-Linking & UNDO Rollback', () => {
        it('creates compound site asks, auto-links crew WhatsApp updates, supports manual override, and reverts on UNDO', async () => {
            const projectsRes = await req('GET', '/api/projects?limit=20', { cookie: omCookie });
            expect(projectsRes.status).toBe(200);
            const alphaProject = projectsRes.json.projects.find((p: any) => /alpha/i.test(p.name))
                ?? projectsRes.json.projects[0];
            const project1Id = Number(alphaProject.id);

            // 1. Boss/OM creates compound asks via POST /api/site-goals
            const createRes = await req('POST', '/api/site-goals', {
                cookie: omCookie,
                body: {
                    projectId: project1Id,
                    title: 'Dig the north trench and fix the back gate',
                    horizon: 'today',
                },
            });
            expect(createRes.status).toBe(201);
            expect(createRes.json.goals).toHaveLength(2);
            const trenchGoal = createRes.json.goals.find((g: any) => /trench/i.test(g.title));
            const gateGoal = createRes.json.goals.find((g: any) => /gate/i.test(g.title));
            expect(trenchGoal).toBeTruthy();
            expect(gateGoal).toBeTruthy();

            // 2. Crew sends a natural WhatsApp update (no goal IDs!) finishing the back gate
            const waPhone = '+15557770042';
            await sql`
                INSERT INTO members (company_id, phone_number, full_name, status, member_kind, language_preference, terms_accepted_at, terms_version)
                VALUES (${nodeId}, ${waPhone}, 'Carlos Gate', 'active', 'worker', 'en', NOW(), '2026-12-v1')
                ON CONFLICT (phone_number) DO UPDATE
                SET company_id = ${nodeId}, status = 'active', terms_accepted_at = NOW(), terms_version = '2026-12-v1'
            `;

            const sendWa = async (bodyText: string, sid: string) => {
                const res = await app.request('/twhook', {
                    method: 'POST',
                    body: new URLSearchParams({
                        From: `whatsapp:${waPhone}`,
                        Body: bodyText,
                        MessageSid: sid,
                        NumMedia: '0',
                    }),
                });
                expect(res.status).toBe(200);
                return res.text();
            };

            const twiml1 = await sendWa(`2h finished fixing the back gate at ${alphaProject.name}, latches fine now`, 'SM_GOAL_GATE_1');
            expect(twiml1).toContain('Fix the back gate');

            const myHoursReply = await sendWa('My hours', 'SM_MY_HOURS_1');
            expect(myHoursReply).toContain('2 hours');

            const myTicketsReply = await sendWa('My tickets', 'SM_MY_TICKETS_1');
            expect(myTicketsReply).toContain('Your tickets today');

            // Verify gate goal flipped to completed and rolled up 2h
            const listAfter = await req('GET', `/api/site-goals?projectId=${project1Id}&includeCompleted=true`, { cookie: omCookie });
            expect(listAfter.status).toBe(200);
            const updatedGate = listAfter.json.goals.find((g: any) => g.id === gateGoal.id);
            expect(updatedGate.status).toBe('completed');
            expect(updatedGate.total_hours).toBe(2);
            expect(updatedGate.ticket_count).toBe(1);

            // 3. Crew replies UNDO -> ticket reverts AND gate goal rolls back to open!
            const undoReply = await sendWa('UNDO', 'SM_GOAL_UNDO_2');
            expect(undoReply).toContain('Undone');

            const listAfterUndo = await req('GET', `/api/site-goals?projectId=${project1Id}&includeCompleted=true`, { cookie: omCookie });
            const revertedGate = listAfterUndo.json.goals.find((g: any) => g.id === gateGoal.id);
            expect(revertedGate.status).toBe('open');

            // 4. Manual Office override on a ticket via PUT /api/worklog/:id
            const [manualTicket] = await sql`
                SELECT id FROM buckets WHERE node_id = ${nodeId} AND project_id = ${project1Id} ORDER BY id DESC LIMIT 1
            `;
            const overrideRes = await req('PUT', `/api/worklog/${manualTicket.id}`, {
                cookie: omCookie,
                body: { goalId: trenchGoal.id, goalSignal: 'progress' },
            });
            expect(overrideRes.status).toBe(200);

            const worklogCheck = await req('GET', `/api/worklog?goalId=${trenchGoal.id}`, { cookie: omCookie });
            expect(worklogCheck.status).toBe(200);
            expect(worklogCheck.json.buckets.some((b: any) => b.id === manualTicket.id && b.goal_id === trenchGoal.id)).toBe(true);

            // 5. Tenant isolation: another company's OM cannot PATCH our site goal
            const crossRes = await req('PATCH', `/api/site-goals/${trenchGoal.id}`, {
                cookie: otherOmCookie,
                body: { status: 'completed' },
            });
            expect(crossRes.status).toBe(404);
        });
    });

    describe('Operational Memory Phase 1 (0018 schema, graph, revisions, risk & timezones)', () => {
        it('supports living plan graph linking, cycle rejection, revisions, risk propagation, followups, and signup timezone', async () => {
            // 1. Signup auto-stores browser IANA timezone on the new company node
            const signupRes = await req('POST', '/api/auth/signup', {
                body: {
                    companyName: 'Hillsdale Electrical Co',
                    fullName: 'Jose Martinez',
                    email: 'jose@hillsdale-test.example',
                    password: 'Password123!',
                    acceptTerms: true,
                    timezone: 'America/Los_Angeles',
                },
            });
            expect(signupRes.status).toBe(201);
            const omNodeId = signupRes.json.user.nodeId as number;
            const [nodeRow] = await sql<{ timezone: string }[]>`
                SELECT timezone FROM nodes WHERE id = ${omNodeId}
            `;
            expect(nodeRow.timezone).toBe('America/Los_Angeles');

            // Create a project for the living plan graph
            const [proj] = await sql<{ id: number }[]>`
                INSERT INTO projects (node_id, name, is_inbox, is_active)
                VALUES (${omNodeId}, 'Hillsdale Mall', false, true)
                RETURNING id
            `;

            // 2. Create monthly objective, weekly milestone, and child assignment
            const rootRes = await createSiteGoals(sql, {
                nodeId: omNodeId,
                projectId: proj.id,
                titles: ['Complete electrical'],
                horizon: 'custom',
                targetWindowStart: '2026-12-01',
                targetWindowEnd: '2026-12-31',
                targetLabel: 'Month-end',
                commitmentState: 'planned',
            });
            const rootGoal = rootRes.created[0];

            const floorRes = await createSiteGoals(sql, {
                nodeId: omNodeId,
                projectId: proj.id,
                titles: ['Second floor electrical'],
                horizon: 'week',
                parentGoalId: rootGoal.id,
                targetWindowEnd: '2026-12-25',
                targetLabel: 'This week',
            });
            const floorGoal = floorRes.created[0];

            const panelRes = await createSiteGoals(sql, {
                nodeId: omNodeId,
                projectId: proj.id,
                titles: ['Panel installation'],
                horizon: 'today',
                parentGoalId: floorGoal.id,
                targetDate: '2026-12-24',
            });
            const panelGoal = panelRes.created[0];

            // 3. Reject cycle (linking root under its descendant)
            await expect(
                linkSiteGoalParent(sql, {
                    nodeId: omNodeId,
                    goalId: rootGoal.id,
                    parentGoalId: panelGoal.id,
                }),
            ).rejects.toThrow(/cycle/i);

            // 4. Revise deadline & verify revision audit row
            await reviseSiteGoalDeadline(sql, {
                nodeId: omNodeId,
                goalId: floorGoal.id,
                targetWindowEnd: '2026-12-29',
                targetLabel: 'Next Tuesday',
                reason: 'Push second floor to next Tuesday',
            });
            const revisions = await listSiteGoalRevisions(sql, omNodeId, floorGoal.id);
            expect(revisions.some((r) => r.field_changed === 'target_window' && r.reason === 'Push second floor to next Tuesday')).toBe(true);

            // 5. Flag extra scope as CO candidate
            const coRes = await createSiteGoals(sql, {
                nodeId: omNodeId,
                projectId: proj.id,
                titles: ['12 additional outlets'],
                parentGoalId: floorGoal.id,
                commitmentState: 'thought',
            });
            const flagged = await flagSiteGoalScopeChange(sql, {
                nodeId: omNodeId,
                goalId: coRes.created[0].id,
                scopeKind: 'change_order_candidate',
                reason: 'GC wants another 12 outlets',
            });
            expect(flagged.scope_kind).toBe('change_order_candidate');

            // 6. Blocker propagates at_risk up to parent milestone and root objective
            await sql`
                UPDATE site_goals
                SET status = 'blocked', blocker_note = 'awaiting panel delivery'
                WHERE id = ${panelGoal.id}
            `;
            await propagateMilestoneRisk(sql, omNodeId, floorGoal.id);
            const [updatedFloor] = await sql<{ risk_level: string; risk_reason: string | null }[]>`
                SELECT risk_level, risk_reason FROM site_goals WHERE id = ${floorGoal.id}
            `;
            const [updatedRoot] = await sql<{ risk_level: string }[]>`
                SELECT risk_level FROM site_goals WHERE id = ${rootGoal.id}
            `;
            expect(updatedFloor.risk_level).toBe('at_risk');
            expect(updatedFloor.risk_reason).toContain('awaiting panel delivery');
            expect(updatedRoot.risk_level).toBe('at_risk');

            // 7. Schedule and list follow-ups
            await scheduleSiteFollowup(sql, {
                nodeId: omNodeId,
                projectId: proj.id,
                goalId: panelGoal.id,
                actionKind: 'confirm_delivery',
                promptText: 'Check if the panel arrived on site',
                dueAt: '2026-12-24T15:30:00.000Z',
            });
            const followups = await listSiteFollowups(sql, omNodeId, { projectId: proj.id, status: 'scheduled' });
            expect(followups).toHaveLength(1);
            expect(followups[0].action_kind).toBe('confirm_delivery');
        });
    });

    describe('Operational Memory Phase 2–4 E2E (Hillsdale Multi-Day Replay & Multi-TZ Recap Cron)', () => {
        it('replays Mon–Fri Hillsdale, confirm-before-send, follow-ups, multi-TZ EOD recap idempotency, and zero fake hours', async () => {
            const storage = new PostgresHarnessStorage(sql);

            const [eastNode] = await sql<{ id: number }[]>`
                INSERT INTO nodes (name, timezone) VALUES ('Hillsdale East', 'America/New_York') RETURNING id
            `;
            const [pacificNode] = await sql<{ id: number }[]>`
                INSERT INTO nodes (name, timezone) VALUES ('Coastal Pacific', 'America/Los_Angeles') RETURNING id
            `;
            const [hillsdale] = await sql<{ id: number }[]>`
                INSERT INTO projects (node_id, name, is_inbox, is_active) VALUES (${eastNode.id}, 'Hillsdale Mall', false, true) RETURNING id
            `;
            const [jose] = await sql<{ id: number; company_id: number; full_name: string | null; phone_number: string; language_preference: string | null }[]>`
                INSERT INTO members (company_id, full_name, phone_number, member_kind, status, language_preference, timezone, recap_enabled, recap_time_local, next_recap_at)
                VALUES (${eastNode.id}, 'Jose Martinez', '+15557770001', 'foreman', 'active', 'en', 'America/New_York', true, '17:00', '2026-12-24T22:00:00.000Z')
                RETURNING id, company_id, full_name, phone_number, language_preference
            `;
            const [pacificForeman] = await sql<{ id: number }[]>`
                INSERT INTO members (company_id, full_name, phone_number, member_kind, status, language_preference, timezone, recap_enabled, recap_time_local, next_recap_at)
                VALUES (${pacificNode.id}, 'Alex Pacific', '+15557770009', 'foreman', 'active', 'en', 'America/Los_Angeles', true, '17:00', '2026-12-25T01:00:00.000Z')
                RETURNING id
            `;
            const [carlos] = await sql<{ id: number }[]>`
                INSERT INTO members (company_id, full_name, phone_number, member_kind, status, language_preference, last_inbound_at)
                VALUES (${eastNode.id}, 'Carlos Santiago', '+15557770002', 'worker', 'active', 'es', NOW())
                RETURNING id
            `;
            await sql`
                INSERT INTO members (company_id, full_name, phone_number, member_kind, status, language_preference, last_inbound_at)
                VALUES (${eastNode.id}, 'David Builder', '+15557770003', 'worker', 'active', 'en', NOW())
            `;

            const beforeBuckets = await sql`SELECT COUNT(*)::int AS c FROM buckets WHERE node_id = ${eastNode.id}`;
            expect(beforeBuckets[0].c).toBe(0);

            // Mon: Free-flowing multi-sentence capture
            const monTurn = await handleForemanTurn({
                sql,
                foreman: jose,
                text: "Need to finish all electrical at Hillsdale this month. Let's focus on the second floor this week.",
                hasMedia: false,
                now: new Date('2026-12-21T15:00:00.000Z'), // Mon 10 AM EST
                harnessStorage: storage,
            });
            expect(monTurn.handled).toBe(true);
            if (monTurn.handled) expect(monTurn.reply).toContain('Hillsdale Mall');

            // Wed: Ambient assignment -> Confirm-Before-Send (zero outbound crew message yet!)
            const wedAssign = await handleForemanTurn({
                sql,
                foreman: jose,
                text: 'Carlos needs to finish the rough-in today.',
                hasMedia: false,
                now: new Date('2026-12-23T15:00:00.000Z'), // Wed 10 AM EST
                harnessStorage: storage,
            });
            expect(wedAssign.handled).toBe(true);
            if (wedAssign.handled) expect(wedAssign.reply).toContain('Want me to tell Carlos?');

            const preConfirmRelays = await sql`
                SELECT COUNT(*)::int AS c FROM outbound_intents WHERE node_id = ${eastNode.id} AND (payload->>'recipientId')::int = ${carlos.id}
            `;
            expect(preConfirmRelays[0].c).toBe(0);

            // Wed reply: "Yes, and check on him after lunch" -> commits, relays, & schedules followup!
            const wedConfirm = await handleForemanTurn({
                sql,
                foreman: jose,
                text: 'Yes, and check on him after lunch',
                hasMedia: false,
                now: new Date('2026-12-23T15:05:00.000Z'),
                harnessStorage: storage,
            });
            expect(wedConfirm.handled).toBe(true);

            const scheduledFollowups = await listSiteFollowups(sql, eastNode.id, { status: 'scheduled' });
            expect(scheduledFollowups).toHaveLength(1);
            expect(scheduledFollowups[0].target_member_id).toBe(carlos.id);

            // Due follow-up worker runs at 1:35 PM EST (18:35Z)
            const fuResult = await processDueSiteFollowups(sql, { now: new Date('2026-12-23T18:35:00.000Z') });
            expect(fuResult.sent).toBeGreaterThanOrEqual(1);

            // Thu: Extra CO scope + mark rough-in completed + add blocked panel installation
            await handleForemanTurn({
                sql,
                foreman: jose,
                text: 'GC wants another 12 outlets.',
                hasMedia: false,
                now: new Date('2026-12-24T15:00:00.000Z'),
                harnessStorage: storage,
            });
            const [roughInGoal] = await sql<{ id: number; parent_goal_id: number | null }[]>`
                SELECT id, parent_goal_id FROM site_goals WHERE node_id = ${eastNode.id} AND assigned_member_id = ${carlos.id} LIMIT 1
            `;
            await sql`
                UPDATE site_goals SET status = 'completed', completed_at = '2026-12-24T20:00:00.000Z' WHERE id = ${roughInGoal.id}
            `;
            const [panel] = await createSiteGoals(sql, {
                nodeId: eastNode.id,
                projectId: hillsdale.id,
                titles: ['Panel installation'],
                parentGoalId: roughInGoal.parent_goal_id,
            }).then((r) => r.created);
            await sql`
                UPDATE site_goals SET status = 'blocked', blocker_note = 'awaiting delivery' WHERE id = ${panel.id}
            `;
            if (roughInGoal.parent_goal_id) {
                await propagateMilestoneRisk(sql, eastNode.id, roughInGoal.parent_goal_id);
            }

            // Thu 5:01 PM EST (22:01Z): East foreman is DUE, Pacific foreman (2:01 PM PST) is NOT due!
            const recapRun1 = await processDueForemanRecaps(sql, { now: new Date('2026-12-24T22:01:00.000Z') });
            expect(recapRun1.claimed).toBe(1);
            expect(recapRun1.enqueued).toBe(1);

            // Idempotency: second tick 1 minute later fires ZERO duplicates
            const recapRun2 = await processDueForemanRecaps(sql, { now: new Date('2026-12-24T22:02:00.000Z') });
            expect(recapRun2.claimed).toBe(0);
            expect(recapRun2.enqueued).toBe(0);

            const [pacAfter] = await sql<{ last_recap_local_date: string | null }[]>`
                SELECT last_recap_local_date FROM members WHERE id = ${pacificForeman.id}
            `;
            expect(pacAfter.last_recap_local_date).toBeNull();

            const [recapIntent] = await sql<{ body: string }[]>`
                SELECT payload->>'body' AS body FROM outbound_intents WHERE node_id = ${eastNode.id} AND payload->>'purpose' = 'digest' ORDER BY due_at DESC LIMIT 1
            `;
            expect(recapIntent.body).toContain('Hillsdale');
            expect(recapIntent.body).toContain('Want me to coordinate this?');

            // Jose replies "Yes" to coordinate tomorrow -> schedules morning check-in
            const coordReply = await handleForemanTurn({
                sql,
                foreman: jose,
                text: 'Yes',
                hasMedia: false,
                now: new Date('2026-12-24T22:05:00.000Z'),
                harnessStorage: storage,
            });
            expect(coordReply.handled).toBe(true);
            if (coordReply.handled) expect(coordReply.reply).toContain('tomorrow morning');

            // Local-morning carryover sweep executes cleanly without fabricating completions
            const carry = await processDueCarryoverSweeps(sql, new Date('2026-12-25T11:00:00.000Z'));
            expect(carry.nodesChecked).toBeGreaterThanOrEqual(1);

            // Invariant: zero labor buckets fabricated by foreman thoughts / recaps / follow-ups!
            const afterBuckets = await sql`SELECT COUNT(*)::int AS c FROM buckets WHERE node_id = ${eastNode.id}`;
            expect(afterBuckets[0].c).toBe(0);
        });
    });
});
