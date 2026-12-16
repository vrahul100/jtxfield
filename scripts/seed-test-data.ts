#!/usr/bin/env npx tsx

/**
 * Idempotent test data seed for the Coordination Harness & Jentyx Field.
 * Uses the flat SMB role model (zero crew-to-foreman hierarchy):
 *   - Nodes (with America/Los_Angeles timezone)
 *   - Super User (SU) & Office logins (OM: Boss / Owner + delegated Office Manager)
 *   - Projects (Westside, City Hall, Downtown Office Renovation, High-Rise Tower A, etc. + Inbox)
 *     with optional Site Digest Lead (`projects.foreman_id`)
 *   - Field Leads (`member_kind = 'foreman'`) and flat Crew pool (`member_kind = 'worker'`)
 *     matching docs/insomnia/harness-local.postman_environment.json
 *
 * Usage:
 *   npm run db:seed:test
 *   (or: npx tsx scripts/seed-test-data.ts)
 */

import postgres from 'postgres';
import dotenv from 'dotenv';
import { createUser } from '../src/services/auth.js';
import { CURRENT_TERMS_VERSION } from '../src/services/legal.js';

dotenv.config();

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
    console.error('❌ Error: DATABASE_URL is not set in environment or .env file');
    process.exit(1);
}

const isLocal = DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');

