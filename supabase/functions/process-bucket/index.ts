import postgres from 'postgres';
import { createClient } from '@supabase/supabase-js';
import type { MediaJobRow, ProcessJobOutcome } from './types.ts';
import { downloadMedia } from './twilio.ts';
import { recordUsage, transcribeAudioBytes, validateImageWithVision } from './groq.ts';
import { linkBucketToGoals } from './goals.ts';

function parseStringArray(value: unknown): string[] {
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
        } catch {
            return [];
        }
    }
    return [];
}

function getSql() {
    const dbUrl = (Deno.env.get('SUPABASE_DB_URL') ?? Deno.env.get('DATABASE_URL') ?? '').trim();
    if (!dbUrl) throw new Error('Missing SUPABASE_DB_URL / DATABASE_URL');
    return postgres(dbUrl, { max: 2, prepare: false, ssl: 'require' });
}

function getSupabaseStorage() {
    const url = (Deno.env.get('SUPABASE_URL') ?? '').trim();
    const key = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim();
    if (!url || !key) return null;
    return createClient(url, key, { auth: { persistSession: false } });
}

function isAuthorized(req: Request): boolean {
    const expected = (Deno.env.get('PROCESS_BUCKET_SECRET') ?? Deno.env.get('CRON_SECRET') ?? '').trim();
    const serviceKey = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim();
    const auth = (req.headers.get('authorization') ?? '').trim();
    if (!auth.startsWith('Bearer ')) return false;
    const token = auth.slice(7).trim();
    if (expected && token === expected) return true;
    if (serviceKey && token === serviceKey) return true;
    return false;
}

async function copyUrlToStorage(
    supabase: ReturnType<typeof getSupabaseStorage>,
    url: string,
    objectPath: string,
): Promise<string> {
    if (!supabase || !url.includes('twilio.com')) return url;
    const { bytes, contentType } = await downloadMedia(url);
    const bucketName = Deno.env.get('MEDIA_STORAGE_BUCKET') ?? 'media';
    const { error } = await supabase.storage.from(bucketName).upload(objectPath, bytes, {
        contentType,
        upsert: true,
    });
    if (error) {
        console.warn('[process-bucket] Storage upload failed, keeping original URL:', error.message);
        return url;
    }
    const { data } = supabase.storage.from(bucketName).getPublicUrl(objectPath);
    return data.publicUrl || url;
}

