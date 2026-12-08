#!/usr/bin/env npx tsx

/**
 * Idempotent test data seed for the Coordination Harness & Jentyx Field.
 * Creates/updates:
 *   - Nodes (with America/Los_Angeles timezone)
 *   - Super User & Office Managers
 *   - Projects (Westside, City Hall, Downtown Office Renovation, High-Rise Tower A, etc. + Inbox)
 *   - Active foremen, leads, and workers matching docs/insomnia/harness-local.postman_environment.json
 *     with member_kind, foreman_member_id, language_preference, and fresh last_inbound_at
 *
 * Usage:
 *   npm run db:seed:test
 *   (or: npx tsx scripts/seed-test-data.ts)
 */

import postgres from 'postgres';
import dotenv from 'dotenv';
import { createUser } from '../src/services/auth.js';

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
    foremanMemberId?: number | null;
}): Promise<number> {
    const [row] = await sql`
        INSERT INTO members (
            company_id,
            phone_number,
            full_name,
            domain,
            role,
            member_kind,
            foreman_member_id,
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
            ${params.foremanMemberId ?? null},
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
            foreman_member_id = EXCLUDED.foreman_member_id,
            language_preference = EXCLUDED.language_preference,
            status = 'active',
            last_inbound_at = NOW()
        RETURNING id
    `;
    return Number(row.id);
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

        // 3. Create Office Managers
        console.log('\n→ Ensuring Office Managers...');
        try {
            const om1 = await createUser(sql, {
                email: 'manager1@downtown.com',
                password: 'jujItsu123$',
                role: 'OM',
                nodeId: nodeId1,
                fullName: 'John Manager',
            });
            console.log(`  ✅ OM #1: ${om1.email} (Node #${nodeId1}: Downtown Construction)`);
        } catch (e: any) {
            if (e.message?.includes('unique')) {
                console.log('  ⏭️  OM #1 already exists');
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
            console.log(`  ✅ OM #2: ${om2.email} (Node #${nodeId2}: Westside Builders)`);
        } catch (e: any) {
            if (e.message?.includes('unique')) {
                console.log('  ⏭️  OM #2 already exists');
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

        // 5. Create / upsert Harness Members (matches docs/insomnia/harness-local.postman_environment.json)
        console.log('→ Ensuring harness foremen & crew...');

        const samId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000100',
            fullName: 'Sam Foreman',
            memberKind: 'foreman',
            role: 'Site Foreman',
            languagePreference: 'en',
        });

        const anaId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000120',
            fullName: 'Ana Worker',
            memberKind: 'worker',
            role: 'Carpenter',
            languagePreference: 'en',
            foremanMemberId: samId,
        });

        const carlosId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000121',
            fullName: 'Carlos Rodriguez',
            memberKind: 'worker',
            role: 'General Labor',
            languagePreference: 'es',
            foremanMemberId: samId,
        });

        const mikeLeadId = await upsertMember({
            companyId: nodeId1,
            phoneNumber: '+15550000122',
            fullName: 'Mike Lead',
            memberKind: 'worker',
            role: 'Lead Carpenter',
            languagePreference: 'en',
            foremanMemberId: samId,
        });

        // Node 2 (tenant isolation / secondary node tests)
        const mikeForemanId = await upsertMember({
            companyId: nodeId2,
            phoneNumber: '+15551234567',
            fullName: 'Mike Foreman',
            memberKind: 'foreman',
            role: 'Site Foreman',
            languagePreference: 'en',
        });

        await upsertMember({
            companyId: nodeId2,
            phoneNumber: '+15559876543',
            fullName: 'David Builder',
            memberKind: 'worker',
            role: 'General Labor',
            languagePreference: 'en',
            foremanMemberId: mikeForemanId,
        });

        console.log('  ✅ Foremen & crew active with fresh 24h inbound window\n');

        console.log('🎉 Seed complete!\n');
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('📋 TEST CREDENTIALS & HARNESS PHONES');
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('\n🔐 Super User (Full Access):');
        console.log('   Email:    admin@jtxfield.com');
        console.log('   Password: buBitsu12#');
        console.log(`\n👔 Office Manager #1 (Node #${nodeId1} — Downtown Construction, America/Los_Angeles):`);
        console.log('   Email:    manager1@downtown.com');
        console.log('   Password: jujItsu123$');
        console.log(`   Projects: Westside (#${westsideId}), City Hall (#${cityHallId}), Downtown Office Renovation, High-Rise Tower A`);
        console.log(`\n👔 Office Manager #2 (Node #${nodeId2} — Westside Builders, America/Los_Angeles):`);
        console.log('   Email:    manager2@westside.com');
        console.log('   Password: rurItsu123$');
        console.log(`\n💬 Harness Phones (Node #${nodeId1} — matches docs/insomnia/harness-local.postman_environment.json):`);
        console.log(`   +15550000100 - Sam Foreman       (foreman, id=${samId}, en)`);
        console.log(`   +15550000120 - Ana Worker        (worker,  id=${anaId}, en, foreman=${samId})`);
        console.log(`   +15550000121 - Carlos Rodriguez  (worker,  id=${carlosId}, es, foreman=${samId})`);
        console.log(`   +15550000122 - Mike Lead         (worker,  id=${mikeLeadId}, en, foreman=${samId})`);
        console.log(`\n💬 Secondary Node Phones (Node #${nodeId2}):`);
        console.log(`   +15551234567 - Mike Foreman      (foreman, id=${mikeForemanId}, en)`);
        console.log(`   +15559876543 - David Builder     (worker,  en, foreman=${mikeForemanId})`);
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
