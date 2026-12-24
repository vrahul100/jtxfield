import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    correlateForemanThought,
    resolveFollowupDueAt,
    tryHandleRecapOrTimezonePreference,
} from '../src/services/operationalMemory/correlator.js';
import { listSiteGoalRevisions } from '../src/services/siteGoals.js';

function findPostgresBinDir(): string | null {
    const candidates = [
        '/opt/homebrew/opt/postgresql@17/bin',
        '/opt/homebrew/opt/postgresql@16/bin',
        '/opt/homebrew/opt/postgresql@15/bin',
        '/usr/local/opt/postgresql@17/bin',
        '/usr/local/opt/postgresql@16/bin',
        '/usr/lib/postgresql/17/bin',
        '/usr/lib/postgresql/16/bin',
    ];
    for (const dir of candidates) {
        if (fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'postgres'))) {
            return dir;
        }
    }
    return null;
}

async function startTempDb(): Promise<{ sql: Sql; cleanup: () => Promise<void> } | null> {
    const binDir = findPostgresBinDir();
    if (!binDir) return null;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jtx-om-corr-'));
    const dataDir = path.join(tmpDir, 'data');
    const port = 54320 + Math.floor(Math.random() * 500);
    execFileSync(path.join(binDir, 'initdb'), ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--no-sync'], {
        stdio: 'ignore',
    });
    const proc: ChildProcess = spawn(
        path.join(binDir, 'postgres'),
        ['-D', dataDir, '-p', String(port), '-k', tmpDir, '-h', '127.0.0.1'],
        { stdio: 'ignore' },
    );

    const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
    const sql = postgres(url, { max: 5, prepare: false, onnotice: () => {} });

    for (let i = 0; i < 40; i += 1) {
        try {
            await sql`SELECT 1`;
            break;
        } catch {
            await new Promise((r) => setTimeout(r, 150));
        }
    }

    const migDir = path.resolve(process.cwd(), 'db/migrations');
    const files = (await readdir(migDir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
        const body = await readFile(path.join(migDir, file), 'utf8');
        await sql.unsafe(body).simple();
    }

    return {
        sql,
        cleanup: async () => {
            await sql.end({ timeout: 2 }).catch(() => {});
            proc.kill('SIGTERM');
            await new Promise((r) => proc.once('exit', r));
            fs.rmSync(tmpDir, { recursive: true, force: true });
        },
    };
}