async function processSingleJob(
    sql: ReturnType<typeof getSql>,
    supabase: ReturnType<typeof getSupabaseStorage>,
    job: MediaJobRow,
    claimToken: string,
): Promise<ProcessJobOutcome> {
    const maxAttempts = 3;
    const sourceImages = parseStringArray(job.image_urls);
    const sourceAudio = parseStringArray(job.audio_urls);

    try {
        const [bucket] = await sql<{
            id: number;
            node_id: number;
            project_id: number | null;
            member_id: number;
            raw_text: string | null;
            summary: string | null;
            image_urls: string | null;
            audio_urls: string | null;
            transcripts: string | null;
            goal_id: number | null;
        }[]>`
            SELECT id, node_id, project_id, member_id, raw_text, summary,
                   image_urls, audio_urls, transcripts, goal_id
            FROM buckets
            WHERE id = ${job.bucket_id} AND node_id = ${job.node_id}
            LIMIT 1
        `;
        if (!bucket) throw new Error(`Bucket #${job.bucket_id} not found`);

        const [ctxRows, memberRows] = await Promise.all([
            bucket.project_id
                ? sql<{ name: string }[]>`SELECT name FROM projects WHERE id = ${bucket.project_id} LIMIT 1`
                : Promise.resolve([]),
            sql<{ full_name: string | null }[]>`SELECT full_name FROM members WHERE id = ${bucket.member_id} LIMIT 1`,
        ]);
        const projectName = ctxRows[0]?.name ?? 'Unknown';
        const workerName = memberRows[0]?.full_name ?? `Worker #${bucket.member_id}`;
        const dayLabel = new Date().toISOString().slice(0, 10);
        const conversationId = `session:${job.node_id}:${job.actor_id}:${dayLabel}`;

        // 1. Copy images & audio to durable Supabase Storage
        const copiedImages: string[] = [];
        for (let i = 0; i < sourceImages.length; i++) {
            copiedImages.push(await copyUrlToStorage(supabase, sourceImages[i], `${job.node_id}/${job.bucket_id}/${job.event_id}-img-${i + 1}.jpg`));
        }
        const copiedAudio: string[] = [];
        const newTranscripts: string[] = [];
        for (let i = 0; i < sourceAudio.length; i++) {
            const audioUrl = sourceAudio[i];
            let storedUrl = audioUrl;
            if (supabase && audioUrl.includes('twilio.com')) {
                const { bytes, contentType } = await downloadMedia(audioUrl);
                const bucketName = Deno.env.get('MEDIA_STORAGE_BUCKET') ?? 'media';
                const path = `${job.node_id}/${job.bucket_id}/${job.event_id}-aud-${i + 1}.ogg`;
                const { error } = await supabase.storage.from(bucketName).upload(path, bytes, { contentType, upsert: true });
                if (!error) storedUrl = supabase.storage.from(bucketName).getPublicUrl(path).data.publicUrl || audioUrl;

                // Transcribe if bucket has no transcript yet
                const existingTranscripts = parseStringArray(bucket.transcripts);
                if (existingTranscripts.length === 0) {
                    const tr = await transcribeAudioBytes(bytes, contentType, `Construction work log at ${projectName}.`);
                    if (tr.text) {
                        newTranscripts.push(tr.text);
                        await recordUsage(sql, {
                            nodeId: job.node_id,
                            memberId: job.actor_id,
                            bucketId: job.bucket_id,
                            projectId: bucket.project_id,
                            conversationId,
                            interactionId: job.event_id,
                            category: 'transcription',
                            provider: 'groq',
                            modelOrChannel: Deno.env.get('WHISPER_MODEL') ?? 'whisper-large-v3',
                            inputUnits: 10,
                            estimatedCostUsd: 0.0003,
                            latencyMs: tr.latencyMs,
                        });
                    }
                }
            }
            copiedAudio.push(storedUrl);
        }

        // 2. Vision check on first image (photo mismatch + description)
        const mergedText = [job.raw_text, bucket.raw_text, ...newTranscripts].filter(Boolean).join(' ').trim();
        let visionSummary: string | null = null;
        let isMismatch = false;
        let mismatchReason: string | null = null;
        if (copiedImages.length > 0) {
            const vision = await validateImageWithVision({
                rawText: mergedText,
                imageUrl: copiedImages[0],
                projectName,
            });
            visionSummary = vision.theme;
            isMismatch = vision.isMismatch;
            mismatchReason = vision.mismatchReason;
            await recordUsage(sql, {
                nodeId: job.node_id,
                memberId: job.actor_id,
                bucketId: job.bucket_id,
                projectId: bucket.project_id,
                conversationId,
                interactionId: job.event_id,
                category: 'vision',
                provider: 'groq',
                modelOrChannel: Deno.env.get('VISION_MODEL') ?? 'qwen/qwen3.6-27b',
                inputUnits: vision.inputTokens,
                outputUnits: vision.outputTokens,
                estimatedCostUsd: (vision.inputTokens / 1_000_000) * 0.2 + (vision.outputTokens / 1_000_000) * 0.6,
                latencyMs: vision.latencyMs,
            });
        }

        // 3. Persist updated media URLs, transcripts, summary, and mismatch flag (never alters hours!)
        const mergedImages = [...new Set([...parseStringArray(bucket.image_urls), ...copiedImages])];
        const mergedAudio = [...new Set([...parseStringArray(bucket.audio_urls), ...copiedAudio])];
        const mergedTranscripts = [...new Set([...parseStringArray(bucket.transcripts), ...newTranscripts])];
        const nextSummary = (!bucket.summary || bucket.summary.trim().length < 5) && visionSummary
            ? visionSummary
            : bucket.summary;

        await sql`
            UPDATE buckets
            SET image_urls = ${JSON.stringify(mergedImages)},
                audio_urls = ${JSON.stringify(mergedAudio)},
                transcripts = ${JSON.stringify(mergedTranscripts)},
                summary = COALESCE(${nextSummary}, summary),
                is_flagged = CASE WHEN ${isMismatch} THEN true ELSE is_flagged END,
                flag_type = CASE WHEN ${isMismatch} THEN 'media_mismatch' ELSE flag_type END,
                flag_reason = CASE WHEN ${isMismatch} THEN ${mismatchReason} ELSE flag_reason END,
                updated_at = now()
            WHERE id = ${job.bucket_id} AND node_id = ${job.node_id}
        `;

        // 4. Link bucket to active site goals if not already linked
        let goalMatched = Boolean(bucket.goal_id);
        if (!bucket.goal_id && mergedText) {
            const linkRes = await linkBucketToGoals(sql, {
                nodeId: job.node_id,
                bucketId: job.bucket_id,
                projectId: bucket.project_id,
                memberId: bucket.member_id,
                workerName,
                projectName,
                ticketText: [nextSummary, mergedText].filter(Boolean).join(' '),
                conversationId,
                interactionId: job.event_id,
            });
            goalMatched = linkRes.matched;
        }

        // 5. Mark job completed
        await sql`
            UPDATE media_jobs
            SET state = 'completed', claim_token = NULL, lease_until = NULL, last_error = NULL, updated_at = now()
            WHERE node_id = ${job.node_id}
              AND pack_id = ${job.pack_id}
              AND provider = ${job.provider}
              AND account_id = ${job.account_id}
              AND event_id = ${job.event_id}
              AND claim_token = ${claimToken}::uuid
        `;

        return {
            eventId: job.event_id,
            bucketId: job.bucket_id,
            status: 'completed',
            copiedImages: copiedImages.length,
            copiedAudio: copiedAudio.length,
            visionSummary,
            flagged: isMismatch,
            goalMatched,
        };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const retryable = job.attempts < maxAttempts;
        await sql`
            UPDATE media_jobs
            SET state = ${retryable ? 'queued' : 'failed'},
                claim_token = NULL,
                lease_until = NULL,
                last_error = ${message.slice(0, 500)},
                updated_at = now()
            WHERE node_id = ${job.node_id}
              AND pack_id = ${job.pack_id}
              AND provider = ${job.provider}
              AND account_id = ${job.account_id}
              AND event_id = ${job.event_id}
              AND claim_token = ${claimToken}::uuid
        `;
        return {
            eventId: job.event_id,
            bucketId: job.bucket_id,
            status: retryable ? 'retry_scheduled' : 'failed',
            error: message,
        };
    }
}