if (isLocal) {
    try {
        const url = new URL(DATABASE_URL);
        const dbName = url.pathname.substring(1);
        if (dbName && dbName !== 'postgres') {
            url.pathname = '/postgres';
            const tempSql = postgres(url.toString(), { ssl: false });
            const dbExists = await tempSql`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
            if (dbExists.length === 0) {
                console.log(`📡 Local database "${dbName}" not found. Creating it...`);
                await tempSql.unsafe(`CREATE DATABASE "${dbName}"`);
                console.log(`✅ Local database "${dbName}" created!`);
            }
            await tempSql.end();
        }
    } catch (e: any) {
        console.warn(`⚠️ Warning while checking local database: ${e.message}`);
    }
}

const sql = postgres(DATABASE_URL, {
    ssl: isLocal ? false : 'require',
    prepare: false,
    connection: {
        application_name: 'jtxfield-seed',
    },
});

async function ensureNode(
    name: string,
    hourlyRate: string,
    timezone: string,
    legacyNames: string[] = [],
): Promise<number> {
    const existing = await sql`SELECT id FROM nodes WHERE name = ${name} ORDER BY id LIMIT 1`;
    if (existing.length > 0) {
        const id = Number(existing[0].id);
        await sql`UPDATE nodes SET timezone = ${timezone} WHERE id = ${id}`;
        return id;
    }
    for (const legacy of legacyNames) {
        const old = await sql`SELECT id FROM nodes WHERE name = ${legacy} ORDER BY id LIMIT 1`;
        if (old.length > 0) {
            const id = Number(old[0].id);
            await sql`UPDATE nodes SET name = ${name}, timezone = ${timezone} WHERE id = ${id}`;
            return id;
        }
    }
    const [created] = await sql`
        INSERT INTO nodes (name, default_hourly_rate, timezone)
        VALUES (${name}, ${hourlyRate}, ${timezone})
        RETURNING id
    `;
    return Number(created.id);
}

async function ensureProject(
    nodeId: number,
    name: string,
    isInbox = false,
    legacyNames: string[] = [],
): Promise<number> {
    const existing = await sql`
        SELECT id FROM projects
        WHERE node_id = ${nodeId} AND LOWER(name) = LOWER(${name})
        ORDER BY id LIMIT 1
    `;
    if (existing.length > 0) {
        return Number(existing[0].id);
    }
    for (const legacy of legacyNames) {
        const old = await sql`
            SELECT id FROM projects
            WHERE node_id = ${nodeId} AND LOWER(name) = LOWER(${legacy})
            ORDER BY id LIMIT 1
        `;
        if (old.length > 0) {
            const id = Number(old[0].id);
            await sql`UPDATE projects SET name = ${name}, is_active = true WHERE id = ${id}`;
            return id;
        }
    }
    const [created] = await sql`
        INSERT INTO projects (node_id, name, is_inbox, is_active)
        VALUES (${nodeId}, ${name}, ${isInbox}, true)
        RETURNING id
    `;
    return Number(created.id);
}

async function ensureSeedWorklog(params: {
    seedKey: string;
    nodeId: number;
    memberId: number;
    fromPhone: string;
    projectId: number;
    projectName: string;
    rawText: string;
    summary: string;
    hours: number;
    hourlyRate: number;
    status: 'submitted' | 'approved' | 'pending_review';
    lifecycleState: 'ACTIVE_TODAY' | 'FLAGGED_REVIEW';
    locationStatus: 'confirmed' | 'off_site' | 'not_confirmed';
    isFlagged?: boolean;
    flagType?: string | null;
    flagReason?: string | null;
    potentialChange?: boolean;
}): Promise<number> {
    const sidJson = JSON.stringify([params.seedKey]);
    const existing = await sql<{ id: number }[]>`
        SELECT id FROM buckets
        WHERE node_id = ${params.nodeId} AND message_sids = ${sidJson}
        LIMIT 1
    `;
    if (existing.length > 0) {
        return Number(existing[0].id);
    }

    const [hasLocCol] = await sql<{ ok: boolean }[]>`
        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'buckets' AND column_name = 'location_status'
        ) AS ok
    `;

    let bucketId: number;
    if (hasLocCol?.ok) {
        const [b] = await sql<{ id: number }[]>`
            INSERT INTO buckets (
                member_id, node_id, project_id, source, from_phone,
                raw_text, summary, hours, status, lifecycle_state,
                message_sids, is_flagged, flag_type, flag_reason, potential_change,
                location_status, location_source, location_distance_m, location_captured_at,
                reviewed_at
            ) VALUES (
                ${params.memberId}, ${params.nodeId}, ${params.projectId}, 'whatsapp', ${params.fromPhone},
                ${params.rawText}, ${params.summary}, ${params.hours}, ${params.status}, ${params.lifecycleState},
                ${sidJson}, ${Boolean(params.isFlagged)}, ${params.flagType ?? null}, ${params.flagReason ?? null}, ${Boolean(params.potentialChange)},
                ${params.locationStatus},
                ${params.locationStatus === 'not_confirmed' ? null : 'direct_tap'},
                ${params.locationStatus === 'confirmed' ? 42 : params.locationStatus === 'off_site' ? 1480 : null},
                ${params.locationStatus === 'not_confirmed' ? null : sql`NOW()`},
                ${params.status === 'approved' ? sql`NOW()` : null}
            )
            RETURNING id
        `;
        bucketId = Number(b.id);
    } else {
        const [b] = await sql<{ id: number }[]>`
            INSERT INTO buckets (
                member_id, node_id, project_id, source, from_phone,
                raw_text, summary, hours, status, lifecycle_state,
                message_sids, is_flagged, flag_type, flag_reason, potential_change,
                reviewed_at
            ) VALUES (
                ${params.memberId}, ${params.nodeId}, ${params.projectId}, 'whatsapp', ${params.fromPhone},
                ${params.rawText}, ${params.summary}, ${params.hours}, ${params.status}, ${params.lifecycleState},
                ${sidJson}, ${Boolean(params.isFlagged)}, ${params.flagType ?? null}, ${params.flagReason ?? null}, ${Boolean(params.potentialChange)},
                ${params.status === 'approved' ? sql`NOW()` : null}
            )
            RETURNING id
        `;
        bucketId = Number(b.id);
    }

    if (!params.isFlagged) {
        const revenue = Number((params.hours * params.hourlyRate).toFixed(2));
        await sql`
            INSERT INTO txns (
                bucket_id, company_id, user_id, project_id, job,
                scope_description, time, estimated_revenue, potential_change, status
            ) VALUES (
                ${bucketId}, ${params.nodeId}, ${params.memberId}, ${params.projectId}, ${params.projectName},
                ${params.summary}, ${params.hours}, ${revenue}, ${Boolean(params.potentialChange)}, 'COMPLETED'
            )
        `;
    }

    return bucketId;
}

async function upsertMember(params: {
    companyId: number;
    phoneNumber: string;
    fullName: string;
    memberKind: 'foreman' | 'worker';
    role?: string;
    languagePreference?: 'en' | 'es';
}): Promise<number> {
    const [row] = await sql`
        INSERT INTO members (
            company_id,
            phone_number,
            full_name,
            domain,
            role,
            member_kind,
            language_preference,
            status,
            onboarded_at,
            last_inbound_at
        )
        VALUES (
            ${params.companyId},
            ${params.phoneNumber},
            ${params.fullName},
            'construction',
            ${params.role ?? 'General Labor'},
            ${params.memberKind},
            ${params.languagePreference ?? 'en'},
            'active',
            NOW(),
            NOW()
        )
        ON CONFLICT (phone_number) DO UPDATE SET
            company_id = EXCLUDED.company_id,
            full_name = EXCLUDED.full_name,
            role = EXCLUDED.role,
            member_kind = EXCLUDED.member_kind,
            language_preference = EXCLUDED.language_preference,
            status = 'active',
            assigned_project_id = NULL,
            foreman_member_id = NULL,
            last_inbound_at = NOW()
        RETURNING id
    `;
    const memberId = Number(row.id);

    // Pre-accept current Terms for seeded harness phones when migration 0015 is present
    // so manual & Insomnia harness flows work immediately out of the box.
    const [hasTermsCol] = await sql<{ ok: boolean }[]>`
        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'members' AND column_name = 'terms_version'
        ) AS ok
    `;
    if (hasTermsCol?.ok) {
        await sql`
            UPDATE members
            SET terms_accepted_at = COALESCE(terms_accepted_at, NOW()),
                terms_version = COALESCE(terms_version, ${CURRENT_TERMS_VERSION}),
                terms_accepted_channel = COALESCE(terms_accepted_channel, 'whatsapp')
            WHERE id = ${memberId}
        `;
    }

    return memberId;
}

async function seedDatabase() {
    console.log('🌱 Seeding database with harness test data...\n');

    try {
        // 1. Create / ensure Nodes (migrating legacy 'Westside Builders' -> 'Apex Builders' to avoid name collision with Node #1's 'Westside' site)
        console.log('→ Ensuring nodes...');
        const nodeId1 = await ensureNode('Downtown Construction', '95.00', 'America/Los_Angeles');
        const nodeId2 = await ensureNode('Apex Builders', '85.00', 'America/Los_Angeles', ['Westside Builders']);
        console.log(`  ✅ Nodes ready: #${nodeId1} (Downtown Construction), #${nodeId2} (Apex Builders)\n`);

        // 2. Create Super User
        console.log('→ Ensuring Super User...');
        try {
            const su = await createUser(sql, {
                email: 'admin@jtxfield.com',
                password: 'buBitsu12#',
                role: 'SU',
                fullName: 'Admin User',
            });
            console.log(`  ✅ Super User: ${su.email} (ID: ${su.id})`);
        } catch (e: any) {
            if (e.message?.includes('unique')) {
                console.log('  ⏭️  Super User already exists');
            } else {
                throw e;
            }
        }

        // 3. Create Office Logins (OM = Boss / Owner & delegated Office Managers)
        console.log('\n→ Ensuring Office (OM) users...');
        try {
            const om1 = await createUser(sql, {
                email: 'manager1@downtown.com',
                password: 'jujItsu123$',
                role: 'OM',
                nodeId: nodeId1,
                fullName: 'John Boss (Owner)',
            });
            console.log(`  ✅ Office Owner #1: ${om1.email} (Node #${nodeId1}: Downtown Construction)`);
        } catch (e: any) {
            if (e.message?.includes('unique')) {
                console.log('  ⏭️  Office Owner #1 already exists');
            } else {
                throw e;
            }
        }

        try {
            const om1Delegate = await createUser(sql, {
                email: 'office@downtown.com',
                password: 'jujItsu123$',
                role: 'OM',
                nodeId: nodeId1,
                fullName: 'Elena Office (Delegated OM)',
            });
            console.log(`  ✅ Delegated Office Manager #1: ${om1Delegate.email} (Node #${nodeId1}: Downtown Construction)`);
        } catch (e: any) {
            if (e.message?.includes('unique')) {
                console.log('  ⏭️  Delegated Office Manager #1 already exists');
            } else {
                throw e;
            }
        }

        try {
            const om2 = await createUser(sql, {
                email: 'manager2@westside.com',
                password: 'rurItsu123$',
                role: 'OM',
                nodeId: nodeId2,
                fullName: 'Sarah Williams',
            });
            console.log(`  ✅ Office #2: ${om2.email} (Node #${nodeId2}: Apex Builders)`);
        } catch (e: any) {
            if (e.message?.includes('unique')) {
                await sql`UPDATE users SET node_id = ${nodeId2}, full_name = 'Sarah Williams' WHERE email = 'manager2@westside.com'`;
                console.log('  ⏭️  Office #2 (manager2@westside.com) already exists');
            } else {
                throw e;
            }
        }

        try {
            const om2Alias = await createUser(sql, {
                email: 'sarah@apexbuilders.com',
                password: 'rurItsu123$',
                role: 'OM',
                nodeId: nodeId2,
                fullName: 'Sarah Williams',
            });
            console.log(`  ✅ Office #2 Alias: ${om2Alias.email} (Node #${nodeId2}: Apex Builders)`);
        } catch (e: any) {
            if (e.message?.includes('unique')) {
                console.log('  ⏭️  Office #2 Alias (sarah@apexbuilders.com) already exists');
            } else {
                throw e;
            }
        }

        // 4. Create Projects (Node #1 keeps Westside & City Hall; Node #2 uses Hillsdale Mall, Residential Complex, RV Home)
        console.log('\n→ Ensuring projects...');
        const westsideId = await ensureProject(nodeId1, 'Westside');
        const cityHallId = await ensureProject(nodeId1, 'City Hall');
        await ensureProject(nodeId1, 'Downtown Office Renovation');
        await ensureProject(nodeId1, 'High-Rise Tower A');
        const hillsdaleId = await ensureProject(nodeId2, 'Hillsdale Mall Expansion', false, ['Westside Mall Expansion']);
        const residentialId = await ensureProject(nodeId2, 'Residential Complex Phase 2');
        const rvHomeId = await ensureProject(nodeId2, 'RV Home project');
        await ensureProject(nodeId1, 'Inbox', true);
        await ensureProject(nodeId2, 'Inbox', true);
        console.log(`  ✅ Projects ready (Node #1: Westside=#${westsideId}, City Hall=#${cityHallId} | Node #2: Hillsdale=#${hillsdaleId}, Residential=#${residentialId}, RV Home=#${rvHomeId})\n`);

        // 5. Create / upsert Harness Members (flat SMB model: Field Leads + Crew pool)
        console.log('→ Ensuring Field Leads & flat Crew pool...');

        // Node 1 — Downtown Construction (matches docs/insomnia/harness-local.postman_environment.json)
        const samId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000100',
            fullName: 'Sam Foreman',
            memberKind: 'foreman',
            role: 'Field Lead',
            languagePreference: 'en',
        });

        await sql`UPDATE projects SET foreman_id = ${samId} WHERE id IN (${westsideId}, ${cityHallId}) AND foreman_id IS NULL`;

        const anaId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000120',
            fullName: 'Ana Worker',
            memberKind: 'worker',
            role: 'Carpenter',
            languagePreference: 'en',
        });

        const carlosId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000121',
            fullName: 'Carlos Rodriguez',
            memberKind: 'worker',
            role: 'General Labor',
            languagePreference: 'es',
        });

        const mikeLeadId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000122',
            fullName: 'Mike Lead',
            memberKind: 'worker',
            role: 'Lead Carpenter',
            languagePreference: 'en',
        });

        // Node 2 — Apex Builders (live WhatsApp test numbers + secondary crew)
        const apexLeadId = await upsertMember({
            companyId: nodeId2,
            phoneNumber: '+16504186696',
            fullName: 'Mike Foreman',
            memberKind: 'foreman',
            role: 'Field Lead',
            languagePreference: 'en',
        });

        const apexCrewRvId = await upsertMember({
            companyId: nodeId2,
            phoneNumber: '+15102198037',
            fullName: 'Carlos Santiago',
            memberKind: 'worker',
            role: 'Electrician',
            languagePreference: 'en',
        });

        // Remove superseded dummy foreman phone on Node 2 if unused so roster stays clean
        await sql`
            DELETE FROM members
            WHERE phone_number = '+15551234567' AND company_id = ${nodeId2}
              AND NOT EXISTS (SELECT 1 FROM buckets WHERE member_id = members.id)
        `;

        const davidId = await upsertMember({
            companyId: nodeId2,
            phoneNumber: '+15559876543',
            fullName: 'David Builder',
            memberKind: 'worker',
            role: 'General Labor',
            languagePreference: 'en',
        });

        await sql`UPDATE projects SET foreman_id = ${apexLeadId} WHERE id = ${hillsdaleId} AND foreman_id IS NULL`;

        // Move any historical buckets/txns created by the 2 live phones onto Apex Builders (nodeId2)
        await sql`
            UPDATE buckets
            SET node_id = ${nodeId2},
                project_id = CASE
                    WHEN project_id IN (SELECT id FROM projects WHERE node_id = ${nodeId2}) THEN project_id
                    ELSE ${hillsdaleId}
                END
            WHERE member_id IN (${apexLeadId}, ${apexCrewRvId}) AND node_id <> ${nodeId2}
        `;
        await sql`
            UPDATE txns
            SET company_id = ${nodeId2},
                project_id = CASE
                    WHEN project_id IN (SELECT id FROM projects WHERE node_id = ${nodeId2}) THEN project_id
                    ELSE ${hillsdaleId}
                END
            WHERE user_id IN (${apexLeadId}, ${apexCrewRvId}) AND company_id <> ${nodeId2}
        `;

        console.log('  ✅ Field Leads & Crew active with fresh 24h inbound window\n');

        // 6. Seed realistic sample Work Logs (buckets + txns) for BOTH companies so every Office Manager sees data out of the box
        console.log('→ Ensuring sample work logs for Downtown Construction & Apex Builders...');
        // Node 1 sample logs
        await ensureSeedWorklog({
            seedKey: 'SEED-N1-B1',
            nodeId: nodeId1,
            memberId: anaId,
            fromPhone: '+15550000120',
            projectId: westsideId,
            projectName: 'Westside',
            rawText: '6 hours interior framing and header install on 2nd floor',
            summary: 'Interior framing and header install on 2nd floor',
            hours: 6.0,
            hourlyRate: 95,
            status: 'approved',
            lifecycleState: 'ACTIVE_TODAY',
            locationStatus: 'confirmed',
        });
        await ensureSeedWorklog({
            seedKey: 'SEED-N1-B2',
            nodeId: nodeId1,
            memberId: carlosId,
            fromPhone: '+15550000121',
            projectId: cityHallId,
            projectName: 'City Hall',
            rawText: '4 horas demolición y limpieza en entrada norte',
            summary: 'Demolition and cleanup at north entrance',
            hours: 4.0,
            hourlyRate: 95,
            status: 'submitted',
            lifecycleState: 'ACTIVE_TODAY',
            locationStatus: 'confirmed',
        });
        await ensureSeedWorklog({
            seedKey: 'SEED-N1-B3',
            nodeId: nodeId1,
            memberId: mikeLeadId,
            fromPhone: '+15550000122',
            projectId: westsideId,
            projectName: 'Westside',
            rawText: 'Extra blocking for rerouted HVAC ducting — GC requested on site, 3.5 hours',
            summary: 'Extra blocking for rerouted HVAC ducting (GC request)',
            hours: 3.5,
            hourlyRate: 95,
            status: 'submitted',
            lifecycleState: 'ACTIVE_TODAY',
            locationStatus: 'not_confirmed',
            potentialChange: true,
        });

        // Node 2 (Apex Builders — Sarah Williams) sample logs
        await ensureSeedWorklog({
            seedKey: 'SEED-N2-B1',
            nodeId: nodeId2,
            memberId: apexCrewRvId,
            fromPhone: '+15102198037',
            projectId: hillsdaleId,
            projectName: 'Hillsdale Mall Expansion',
            rawText: '6.5 hours rough-in electrical conduit and panel terminations',
            summary: 'Rough-in electrical conduit and panel terminations',
            hours: 6.5,
            hourlyRate: 85,
            status: 'approved',
            lifecycleState: 'ACTIVE_TODAY',
            locationStatus: 'confirmed',
        });
        await ensureSeedWorklog({
            seedKey: 'SEED-N2-B2',
            nodeId: nodeId2,
            memberId: davidId,
            fromPhone: '+15559876543',
            projectId: residentialId,
            projectName: 'Residential Complex Phase 2',
            rawText: '4 hours masonry anchor drilling and rebar tie-in on east wall',
            summary: 'Masonry anchor drilling and rebar tie-in on east wall',
            hours: 4.0,
            hourlyRate: 85,
            status: 'submitted',
            lifecycleState: 'ACTIVE_TODAY',
            locationStatus: 'confirmed',
            potentialChange: true,
        });
        await ensureSeedWorklog({
            seedKey: 'SEED-N2-B3',
            nodeId: nodeId2,
            memberId: davidId,
            fromPhone: '+15559876543',
            projectId: rvHomeId,
            projectName: 'RV Home project',
            rawText: '3.5 hours electrical trenching and panel prep',
            summary: 'Electrical trenching and panel prep',
            hours: 3.5,
            hourlyRate: 85,
            status: 'pending_review',
            lifecycleState: 'FLAGGED_REVIEW',
            locationStatus: 'off_site',
            isFlagged: true,
            flagType: 'media_mismatch',
            flagReason: 'Photo shows wooded hillside with no electrical panel or trenching visible.',
        });

        // 8. Seed realistic Fluid Site Goals ("Boss Asks") + link sample logs
        console.log('\n→ Ensuring sample Site Asks (site_goals)...');
        const [hasSiteGoalsTable] = await sql<{ ok: boolean }[]>`
            SELECT to_regclass('public.site_goals') IS NOT NULL AS ok
        `;
        if (hasSiteGoalsTable?.ok) {
            const ensureSeedSiteGoal = async (opts: {
                nodeId: number;
                projectId: number;
                title: string;
                status: 'open' | 'in_progress' | 'completed' | 'blocked';
                seedTag: string;
                linkSeedTicketKey?: string;
                signal?: 'progress' | 'completed' | 'blocked';
                blockerNote?: string;
            }) => {
                const [existing] = await sql<{ id: number }[]>`
                    SELECT id FROM site_goals
                    WHERE node_id = ${opts.nodeId}
                      AND project_id = ${opts.projectId}
                      AND source_message_id = ${opts.seedTag}
                    LIMIT 1
                `;
                let goalId = existing?.id;
                if (!goalId) {
                    const [inserted] = await sql<{ id: number }[]>`
                        INSERT INTO site_goals (
                            node_id, project_id, title, status, horizon,
                            blocker_note, completed_at, source, source_message_id
                        ) VALUES (
                            ${opts.nodeId},
                            ${opts.projectId},
                            ${opts.title},
                            ${opts.status},
                            'today',
                            ${opts.blockerNote ?? null},
                            ${opts.status === 'completed' ? new Date().toISOString() : null},
                            'seed',
                            ${opts.seedTag}
                        )
                        RETURNING id
                    `;
                    goalId = inserted.id;
                }
                if (opts.linkSeedTicketKey) {
                    await sql`
                        UPDATE buckets
                        SET goal_id = ${goalId},
                            goal_signal = ${opts.signal ?? 'progress'},
                            goal_match_confidence = 0.92,
                            goal_match_source = 'ai'
                        WHERE node_id = ${opts.nodeId}
                          AND message_sids = ${JSON.stringify([opts.linkSeedTicketKey])}
                          AND goal_id IS NULL
                    `;
                    if (opts.status === 'completed') {
                        await sql`
                            UPDATE site_goals sg
                            SET completed_by_bucket_id = (
                                SELECT id FROM buckets
                                WHERE node_id = ${opts.nodeId}
                                  AND message_sids = ${JSON.stringify([opts.linkSeedTicketKey])}
                                LIMIT 1
                            )
                            WHERE sg.id = ${goalId}
                              AND sg.completed_by_bucket_id IS NULL
                        `;
                    }
                }
            };

            await ensureSeedSiteGoal({
                nodeId: nodeId2,
                projectId: hillsdaleId,
                title: 'Finish rough-in electrical conduit & panel terminations',
                status: 'completed',
                seedTag: 'SEED-N2-G1',
                linkSeedTicketKey: 'SEED-N2-B1',
                signal: 'completed',
            });
            await ensureSeedSiteGoal({
                nodeId: nodeId2,
                projectId: residentialId,
                title: 'Drill masonry anchors & tie rebar on east wall',
                status: 'in_progress',
                seedTag: 'SEED-N2-G2',
                linkSeedTicketKey: 'SEED-N2-B2',
                signal: 'progress',
            });
            await ensureSeedSiteGoal({
                nodeId: nodeId2,
                projectId: hillsdaleId,
                title: 'Clear north loading dock & haul scrap',
                status: 'open',
                seedTag: 'SEED-N2-G3',
            });
            console.log('  ✅ Sample Site Asks ready for Apex Builders');
        }
        console.log('  ✅ Sample work logs & timesheet txns ready for both companies\n');

        console.log('🎉 Seed complete!\n');
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('📋 TEST CREDENTIALS & HARNESS PHONES');
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('\n🔐 Super User (Platform Admin):');
        console.log('   Email:    admin@jtxfield.com');
        console.log('   Password: buBitsu12#');
        console.log(`\n👔 Office Users (Node #${nodeId1} — Downtown Construction, America/Los_Angeles):`);
        console.log('   Owner:          manager1@downtown.com / jujItsu123$');
        console.log('   Delegated OM:   office@downtown.com   / jujItsu123$');
        console.log(`   Projects:       Westside (#${westsideId}), City Hall (#${cityHallId}), Downtown Office Renovation, High-Rise Tower A`);
        console.log(`\n👔 Office Users (Node #${nodeId2} — Apex Builders, America/Los_Angeles):`);
        console.log('   Sarah Williams: manager2@westside.com   / rurItsu123$');
        console.log('   Sarah Alias:    sarah@apexbuilders.com  / rurItsu123$');
        console.log(`   Projects:       Hillsdale Mall Expansion (#${hillsdaleId}), Residential Complex Phase 2 (#${residentialId}), RV Home project (#${rvHomeId})`);
        console.log(`\n💬 Downtown Construction Phones (Node #${nodeId1} — Postman/Insomnia harness):`);
        console.log(`   +15550000100 - Sam Foreman       (field lead, id=${samId}, en)`);
        console.log(`   +15550000120 - Ana Worker        (crew,       id=${anaId}, en)`);
        console.log(`   +15550000121 - Carlos Rodriguez  (crew,       id=${carlosId}, es)`);
        console.log(`   +15550000122 - Mike Lead         (crew,       id=${mikeLeadId}, en)`);
        console.log(`\n💬 Apex Builders Phones (Node #${nodeId2} — Live WhatsApp + Demo):`);
        console.log(`   +16504186696 - Mike Foreman      (field lead, id=${apexLeadId}, en)`);
        console.log(`   +15102198037 - rv                (crew,       id=${apexCrewRvId}, en)`);
        console.log(`   +15559876543 - David Builder     (crew,       id=${davidId}, en)`);
        console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
    } catch (error) {
        console.error('❌ Seed error:', error);
        throw error;
    } finally {
        await sql.end();
    }
}

seedDatabase().catch((err) => {
    console.error(err);
    process.exit(1);
});