describe('Operational Memory Phase 2 — 9-Case Correlation Suite & Preferences', () => {
    it('parses natural follow-up timing phrases accurately', () => {
        const wedMorning = new Date('2026-12-23T18:00:00Z'); // 10:00 AM PST
        const afterLunch = resolveFollowupDueAt('Yes, and check on him after lunch', 'America/Los_Angeles', wedMorning);
        expect(afterLunch.toISOString()).toBe('2026-12-23T21:30:00.000Z'); // 1:30 PM PST

        const tomorrowAm = resolveFollowupDueAt('first thing tomorrow', 'America/Los_Angeles', wedMorning);
        expect(tomorrowAm.toISOString()).toBe('2026-12-24T15:30:00.000Z'); // 7:30 AM PST
    });

    describe('Correlator with real PostgreSQL', () => {
        let handle: { sql: Sql; cleanup: () => Promise<void> } | null = null;
        let sql: Sql;
        let nodeId: number;
        let hillsdaleId: number;
        let westsideId: number;
        let joseId: number;
        let carlosId: number;
        let davidId: number;

        beforeAll(async () => {
            handle = await startTempDb();
            if (!handle) return;
            sql = handle.sql;

            const [node] = await sql<{ id: number }[]>`
                INSERT INTO nodes (name, timezone) VALUES ('Apex Test', 'America/Los_Angeles') RETURNING id
            `;
            nodeId = node.id;

            const [h] = await sql<{ id: number }[]>`
                INSERT INTO projects (node_id, name, is_inbox, is_active) VALUES (${nodeId}, 'Hillsdale Mall', false, true) RETURNING id
            `;
            hillsdaleId = h.id;

            const [w] = await sql<{ id: number }[]>`
                INSERT INTO projects (node_id, name, is_inbox, is_active) VALUES (${nodeId}, 'Westside Plaza', false, true) RETURNING id
            `;
            westsideId = w.id;

            const [jose] = await sql<{ id: number }[]>`
                INSERT INTO members (company_id, full_name, phone_number, member_kind, status, language_preference)
                VALUES (${nodeId}, 'Jose Martinez', '+15550000001', 'foreman', 'active', 'en') RETURNING id
            `;
            joseId = jose.id;

            const [carlos] = await sql<{ id: number }[]>`
                INSERT INTO members (company_id, full_name, phone_number, member_kind, status, language_preference)
                VALUES (${nodeId}, 'Carlos Santiago', '+15550000002', 'worker', 'active', 'es') RETURNING id
            `;
            carlosId = carlos.id;

            const [david] = await sql<{ id: number }[]>`
                INSERT INTO members (company_id, full_name, phone_number, member_kind, status, language_preference)
                VALUES (${nodeId}, 'David Builder', '+15550000003', 'worker', 'active', 'en') RETURNING id
            `;
            davidId = david.id;
        }, 30_000);

        afterAll(async () => {
            await handle?.cleanup();
        });

        it('handles the full 9-case correlation matrix across Mon–Fri', async () => {
            if (!handle) return;
            const mon = new Date('2026-12-21T18:00:00Z'); // Mon 10 AM PST

            // 1. New objective + 2. Related objective (multi-sentence auto-link)
            const r1 = await correlateForemanThought({
                sql,
                nodeId,
                foremanMemberId: joseId,
                text: "Need to finish all electrical at Hillsdale this month. Let's focus on the second floor this week.",
                lang: 'en',
                now: mon,
            });
            expect(r1.handled).toBe(true);
            if (!r1.handled) return;
            expect(r1.reply).toContain('Hillsdale Mall');
            expect(r1.mutatedGoalIds).toHaveLength(2);
            const [rootGoal] = await sql`SELECT * FROM site_goals WHERE id = ${r1.mutatedGoalIds[0]}`;
            const [floorGoal] = await sql`SELECT * FROM site_goals WHERE id = ${r1.mutatedGoalIds[1]}`;
            expect(floorGoal.parent_goal_id).toBe(rootGoal.id);
            expect(rootGoal.target_label).toBe('Month-end');
            expect(floorGoal.target_label).toBe('This week');

            // 3. Repeated objective -> acknowledges without duplicate
            const rDup = await correlateForemanThought({
                sql,
                nodeId,
                foremanMemberId: joseId,
                text: 'Need to finish all electrical at Hillsdale this month.',
                lang: 'en',
                now: mon,
                memory: { activeSiteId: hillsdaleId },
            });
            expect(rDup.handled).toBe(true);
            if (rDup.handled) expect(rDup.reply).toMatch(/already tracking/i);

            // 4. Ambient worker assignment -> Confirm-Before-Send
            const wed = new Date('2026-12-23T18:00:00Z');
            const rAssign = await correlateForemanThought({
                sql,
                nodeId,
                foremanMemberId: joseId,
                text: 'Carlos needs to finish the rough-in today.',
                lang: 'en',
                now: wed,
                memory: { activeSiteId: hillsdaleId },
            });
            expect(rAssign.handled).toBe(true);
            if (!rAssign.handled) return;
            expect(rAssign.reply).toContain('Want me to tell Carlos?');
            expect(rAssign.memoryPatch.pendingOutreach?.workerId).toBe(carlosId);

            // 5. Conflicting instruction / mid-day pivot -> concise clarification
            const rPivot = await correlateForemanThought({
                sql,
                nodeId,
                foremanMemberId: joseId,
                text: 'Actually, have Carlos help David after lunch.',
                lang: 'en',
                now: new Date('2026-12-23T20:00:00Z'),
                memory: { activeSiteId: hillsdaleId },
            });
            expect(rPivot.handled).toBe(true);
            if (!rPivot.handled) return;
            expect(rPivot.reply).toContain('Did Carlos finish');
            expect(rPivot.memoryPatch.pendingPivot?.helperTargetId).toBe(davidId);

            // 6. Extra scope / CO candidate
            const rCo = await correlateForemanThought({
                sql,
                nodeId,
                foremanMemberId: joseId,
                text: 'GC wants another 12 outlets.',
                lang: 'en',
                now: new Date('2026-12-24T18:00:00Z'),
                memory: { activeSiteId: hillsdaleId },
            });
            expect(rCo.handled).toBe(true);
            if (!rCo.handled) return;
            const [coGoal] = await sql`SELECT * FROM site_goals WHERE id = ${rCo.mutatedGoalIds[0]}`;
            expect(coGoal.scope_kind).toBe('change_order_candidate');
            expect(coGoal.commitment_state).toBe('thought');

            // 7. Blocker -> rolls up at_risk to parent milestone
            const rBlock = await correlateForemanThought({
                sql,
                nodeId,
                foremanMemberId: joseId,
                text: 'Rough-in is waiting on delivery at Hillsdale.',
                lang: 'en',
                now: new Date('2026-12-24T20:00:00Z'),
                memory: { activeSiteId: hillsdaleId },
            });
            expect(rBlock.handled).toBe(true);
            const [floorAfterBlock] = await sql`SELECT risk_level FROM site_goals WHERE id = ${floorGoal.id}`;
            expect(floorAfterBlock.risk_level).toBe('at_risk');

            // 8. Deadline revision -> writes site_goal_revisions history
            const rRev = await correlateForemanThought({
                sql,
                nodeId,
                foremanMemberId: joseId,
                text: 'We need to push the second floor to next Tuesday.',
                lang: 'en',
                now: new Date('2026-12-25T18:00:00Z'),
                memory: { activeSiteId: hillsdaleId },
            });
            expect(rRev.handled).toBe(true);
            if (rRev.handled) {
                expect(rRev.reply).toContain('Next Tuesday');
                expect(rRev.reply).toContain('still intact');
            }
            const revs = await listSiteGoalRevisions(sql, nodeId, floorGoal.id);
            expect(revs.some((r) => r.field_changed === 'target_window')).toBe(true);

            // 9. Ambiguous site -> asks concisely instead of guessing wrong site
            const rAmb = await correlateForemanThought({
                sql,
                nodeId,
                foremanMemberId: joseId,
                text: 'Need to finish painting the lobby this week.',
                lang: 'en',
                now: mon,
                memory: {},
            });
            expect(rAmb.handled).toBe(true);
            if (rAmb.handled) {
                expect(rAmb.reply).toContain('Which site');
                expect(rAmb.reply).toContain('Hillsdale Mall');
                expect(rAmb.reply).toContain('Westside Plaza');
            }

            // Bonus: Natural recap time & timezone preference
            const pref = await tryHandleRecapOrTimezonePreference(
                sql,
                { id: joseId, company_id: nodeId, language_preference: 'en' },
                "I'm on Mountain time and send my recap at 6 PM",
                mon,
            );
            expect(pref.handled).toBe(true);
            const [updatedJose] = await sql`SELECT timezone, recap_enabled, recap_time_local, next_recap_at FROM members WHERE id = ${joseId}`;
            expect(updatedJose.timezone).toBe('America/Denver');
            expect(updatedJose.recap_enabled).toBe(true);
            expect(updatedJose.recap_time_local).toBe('18:00');
            expect(updatedJose.next_recap_at).not.toBeNull();
        });
    });
});