Deno.serve(async (req) => {
    if (req.method !== 'POST') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405 });
    }
    if (!isAuthorized(req)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    }

    const body = await req.json().catch(() => ({})) as {
        eventId?: string;
        bucketId?: number;
        nodeId?: number;
        limit?: number;
    };
    const limit = Math.max(1, Math.min(20, Number(body.limit ?? 5)));
    const claimToken = crypto.randomUUID();
    const leaseUntil = new Date(Date.now() + 120_000).toISOString();

    const sql = getSql();
    const supabase = getSupabaseStorage();
    try {
        // Atomically claim the triggered job (or due queued jobs) with SKIP LOCKED.
        const claimed = await sql<MediaJobRow[]>`
            WITH due AS (
                SELECT node_id, pack_id, provider, account_id, event_id
                FROM media_jobs
                WHERE (
                    (state = 'queued' AND attempts < 3)
                    OR (state = 'processing' AND lease_until < now())
                )
                ${body.eventId ? sql`AND event_id = ${body.eventId}` : sql``}
                ${body.bucketId ? sql`AND bucket_id = ${body.bucketId}` : sql``}
                ${body.nodeId ? sql`AND node_id = ${body.nodeId}` : sql``}
                ORDER BY created_at ASC
                LIMIT ${limit}
                FOR UPDATE SKIP LOCKED
            )
            UPDATE media_jobs mj
            SET state = 'processing',
                attempts = mj.attempts + 1,
                claim_token = ${claimToken}::uuid,
                lease_until = ${leaseUntil}::timestamptz,
                updated_at = now()
            FROM due
            WHERE mj.node_id = due.node_id
              AND mj.pack_id = due.pack_id
              AND mj.provider = due.provider
              AND mj.account_id = due.account_id
              AND mj.event_id = due.event_id
            RETURNING mj.*
        `;

        const outcomes: ProcessJobOutcome[] = [];
        for (const job of claimed) {
            outcomes.push(await processSingleJob(sql, supabase, job, claimToken));
        }

        return new Response(JSON.stringify({ claimed: claimed.length, outcomes }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[process-bucket] Error:', message);
        return new Response(JSON.stringify({ error: message }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
        });
    } finally {
        await sql.end({ timeout: 2 }).catch(() => {});
    }
});
