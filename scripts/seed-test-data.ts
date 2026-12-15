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

async function ensureNode(name: string, hourlyRate: string, timezone: string): Promise<number> {
    const existing = await sql`SELECT id FROM nodes WHERE name = ${name} ORDER BY id LIMIT 1`;
    if (existing.length > 0) {
        const id = Number(existing[0].id);
        await sql`UPDATE nodes SET timezone = ${timezone} WHERE id = ${id}`;
        return id;
    }
    const [created] = await sql`
        INSERT INTO nodes (name, default_hourly_rate, timezone)
        VALUES (${name}, ${hourlyRate}, ${timezone})
        RETURNING id
    `;
    return Number(created.id);
}

async function ensureProject(nodeId: number, name: string, isInbox = false): Promise<number> {
    const existing = await sql`
        SELECT id FROM projects
        WHERE node_id = ${nodeId} AND LOWER(name) = LOWER(${name})
        ORDER BY id LIMIT 1
    `;
    if (existing.length > 0) {
        return Number(existing[0].id);
    }
    const [created] = await sql`
        INSERT INTO projects (node_id, name, is_inbox, is_active)
        VALUES (${nodeId}, ${name}, ${isInbox}, true)
        RETURNING id
    `;
    return Number(created.id);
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
        // 1. Create / ensure Nodes (with local timezone for quiet-hours & tick sweeps)
        console.log('→ Ensuring nodes...');
        const nodeId1 = await ensureNode('Downtown Construction', '95.00', 'America/Los_Angeles');
        const nodeId2 = await ensureNode('Westside Builders', '85.00', 'America/Los_Angeles');
        console.log(`  ✅ Nodes ready: #${nodeId1} (Downtown Construction), #${nodeId2} (Westside Builders)\n`);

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
            console.log(`  ✅ Office #2: ${om2.email} (Node #${nodeId2}: Westside Builders)`);
        } catch (e: any) {
            if (e.message?.includes('unique')) {
                console.log('  ⏭️  Office #2 already exists');
            } else {
                throw e;
            }
        }

        // 4. Create Projects (including Westside & City Hall for manual test / weekly replay)
        console.log('\n→ Ensuring projects...');
        const westsideId = await ensureProject(nodeId1, 'Westside');
        const cityHallId = await ensureProject(nodeId1, 'City Hall');
        await ensureProject(nodeId1, 'Downtown Office Renovation');
        await ensureProject(nodeId1, 'High-Rise Tower A');
        await ensureProject(nodeId2, 'Westside Mall Expansion');
        await ensureProject(nodeId2, 'Residential Complex Phase 2');
        await ensureProject(nodeId1, 'Inbox', true);
        await ensureProject(nodeId2, 'Inbox', true);
        console.log(`  ✅ Projects ready (Westside=#${westsideId}, City Hall=#${cityHallId}, + demo & Inbox projects)\n`);

        // 5. Create / upsert Harness Members (flat SMB model: Field Leads + Crew pool)
        console.log('→ Ensuring Field Leads & flat Crew pool...');

        const samId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000100',
            fullName: 'Sam Foreman',
            memberKind: 'foreman',
            role: 'Field Lead',
            languagePreference: 'en',
        });

        // Optional digest routing preference only — Field Leads still see & coordinate all active company sites.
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

        // Node 2 (tenant isolation / secondary node tests)
        const mikeForemanId = await upsertMember({
            companyId: nodeId2,
            phoneNumber: '+15551234567',
            fullName: 'Mike Foreman',
            memberKind: 'foreman',
            role: 'Field Lead',
            languagePreference: 'en',
        });

        const davidId = await upsertMember({
            companyId: nodeId2,
            phoneNumber: '+15559876543',
            fullName: 'David Builder',
            memberKind: 'worker',
            role: 'General Labor',
            languagePreference: 'en',
        });

        console.log('  ✅ Field Leads & Crew active with fresh 24h inbound window\n');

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
        console.log(`\n👔 Office User (Node #${nodeId2} — Westside Builders, America/Los_Angeles):`);
        console.log('   Owner/OM:       manager2@westside.com / rurItsu123$');
        console.log(`\n💬 Harness Phones (Node #${nodeId1} — flat pool, matches docs/insomnia/harness-local.postman_environment.json):`);
        console.log(`   +15550000100 - Sam Foreman       (field lead, id=${samId}, en; optional digest lead on Westside & City Hall)`);
        console.log(`   +15550000120 - Ana Worker        (crew,       id=${anaId}, en)`);
        console.log(`   +15550000121 - Carlos Rodriguez  (crew,       id=${carlosId}, es)`);
        console.log(`   +15550000122 - Mike Lead         (crew,       id=${mikeLeadId}, en)`);
        console.log(`\n💬 Secondary Node Phones (Node #${nodeId2} — flat pool):`);
        console.log(`   +15551234567 - Mike Foreman      (field lead, id=${mikeForemanId}, en)`);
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
