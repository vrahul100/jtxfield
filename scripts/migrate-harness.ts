// Apply the fresh-install SQL chain to the explicitly selected database.
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import postgres from 'postgres';

const url = process.env.HARNESS_DATABASE_URL;
if (!url) throw new Error('Set HARNESS_DATABASE_URL to the target database.');
const directory = new URL('../db/migrations/', import.meta.url);
const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
if (!names.length) throw new Error('No baseline SQL found.');
const isLocalDb = url.includes('localhost') || url.includes('127.0.0.1');
const sql = postgres(url, {
    ssl: isLocalDb ? false : 'require',
    max: 1,
    prepare: false,
    connect_timeout: 10,
    onnotice: () => {},
});
try {
    await sql.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('jentyx-harness-schema'))`;
        await tx`CREATE TABLE IF NOT EXISTS harness_schema_versions (
            filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
        )`;
        const applied = await tx`SELECT filename, checksum FROM harness_schema_versions ORDER BY filename`;
        if (applied.some((row, index) => names[index] !== row.filename)) {
            throw new Error('Applied migration history differs from the local migration sequence.');
        }
        for (const [index, name] of names.entries()) {
            const body = await readFile(new URL(name, directory), 'utf8');
            const checksum = createHash('sha256').update(body).digest('hex');
            if (index < applied.length) {
                if (applied[index].checksum !== checksum) throw new Error('Applied migration changed: ' + name);
                continue;
            }
            await tx.unsafe(body).simple();
            await tx`INSERT INTO harness_schema_versions (filename, checksum) VALUES (${name}, ${checksum})`;
        }
    });
    console.log('Harness schema is current.');
} finally {
    await sql.end();
}
