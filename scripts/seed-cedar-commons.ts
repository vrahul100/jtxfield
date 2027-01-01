#!/usr/bin/env npx tsx

/**
 * PARALLEL demo seed — "Pour Day at Cedar Commons" (concrete / sitework).
 * Companion to scripts/seed-test-data.ts; does NOT touch the Downtown/Apex test data
 * except that it repurposes the two live-WhatsApp phone numbers (unique per member)
 * onto the concrete cast so the WhatsApp devices stay usable for this demo:
 *   +16504186696  ->  Marco Delgado (Field Lead)
 *   +15102198037  ->  Tomás Rivera  (Crew, Spanish)
 *
 * Seeds the END-OF-DAY state of demo-2/demo-script.md into a dedicated tenant
 * ("Delgado Concrete" / site "Cedar Commons") so the REAL app renders the demo:
 *   Living plan:  Pour the foundations (month-end)
 *                   ├─ Building A slab (this week · Tomás)  ✅ completed
 *                   ├─ Building B slab (→ next week)        (revision logged)
 *                   └─ Equipment pad at loading dock        (potential CO)
 *   Work logs:    #10 5h (progress) · #11 2h (blocked) · #12 3h (completed)  = 10.0h
 *
 * Usage:
 *   cd jtxfield && npx tsx scripts/seed-cedar-commons.ts           # seed / upsert
 *   cd jtxfield && npx tsx scripts/seed-cedar-commons.ts --reset   # wipe this demo's rows, then reseed
 *
 * Safety: refuses to run unless the active .env is the dedicated dev Sandbox workspace
 * (matches .env.dev, differs from .env.prod host, Twilio sandbox number).
 */

import postgres from 'postgres';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createUser } from '../src/services/auth.js';
import { CURRENT_TERMS_VERSION } from '../src/services/legal.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(here, '..');
const readEnv = (f: string) => dotenv.parse(fs.readFileSync(path.join(appRoot, f)));

dotenv.config({ path: path.join(appRoot, '.env') });

// ---- dev-only safety guard (mirrors demo scripts) --------------------------
const active = readEnv('.env');
const DATABASE_URL = active.DATABASE_URL;
const envDev = readEnv('.env.dev').DATABASE_URL;
let envProd: string | null = null;
try { envProd = readEnv('.env.prod').DATABASE_URL; } catch { /* ok */ }
if (!DATABASE_URL || DATABASE_URL !== envDev) {
    console.error('❌ Active .env is not the dedicated dev Sandbox workspace (DATABASE_URL != .env.dev). Refusing.');
    process.exit(1);
}
if (envProd && new URL(DATABASE_URL).hostname === new URL(envProd).hostname) {
    console.error('❌ Dev and prod share a DB host. Refusing to seed.');
    process.exit(1);
}
if (active.TWILIO_FROM_WHATSAPP && active.TWILIO_FROM_WHATSAPP !== 'whatsapp:+14155238886') {
    console.error('❌ Twilio WhatsApp sender is not the Sandbox number. Refusing to seed.');
    process.exit(1);
}

const RESET = process.argv.includes('--reset');
const SCAFFOLD = process.argv.includes('--scaffold'); // tenant + OM + site + crew only; no goals/tickets — for a LIVE take where the plan is created by the real conversation
const isLocal = DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');

const sql = postgres(DATABASE_URL, {
    ssl: isLocal ? false : 'require',
    prepare: false,
    connection: { application_name: 'jtxfield-seed-cedar' },
});

// ---- constants -------------------------------------------------------------
const NODE_NAME = 'Delgado Concrete';
const HOURLY = 90;
const TZ = 'America/Los_Angeles';
const SITE = 'Cedar Commons';
const PH_MARCO = '+16504186696';   // live WhatsApp (was Mike Foreman)
const PH_TOMAS = '+15102198037';   // live WhatsApp (was Carlos Santiago)
const PH_RUBEN = '+15550000131';
const PH_LUIS = '+15550000132';

const T_NOON = 'Vamos con las formas y el acero del edificio A, como cinco horas, ya casi listo para inspección.';
const T_BLOCK = 'No pasó la inspección del edificio A, falta amarre en las esquinas, dos horas.';
const T_DONE = 'Ya amarramos las esquinas, pasó la inspección y colamos la losa del edificio A, tres horas.';

function monthEndISO(): string {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth() + 1, 0).toISOString().slice(0, 10);
}

async function run() {
    console.log(`🌱 Seeding "Pour Day at Cedar Commons"${RESET ? ' (with --reset)' : ''}...\n`);

    // 1. Node (company) with GPS site-check enabled
    let nodeId: number;
    const existingNode = await sql<{ id: number }[]>`SELECT id FROM nodes WHERE name = ${NODE_NAME} LIMIT 1`;
    if (existingNode.length) {
        nodeId = Number(existingNode[0].id);
        await sql`UPDATE nodes SET default_hourly_rate = ${HOURLY}, timezone = ${TZ}, gps_site_check_enabled = true, default_geofence_radius_m = 250 WHERE id = ${nodeId}`;
    } else {
        const [n] = await sql<{ id: number }[]>`
            INSERT INTO nodes (name, default_hourly_rate, timezone, gps_site_check_enabled, default_geofence_radius_m)
            VALUES (${NODE_NAME}, ${HOURLY}, ${TZ}, true, 250) RETURNING id`;
        nodeId = Number(n.id);
    }
    console.log(`  ✅ Node #${nodeId} — ${NODE_NAME}`);

    // Optional clean reset of this demo's rows (scoped to this node only)
    if (RESET || SCAFFOLD) {
        // Clear everything referencing this node's buckets first (FK-safe), then the buckets, then goals.
        await sql`DELETE FROM media_jobs WHERE bucket_id IN (SELECT id FROM buckets WHERE node_id = ${nodeId})`;
        await sql`DELETE FROM location_check_tokens WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM usage_events WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`UPDATE members SET last_site_check_bucket_id = NULL, last_site_check_project_id = NULL, last_site_check_at = NULL, last_site_check_date = NULL WHERE company_id = ${nodeId}`.catch(() => {});
        // Reset relay + conversation state so every take starts with no open relays / stale sessions.
        await sql`DELETE FROM coordination_deliveries WHERE job_id IN (SELECT id FROM coordination_jobs WHERE node_id = ${nodeId})`.catch(() => {});
        await sql`DELETE FROM coordination_jobs WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM outbound_intents WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM outbound_acceptance_receipts WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM inbound_receipts WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM chat_conversation_turns WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM actor_sessions WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM evidence_events WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM turn_commitments WHERE node_id = ${nodeId}`.catch(() => {});
        await sql`DELETE FROM site_goal_events   WHERE node_id = ${nodeId}`;
        await sql`DELETE FROM site_goal_revisions WHERE node_id = ${nodeId}`;
        await sql`DELETE FROM site_followups      WHERE node_id = ${nodeId}`;
        await sql`UPDATE site_goals SET completed_by_bucket_id = NULL, blocker_bucket_id = NULL WHERE node_id = ${nodeId}`;
        await sql`DELETE FROM txns  WHERE company_id = ${nodeId}`;
        await sql`DELETE FROM buckets WHERE node_id = ${nodeId}`;
        await sql`DELETE FROM site_goals WHERE node_id = ${nodeId}`;
        console.log('  🧹 Cleared prior Cedar Commons demo rows');
    }

    // 2. Office (OM) web login
    try {
        await createUser(sql, {
            email: 'office@delgadoconcrete.com',
            password: 'rurItsu123$',
            role: 'OM',
            nodeId,
            fullName: 'Dana Reyes (Office)',
        });
        console.log('  ✅ Office login: office@delgadoconcrete.com / rurItsu123$');
    } catch (e: any) {
        if (e.message?.includes('unique')) {
            await sql`UPDATE users SET node_id = ${nodeId}, full_name = 'Dana Reyes (Office)' WHERE email = 'office@delgadoconcrete.com'`;
            console.log('  ⏭️  Office login already exists (node updated)');
        } else { throw e; }
    }

    // 3. Project (geocoded site)
    let siteId: number;
    const existingSite = await sql<{ id: number }[]>`SELECT id FROM projects WHERE node_id = ${nodeId} AND LOWER(name) = LOWER(${SITE}) LIMIT 1`;
    if (existingSite.length) {
        siteId = Number(existingSite[0].id);
        await sql`UPDATE projects SET is_active = true, latitude = 37.3861, longitude = -122.0839, address = '2000 Cedar Commons Blvd, Mountain View, CA', radius = 250, timezone = ${TZ} WHERE id = ${siteId}`;
    } else {
        const [p] = await sql<{ id: number }[]>`
            INSERT INTO projects (node_id, name, is_inbox, is_active, latitude, longitude, address, radius, timezone)
            VALUES (${nodeId}, ${SITE}, false, true, 37.3861, -122.0839, '2000 Cedar Commons Blvd, Mountain View, CA', 250, ${TZ}) RETURNING id`;
        siteId = Number(p.id);
    }
    await sql`INSERT INTO projects (node_id, name, is_inbox, is_active) SELECT ${nodeId}, 'Inbox', true, true WHERE NOT EXISTS (SELECT 1 FROM projects WHERE node_id = ${nodeId} AND is_inbox = true)`;
    console.log(`  ✅ Site #${siteId} — ${SITE} (geocoded)`);

    // 4. Members (repurpose the two live WhatsApp numbers onto Marco & Tomás)
    async function upsertMember(opts: {
        phone: string; fullName: string; kind: 'foreman' | 'worker'; role: string; lang: 'en' | 'es';
        tz?: string; recap?: boolean; recapTime?: string; consent?: boolean;
    }): Promise<number> {
        const [row] = await sql<{ id: number }[]>`
            INSERT INTO members (company_id, phone_number, full_name, domain, role, member_kind, language_preference, status, onboarded_at, last_inbound_at)
            VALUES (${nodeId}, ${opts.phone}, ${opts.fullName}, 'construction', ${opts.role}, ${opts.kind}, ${opts.lang}, 'active', NOW(), NOW())
            ON CONFLICT (phone_number) DO UPDATE SET
                company_id = EXCLUDED.company_id, full_name = EXCLUDED.full_name, role = EXCLUDED.role,
                member_kind = EXCLUDED.member_kind, language_preference = EXCLUDED.language_preference,
                status = 'active', assigned_project_id = NULL, foreman_member_id = NULL, last_inbound_at = NOW()
            RETURNING id`;
        const id = Number(row.id);
        await sql`
            UPDATE members SET
                terms_accepted_at = COALESCE(terms_accepted_at, NOW()),
                terms_version = COALESCE(terms_version, ${CURRENT_TERMS_VERSION}),
                terms_accepted_channel = COALESCE(terms_accepted_channel, 'whatsapp'),
                timezone = ${opts.tz ?? null},
                recap_enabled = ${opts.recap ?? false},
                recap_time_local = ${opts.recapTime ?? '17:00'},
                last_recap_local_date = NULL,
                location_consent_at = ${opts.consent ? sql`NOW()` : null},
                location_consent_version = ${opts.consent ? '2026-12-v1' : null}
            WHERE id = ${id}`;
        return id;
    }

    const marcoId = await upsertMember({ phone: PH_MARCO, fullName: 'Marco Delgado', kind: 'foreman', role: 'Field Lead', lang: 'en', tz: TZ, recap: true, recapTime: '18:00' });
    const tomasId = await upsertMember({ phone: PH_TOMAS, fullName: 'Tomas Rivera', kind: 'worker', role: 'Concrete Finisher', lang: 'es', consent: true });
    await upsertMember({ phone: PH_RUBEN, fullName: 'Ruben Ortiz', kind: 'worker', role: 'Laborer', lang: 'es' });
    await upsertMember({ phone: PH_LUIS, fullName: 'Luis Mendoza', kind: 'worker', role: 'Laborer', lang: 'en' });
    await sql`UPDATE projects SET foreman_id = ${marcoId} WHERE id = ${siteId}`;
    console.log(`  ✅ Crew: Marco Delgado (${PH_MARCO}, foreman), Tomás Rivera (${PH_TOMAS}, es), Ruben Ortiz, Luis Mendoza`);

    if (SCAFFOLD) {
        console.log('\n🎉 Cedar Commons SCAFFOLD ready (clean slate for a live take — no goals/tickets).\n');
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log(`  Web login (Office):  office@delgadoconcrete.com / rurItsu123$  (Node #${nodeId} — ${NODE_NAME})`);
        console.log(`  Site:                ${SITE} (#${siteId}, geocoded, GPS site-check on)`);
        console.log(`  WhatsApp — Marco:    ${PH_MARCO} (Field Lead, recap 18:00)`);
        console.log(`  WhatsApp — Tomás:    ${PH_TOMAS} (Crew, Spanish, location consent on)`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
        return;
    }

    // 5. Work logs (buckets + txns) for Tomás — 5h + 2h + 3h = 10.0h
    async function ensureTicket(opts: {
        seedKey: string; hours: number; rawText: string; summary: string;
        images: string[]; audios: string[]; transcripts: string[];
        goalSignal: 'progress' | 'blocked' | 'completed';
    }): Promise<number> {
        const sid = JSON.stringify([opts.seedKey]);
        const existing = await sql<{ id: number }[]>`SELECT id FROM buckets WHERE node_id = ${nodeId} AND message_sids = ${sid} LIMIT 1`;
        if (existing.length) return Number(existing[0].id);
        const [b] = await sql<{ id: number }[]>`
            INSERT INTO buckets (
                member_id, node_id, project_id, type, source, from_phone,
                raw_text, summary, hours, status, lifecycle_state, message_sids,
                image_urls, audio_urls, transcripts,
                location_status, location_source, location_distance_m, location_captured_at,
                wa_received_timestamp
            ) VALUES (
                ${tomasId}, ${nodeId}, ${siteId}, 'work_log', 'whatsapp', ${PH_TOMAS},
                ${opts.rawText}, ${opts.summary}, ${opts.hours}, 'submitted', 'ACTIVE_TODAY', ${sid},
                ${JSON.stringify(opts.images)}, ${JSON.stringify(opts.audios)}, ${JSON.stringify(opts.transcripts)},
                'confirmed', 'direct_tap', 38, NOW(),
                NOW()
            ) RETURNING id`;
        const bucketId = Number(b.id);
        const revenue = Number((opts.hours * HOURLY).toFixed(2));
        await sql`
            INSERT INTO txns (bucket_id, company_id, user_id, project_id, job, scope_description, time, estimated_revenue, status)
            VALUES (${bucketId}, ${nodeId}, ${tomasId}, ${siteId}, ${SITE}, ${opts.summary}, ${opts.hours}, ${revenue}, 'COMPLETED')`;
        return bucketId;
    }

    const b10 = await ensureTicket({ seedKey: 'CC-B10', hours: 5, rawText: T_NOON, summary: 'Forms and rebar on Building A', images: ['cedar-before.jpg'], audios: ['cedar-n10.ogg'], transcripts: [T_NOON], goalSignal: 'progress' });
    const b11 = await ensureTicket({ seedKey: 'CC-B11', hours: 2, rawText: T_BLOCK, summary: 'Building A inspection failed — missing corner ties', images: [], audios: ['cedar-n11.ogg'], transcripts: [T_BLOCK], goalSignal: 'blocked' });
    const b12 = await ensureTicket({ seedKey: 'CC-B12', hours: 3, rawText: T_DONE, summary: 'Re-tied corners, passed inspection, poured Building A slab', images: ['cedar-after.jpg'], audios: ['cedar-n12.ogg'], transcripts: [T_DONE], goalSignal: 'completed' });
    console.log(`  ✅ Work logs: #${b10} (5h) · #${b11} (2h) · #${b12} (3h) = 10.0h`);

    // 6. Living plan (site_goals)
    async function ensureGoal(opts: {
        tag: string; title: string; status: string; horizon: string; targetLabel?: string | null;
        parent?: number | null; assigned?: number | null; commitment: string; scope?: string;
        risk?: string; completedBy?: number | null; targetWindowEnd?: string | null;
    }): Promise<number> {
        const [ex] = await sql<{ id: number }[]>`SELECT id FROM site_goals WHERE node_id = ${nodeId} AND source_message_id = ${opts.tag} LIMIT 1`;
        if (ex) {
            await sql`UPDATE site_goals SET
                title = ${opts.title}, status = ${opts.status}, horizon = ${opts.horizon}, target_label = ${opts.targetLabel ?? null},
                parent_goal_id = ${opts.parent ?? null}, assigned_member_id = ${opts.assigned ?? null},
                commitment_state = ${opts.commitment}, scope_kind = ${opts.scope ?? 'planned'}, risk_level = ${opts.risk ?? 'none'},
                target_window_end = ${opts.targetWindowEnd ?? null},
                completed_at = ${opts.status === 'completed' ? sql`NOW()` : null}, completed_by_bucket_id = ${opts.completedBy ?? null},
                last_activity_at = NOW(), updated_at = NOW()
                WHERE id = ${ex.id}`;
            return Number(ex.id);
        }
        const [g] = await sql<{ id: number }[]>`
            INSERT INTO site_goals (
                node_id, project_id, title, status, horizon, target_label, target_window_end,
                parent_goal_id, assigned_member_id, commitment_state, scope_kind, risk_level,
                completed_at, completed_by_bucket_id, created_by_member_id, source, source_message_id, last_activity_at
            ) VALUES (
                ${nodeId}, ${siteId}, ${opts.title}, ${opts.status}, ${opts.horizon}, ${opts.targetLabel ?? null}, ${opts.targetWindowEnd ?? null},
                ${opts.parent ?? null}, ${opts.assigned ?? null}, ${opts.commitment}, ${opts.scope ?? 'planned'}, ${opts.risk ?? 'none'},
                ${opts.status === 'completed' ? sql`NOW()` : null}, ${opts.completedBy ?? null}, ${marcoId}, 'seed', ${opts.tag}, NOW()
            ) RETURNING id`;
        return Number(g.id);
    }

    const gParent = await ensureGoal({ tag: 'CC-G-PARENT', title: 'Pour the foundations', status: 'in_progress', horizon: 'custom', targetLabel: 'Month-end', commitment: 'planned', targetWindowEnd: monthEndISO() });
    const gA = await ensureGoal({ tag: 'CC-G-A', title: 'Building A slab', status: 'completed', horizon: 'week', targetLabel: 'This week', parent: gParent, assigned: tomasId, commitment: 'committed', completedBy: b12 });
    const gB = await ensureGoal({ tag: 'CC-G-B', title: 'Building B slab', status: 'open', horizon: 'week', targetLabel: 'Next week', parent: gParent, commitment: 'planned' });
    const gPad = await ensureGoal({ tag: 'CC-G-PAD', title: 'Equipment pad at loading dock', status: 'open', horizon: 'custom', targetLabel: null, parent: gParent, commitment: 'thought', scope: 'change_order_candidate' });
    console.log(`  ✅ Living plan: Pour the foundations #${gParent} → Building A #${gA} (✅) · Building B #${gB} · Equipment pad #${gPad} (CO)`);

    // link the three tickets to Building A
    for (const [bucketId, signal, conf] of [[b10, 'progress', 0.9], [b11, 'blocked', 0.82], [b12, 'completed', 0.95]] as const) {
        await sql`UPDATE buckets SET goal_id = ${gA}, goal_signal = ${signal}, goal_match_confidence = ${conf}, goal_match_source = 'ai' WHERE id = ${bucketId}`;
    }

    // 7. Goal event trail (progress → blocked → completed)
    async function ensureEvent(bucketId: number, type: string, prevStatus: string, note: string | null, conf: number) {
        const [ex] = await sql<{ id: number }[]>`SELECT id FROM site_goal_events WHERE goal_id = ${gA} AND bucket_id = ${bucketId} AND event_type = ${type} LIMIT 1`;
        if (ex) return;
        await sql`INSERT INTO site_goal_events (node_id, goal_id, bucket_id, actor_member_id, event_type, confidence, match_source, note, prev_status)
                  VALUES (${nodeId}, ${gA}, ${bucketId}, ${tomasId}, ${type}, ${conf}, 'ai', ${note}, ${prevStatus})`;
    }
    await ensureEvent(b10, 'progress', 'open', null, 0.9);
    await ensureEvent(b11, 'blocked', 'in_progress', T_BLOCK, 0.82);
    await ensureEvent(b12, 'completed', 'blocked', null, 0.95);

    // 8. Revision: Building B pushed this week → next week
    const revTag = 'CC-REV-B';
    const [revEx] = await sql<{ id: number }[]>`SELECT id FROM site_goal_revisions WHERE goal_id = ${gB} AND source_message_id = ${revTag} LIMIT 1`;
    if (!revEx) {
        await sql`INSERT INTO site_goal_revisions (node_id, goal_id, field_changed, old_value, new_value, reason, source_message_id, source_excerpt, actor_member_id)
                  VALUES (${nodeId}, ${gB}, 'target_window', ${sql.json({ label: 'This week' })}, ${sql.json({ label: 'Next week' })},
                          'push Building B to next week', ${revTag}, 'Push Building B to next week — today ate the time.', ${marcoId})`;
    }

    // 9. Tomorrow follow-up (Building B pre-pour inspection)
    const fuTag = 'CC-FU-1';
    const [fuEx] = await sql<{ id: number }[]>`SELECT id FROM site_followups WHERE node_id = ${nodeId} AND source_message_id = ${fuTag} LIMIT 1`;
    if (!fuEx) {
        await sql`INSERT INTO site_followups (node_id, project_id, goal_id, requested_by_member_id, target_member_id, action_kind, prompt_text, due_at, status, source_message_id)
                  VALUES (${nodeId}, ${siteId}, ${gB}, ${marcoId}, ${marcoId}, 'remind_foreman', 'Schedule the Building B pre-pour inspection.', NOW() + interval '18 hours', 'scheduled', ${fuTag})`;
    }

    console.log('\n🎉 Cedar Commons seed complete!\n');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`  Web login (Office):  office@delgadoconcrete.com / rurItsu123$  (Node #${nodeId} — ${NODE_NAME})`);
    console.log(`  Site:                ${SITE} (#${siteId}, geocoded, GPS site-check on)`);
    console.log(`  WhatsApp — Marco:    ${PH_MARCO} (Field Lead, recap 18:00)`);
    console.log(`  WhatsApp — Tomás:    ${PH_TOMAS} (Crew, Spanish, location consent on)`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
}

run()
    .catch((err) => { console.error('❌ Seed error:', err); process.exitCode = 1; })
    .finally(async () => { await sql.end(); });
