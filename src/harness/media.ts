import type { Sql, TransactionSql } from 'postgres';
import {
    fastIntakeValidation,
    type FastIntakeResult,
} from '../services/fastIntakeService.js';
import { copyTwilioMedia } from '../services/mediaStorage.js';
import { linkBucketToSiteGoals } from '../services/goalLinker.js';
import { sendTwilioMessage } from '../services/twilio.js';
import { recordOutboundMessage } from '../services/chatTools/index.js';
import { buildSessionConversationId, runWithCostContext } from '../services/costTracker.js';
import { PostgresHarnessStorage } from './postgres.js';
import type { HarnessStorage } from './storage.js';
import type { EvidenceEvent, PackId, Scope, SourceRef, Tenant } from './types.js';

export interface MediaJob extends Scope {
    source: SourceRef;
    bucketId: number;
    actorId: number;
    rawText: string;
    imageUrls: string[];
    audioUrls: string[];
}

export interface MediaJobClaim {
    job: MediaJob;
    token: string;
    attempts: number;
    leaseUntil: string;
}

export interface MediaJobQueue {
    enqueue(job: MediaJob): Promise<boolean>;
    claimDue(
        tenant: Tenant,
        now: string,
        leaseUntil: string,
        limit: number,
        maxAttempts?: number,
    ): Promise<MediaJobClaim[]>;
    complete(claim: MediaJobClaim): Promise<boolean>;
    fail(claim: MediaJobClaim, error: string, retryable: boolean, maxAttempts?: number): Promise<boolean>;
}

export interface CopiedMediaUrls {
    imageUrls: string[];
    audioUrls: string[];
}

export interface MediaInterpretationInput {
    rawText: string;
    imageUrl: string;
    projectName: string;
    ticketId: number;
    availableProjects: Array<{ id: number; name: string }>;
}

export interface TicketMediaUpdate {
    nodeId: number;
    bucketId: number;
    imageUrls: string[];
    audioUrls: string[];
    visionSummary: string | null;
    isMismatch: boolean;
    mismatchReason: string | null;
}

export interface MediaProcessorDependencies {
    queue: MediaJobQueue;
    storage: Pick<HarnessStorage, 'listEvidence' | 'appendEvidence'>;
    clock?: () => Date;
    copyMedia?: (job: MediaJob) => Promise<CopiedMediaUrls>;
    interpretImage?: (input: MediaInterpretationInput) => Promise<Pick<FastIntakeResult, 'theme' | 'isMismatch' | 'mismatchReason'>>;
    loadProjectContext?: (job: MediaJob) => Promise<{ projectName: string; availableProjects: Array<{ id: number; name: string }> }>;
    updateTicketMedia: (update: TicketMediaUpdate, job?: MediaJob) => Promise<void>;
}

export type MediaJobOutcome =
    | { eventId: string; bucketId: number; status: 'completed'; copiedImages: number; copiedAudio: number; visionSummary: string | null; flagged: boolean }
    | { eventId: string; bucketId: number; status: 'retry_scheduled' | 'failed'; error: string };

const GENERIC_SUMMARIES = new Set([
    '',
    'work',
    'site photo',
    'field photo',
    'field work',
    'photo',
    'work update',
    'work logged',
    'site inspection & labor',
]);

export function isGenericSummary(summary: string | null | undefined): boolean {
    if (!summary) return true;
    const normalized = summary.trim().toLowerCase();
    if (GENERIC_SUMMARIES.has(normalized)) return true;
    // Bare hours like "3.5 hours" or "4h" are not a work description.
    if (/^\d+(?:\.\d+)?\s*(?:and a half\s+)?(?:hrs?|hours?|horas?|h)?$/i.test(normalized)) return true;
    return false;
}

function parseJsonStringArray(value: unknown): string[] {
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
        } catch {
            return [];
        }
    }
    return [];
}

/**
 * Copy all attached Twilio media URLs to durable storage (Supabase Storage in production/remote mode).
 */
export async function defaultCopyMedia(job: MediaJob): Promise<CopiedMediaUrls> {
    const imageUrls: string[] = [];
    for (let i = 0; i < job.imageUrls.length; i++) {
        const url = job.imageUrls[i];
        const uploaded = await copyTwilioMedia(
            [{ url, contentType: 'image/jpeg' }],
            [],
            `${job.source.eventId}-img-${i + 1}`,
        );
        imageUrls.push(uploaded.imageUrl || url);
    }

    const audioUrls: string[] = [];
    for (let i = 0; i < job.audioUrls.length; i++) {
        const url = job.audioUrls[i];
        const uploaded = await copyTwilioMedia(
            [],
            [{ url, contentType: 'audio/ogg' }],
            `${job.source.eventId}-aud-${i + 1}`,
        );
        audioUrls.push(uploaded.audioUrl || url);
    }

    return { imageUrls, audioUrls };
}

/**
 * Process due async media copy + vision interpretation jobs for a tenant.
 * Never mutates or invents worker-stated hours.
 */
export async function processDueMediaJobs(
    tenant: Tenant,
    deps: MediaProcessorDependencies,
    options: { limit?: number; leaseMs?: number; maxAttempts?: number } = {},
): Promise<MediaJobOutcome[]> {
    const limit = options.limit ?? 10;
    const leaseMs = options.leaseMs ?? 120_000;
    const maxAttempts = options.maxAttempts ?? 3;
    const clock = deps.clock ?? (() => new Date());
    const copyMedia = deps.copyMedia ?? defaultCopyMedia;
    const interpretImage = deps.interpretImage ?? (async (input) => fastIntakeValidation({
        rawText: input.rawText,
        imageUrl: input.imageUrl,
        projectName: input.projectName,
        ticketId: input.ticketId,
        availableProjects: input.availableProjects,
    }));

    const now = clock();
    const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    const claims = await deps.queue.claimDue(tenant, now.toISOString(), leaseUntil, limit, maxAttempts);
    const outcomes: MediaJobOutcome[] = [];

    for (const claim of claims) {
        const { job } = claim;
        try {
            const copied = await copyMedia(job);

            let visionSummary: string | null = null;
            let isMismatch = false;
            let mismatchReason: string | null = null;

            if (copied.imageUrls.length > 0 || job.rawText.trim().length > 0) {
                const projectCtx = deps.loadProjectContext
                    ? await deps.loadProjectContext(job)
                    : { projectName: job.scopeRef, availableProjects: [] };
                const interpreted = await interpretImage({
                    rawText: job.rawText,
                    imageUrl: copied.imageUrls[0] ?? '',
                    projectName: projectCtx.projectName,
                    ticketId: job.bucketId,
                    availableProjects: projectCtx.availableProjects,
                });
                const candidateTheme = interpreted.theme?.trim() || null;
                visionSummary = candidateTheme && !isGenericSummary(candidateTheme) ? candidateTheme : null;
                isMismatch = Boolean(interpreted.isMismatch);
                mismatchReason = interpreted.mismatchReason ?? null;
            }

            await deps.updateTicketMedia({
                nodeId: job.nodeId,
                bucketId: job.bucketId,
                imageUrls: copied.imageUrls,
                audioUrls: copied.audioUrls,
                visionSummary,
                isMismatch,
                mismatchReason,
            }, job);

            // Enrich EvidenceEvent summary when vision produced a non-generic description,
            // preserving existing worker-stated hours, blockers, and readiness untouched.
            if (visionSummary) {
                const existing = await deps.storage.listEvidence(job);
                const bucketEvents = existing
                    .filter(ev => ev.record.kind === 'bucket' && ev.record.id === job.bucketId)
                    .sort((a, b) => b.record.revision - a.record.revision);
                const latest = bucketEvents[0];
                if (latest && !latest.retracted && isGenericSummary(latest.summary)) {
                    const enriched: EvidenceEvent = {
                        ...latest,
                        record: {
                            ...latest.record,
                            revision: latest.record.revision + 1,
                        },
                        occurredAt: clock().toISOString(),
                        summary: visionSummary,
                    };
                    await deps.storage.appendEvidence(enriched);
                }
            }

            await deps.queue.complete(claim);
            outcomes.push({
                eventId: job.source.eventId,
                bucketId: job.bucketId,
                status: 'completed',
                copiedImages: copied.imageUrls.length,
                copiedAudio: copied.audioUrls.length,
                visionSummary,
                flagged: isMismatch,
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const retryable = claim.attempts < maxAttempts;
            await deps.queue.fail(claim, message, retryable, maxAttempts);
            outcomes.push({
                eventId: job.source.eventId,
                bucketId: job.bucketId,
                status: retryable ? 'retry_scheduled' : 'failed',
                error: message,
            });
        }
    }

    return outcomes;
}

interface MediaJobRow {
    node_id: number;
    pack_id: PackId;
    provider: SourceRef['provider'];
    account_id: string;
    event_id: string;
    bucket_id: number;
    scope_kind: Scope['scopeKind'];
    scope_ref: string;
    actor_id: number;
    raw_text: string;
    image_urls: unknown;
    audio_urls: unknown;
    attempts: number;
    claim_token: string;
}

export class PostgresMediaJobQueue implements MediaJobQueue {
    constructor(private readonly sql: Sql | TransactionSql) {}

    async enqueue(job: MediaJob): Promise<boolean> {
        const sql = this.sql;
        const rows = await sql`
            INSERT INTO media_jobs (
                node_id, pack_id, provider, account_id, event_id,
                bucket_id, scope_kind, scope_ref, actor_id, raw_text, image_urls, audio_urls
            )
            VALUES (
                ${job.nodeId}, ${job.packId}, ${job.source.provider}, ${job.source.accountId}, ${job.source.eventId},
                ${job.bucketId}, ${job.scopeKind}, ${job.scopeRef}, ${job.actorId}, ${job.rawText},
                ${JSON.stringify(job.imageUrls)}::text::jsonb, ${JSON.stringify(job.audioUrls)}::text::jsonb
            )
            ON CONFLICT (node_id, pack_id, provider, account_id, event_id) DO NOTHING
        `;
        return rows.count === 1;
    }

    async claimDue(
        tenant: Tenant,
        now: string,
        leaseUntil: string,
        limit: number,
        maxAttempts = 3,
    ): Promise<MediaJobClaim[]> {
        if (limit <= 0) return [];
        const sql = this.sql;
        const rows = await sql<MediaJobRow[]>`
            WITH stale AS (
                SELECT provider, account_id, event_id, attempts
                FROM media_jobs
                WHERE node_id = ${tenant.nodeId} AND pack_id = ${tenant.packId}
                  AND state = 'processing' AND lease_until <= ${now}
                ORDER BY created_at, event_id
                FOR UPDATE SKIP LOCKED
            ), recovered AS (
                UPDATE media_jobs m
                SET state = CASE WHEN m.attempts >= ${maxAttempts} THEN 'failed' ELSE 'queued' END,
                    claim_token = NULL,
                    lease_until = NULL,
                    last_error = COALESCE(m.last_error, 'lease_expired'),
                    updated_at = now()
                FROM stale s
                WHERE m.node_id = ${tenant.nodeId} AND m.pack_id = ${tenant.packId}
                  AND m.provider = s.provider AND m.account_id = s.account_id AND m.event_id = s.event_id
            ), available AS (
                SELECT provider, account_id, event_id
                FROM media_jobs
                WHERE node_id = ${tenant.nodeId} AND pack_id = ${tenant.packId}
                  AND state = 'queued' AND attempts < ${maxAttempts}
                ORDER BY created_at, event_id
                LIMIT ${limit}
                FOR UPDATE SKIP LOCKED
            ), claimed AS (
                UPDATE media_jobs m
                SET state = 'processing',
                    attempts = m.attempts + 1,
                    claim_token = gen_random_uuid(),
                    lease_until = ${leaseUntil},
                    updated_at = now()
                FROM available a
                WHERE m.node_id = ${tenant.nodeId} AND m.pack_id = ${tenant.packId}
                  AND m.provider = a.provider AND m.account_id = a.account_id AND m.event_id = a.event_id
                RETURNING m.node_id, m.pack_id, m.provider, m.account_id, m.event_id,
                          m.bucket_id, m.scope_kind, m.scope_ref, m.actor_id, m.raw_text,
                          m.image_urls, m.audio_urls, m.attempts, m.claim_token
            )
            SELECT * FROM claimed
        `;
        return rows.map(row => ({
            job: {
                nodeId: row.node_id,
                packId: row.pack_id,
                scopeKind: row.scope_kind,
                scopeRef: row.scope_ref,
                source: { provider: row.provider, accountId: row.account_id, eventId: row.event_id },
                bucketId: row.bucket_id,
                actorId: row.actor_id,
                rawText: row.raw_text,
                imageUrls: parseJsonStringArray(row.image_urls),
                audioUrls: parseJsonStringArray(row.audio_urls),
            },
            token: row.claim_token,
            attempts: row.attempts,
            leaseUntil,
        }));
    }

    async complete(claim: MediaJobClaim): Promise<boolean> {
        const sql = this.sql;
        const { job } = claim;
        const rows = await sql`
            UPDATE media_jobs
            SET state = 'completed', claim_token = NULL, lease_until = NULL, last_error = NULL, updated_at = now()
            WHERE node_id = ${job.nodeId} AND pack_id = ${job.packId}
              AND provider = ${job.source.provider} AND account_id = ${job.source.accountId} AND event_id = ${job.source.eventId}
              AND state = 'processing' AND claim_token = ${claim.token}
        `;
        return rows.count === 1;
    }

    async fail(claim: MediaJobClaim, error: string, retryable: boolean, maxAttempts = 3): Promise<boolean> {
        const sql = this.sql;
        const { job } = claim;
        const nextState = retryable && claim.attempts < maxAttempts ? 'queued' : 'failed';
        const rows = await sql`
            UPDATE media_jobs
            SET state = ${nextState}, claim_token = NULL, lease_until = NULL, last_error = ${error}, updated_at = now()
            WHERE node_id = ${job.nodeId} AND pack_id = ${job.packId}
              AND provider = ${job.source.provider} AND account_id = ${job.source.accountId} AND event_id = ${job.source.eventId}
              AND state = 'processing' AND claim_token = ${claim.token}
        `;
        return rows.count === 1;
    }
}

export function isEdgeBucketProcessorEnabled(): boolean {
    const mode = (process.env.MEDIA_JOBS_RUNNER ?? 'edge').trim().toLowerCase();
    return mode !== 'node';
}

/**
 * Drain due async media jobs against Postgres (safe no-op if 0004_harness_media_jobs.sql is not yet applied).
 */
export async function processDueMediaJobsFromSql(
    sql: Sql,
    tenant: Tenant,
    options: {
        limit?: number;
        leaseMs?: number;
        maxAttempts?: number;
        clock?: () => Date;
        copyMedia?: MediaProcessorDependencies['copyMedia'];
        interpretImage?: MediaProcessorDependencies['interpretImage'];
    } = {},
): Promise<MediaJobOutcome[]> {
    const [table] = await sql<{ available: boolean }[]>`
        SELECT to_regclass('public.media_jobs') IS NOT NULL AS available
    `;
    if (!table?.available) return [];

    const queue = new PostgresMediaJobQueue(sql);
    const storage = new PostgresHarnessStorage(sql);

    const interpretImage = options.interpretImage ?? (async (input) => fastIntakeValidation({
        rawText: input.rawText,
        imageUrl: input.imageUrl,
        projectName: input.projectName,
        ticketId: input.ticketId,
        availableProjects: input.availableProjects,
    }));

    return processDueMediaJobs(
        tenant,
        {
            queue,
            storage,
            clock: options.clock,
            copyMedia: options.copyMedia,
            interpretImage: async (input) => {
                // Attach async Vision extraction back to the originating WhatsApp/web interaction & ticket
                let row: { actor_id: number; event_id: string; project_id: number | null; created_at: Date | string } | undefined;
                try {
                    [row] = await sql<{ actor_id: number; event_id: string; project_id: number | null; created_at: Date | string }[]>`
                        SELECT mj.actor_id, mj.event_id, b.project_id, mj.created_at
                        FROM media_jobs mj
                        LEFT JOIN buckets b ON b.id = mj.bucket_id
                        WHERE mj.node_id = ${tenant.nodeId}
                          AND mj.bucket_id = ${input.ticketId}
                        ORDER BY mj.created_at DESC
                        LIMIT 1
                    `;
                } catch (err) {
                    console.warn('[HarnessMedia] Could not load cost context for media job:', err);
                }
                if (!row) return interpretImage(input);
                const day = new Date(row.created_at).toISOString().slice(0, 10);
                return runWithCostContext({
                    sql,
                    nodeId: tenant.nodeId,
                    memberId: row.actor_id,
                    conversationId: buildSessionConversationId(tenant.nodeId, row.actor_id, day),
                    interactionId: row.event_id,
                    surface: 'cron',
                    bucketId: input.ticketId,
                    projectId: row.project_id,
                }, () => interpretImage(input));
            },
            loadProjectContext: async (job) => {
                const projectRows = await sql<{ id: number; name: string }[]>`
                    SELECT id, name FROM projects
                    WHERE node_id = ${job.nodeId} AND is_active = true AND is_inbox = false
                    ORDER BY name
                `;
                const matched = projectRows.find(p => String(p.id) === job.scopeRef);
                return {
                    projectName: matched?.name ?? 'General Project',
                    availableProjects: projectRows,
                };
            },
            updateTicketMedia: async (update, job) => {
                // Serialize concurrent media-job updates for the same ticket (e.g. multi-photo bursts)
                // so copied durable URLs from parallel jobs never overwrite each other.
                let notifyMismatch: {
                    nodeId: number;
                    memberId: number;
                    phone: string;
                    source: 'whatsapp' | 'sms';
                    language: 'en' | 'es';
                    bucketId: number;
                    summary: string;
                    reason: string;
                } | null = null;

                await sql.begin(async (tx) => {
                    const [bucket] = await tx<{
                        summary: string | null;
                        hours: string | number | null;
                        image_urls: string | null;
                        audio_urls: string | null;
                        is_flagged: boolean | null;
                        source: string | null;
                        member_id: number | null;
                    }[]>`
                        SELECT summary, hours, image_urls, audio_urls, is_flagged, source, member_id FROM buckets
                        WHERE id = ${update.bucketId} AND node_id = ${update.nodeId}
                        FOR UPDATE
                    `;
                    if (!bucket) return;

                    const wasAlreadyFlagged = Boolean(bucket.is_flagged);
                    const nextSummary = isGenericSummary(bucket.summary) && update.visionSummary
                        ? update.visionSummary
                        : bucket.summary;
                    const existingImages = parseJsonStringArray(bucket.image_urls);
                    const existingAudio = parseJsonStringArray(bucket.audio_urls);
                    const replacedRawImages = new Set(job?.imageUrls ?? []);
                    const replacedRawAudio = new Set(job?.audioUrls ?? []);
                    const retainedImages = replacedRawImages.size > 0
                        ? existingImages.filter(u => !replacedRawImages.has(u))
                        : existingImages.filter(u => !u.includes('twilio.com'));
                    const retainedAudio = replacedRawAudio.size > 0
                        ? existingAudio.filter(u => !replacedRawAudio.has(u))
                        : existingAudio.filter(u => !u.includes('twilio.com'));
                    const mergedImages = update.imageUrls.length > 0
                        ? [...new Set([...retainedImages, ...update.imageUrls])]
                        : existingImages;
                    const mergedAudio = update.audioUrls.length > 0
                        ? [...new Set([...retainedAudio, ...update.audioUrls])]
                        : existingAudio;

                    await tx`
                        UPDATE buckets
                        SET image_urls = ${JSON.stringify(mergedImages)},
                            audio_urls = ${JSON.stringify(mergedAudio)},
                            summary = ${nextSummary},
                            is_flagged = ${update.isMismatch ? true : tx`is_flagged`},
                            flag_type = ${update.isMismatch ? 'media_mismatch' : tx`flag_type`},
                            flag_reason = ${update.isMismatch && update.mismatchReason ? update.mismatchReason : tx`flag_reason`},
                            updated_at = NOW()
                        WHERE id = ${update.bucketId} AND node_id = ${update.nodeId}
                    `;

                    if (!update.isMismatch && nextSummary) {
                        await linkBucketToSiteGoals(tx as unknown as Sql, {
                            nodeId: update.nodeId,
                            bucketId: update.bucketId,
                            actorMemberId: bucket.member_id,
                        }).catch((err) => {
                            console.warn('[GoalLinker] Post-media goal link failed:', err instanceof Error ? err.message : err);
                        });
                    }

                    if (update.isMismatch && !wasAlreadyFlagged && bucket.member_id && process.env.NODE_ENV !== 'test') {
                        const [member] = await tx<{ phone_number: string; language_preference: string | null }[]>`
                            SELECT phone_number, language_preference
                            FROM members
                            WHERE id = ${bucket.member_id} AND company_id = ${update.nodeId}
                            LIMIT 1
                        `;
                        if (member?.phone_number) {
                            notifyMismatch = {
                                nodeId: update.nodeId,
                                memberId: bucket.member_id,
                                phone: member.phone_number,
                                source: bucket.source === 'sms' ? 'sms' : 'whatsapp',
                                language: member.language_preference === 'es' ? 'es' : 'en',
                                bucketId: update.bucketId,
                                summary: (nextSummary || 'your log').trim(),
                                reason: (update.mismatchReason || 'Photo does not appear to match the work description').trim(),
                            };
                        }
                    }

                    // Keep linked timesheet row in sync with the extracted work summary and durable media URLs.
                    const summaryText = (nextSummary || '').trim();
                    const hoursNum = bucket.hours != null ? Number(bucket.hours) : null;
                    if (summaryText && hoursNum !== null && Number.isFinite(hoursNum) && hoursNum > 0) {
                        const jobTitle = `${summaryText} - ${hoursNum}h`;
                        const laborText = `${summaryText} for ${hoursNum}h`;
                        await tx`
                            UPDATE txns
                            SET job = ${jobTitle},
                                scope_description = ${summaryText},
                                labor = ${laborText},
                                evidence = ${JSON.stringify(mergedImages)}
                            WHERE bucket_id = ${update.bucketId} AND company_id = ${update.nodeId}
                        `;
                    } else if (mergedImages.length > 0) {
                        await tx`
                            UPDATE txns
                            SET evidence = ${JSON.stringify(mergedImages)}
                            WHERE bucket_id = ${update.bucketId} AND company_id = ${update.nodeId}
                        `;
                    }
                });

                if (notifyMismatch) {
                    const m = notifyMismatch as {
                        nodeId: number;
                        memberId: number;
                        phone: string;
                        source: 'whatsapp' | 'sms';
                        language: 'en' | 'es';
                        bucketId: number;
                        summary: string;
                        reason: string;
                    };
                    const body = m.language === 'es'
                        ? `⚠️ Revisión de foto en ticket #${m.bucketId}: la foto no parece coincidir con "${m.summary}" (${m.reason}). Responde con la foto correcta para #${m.bucketId} si fue un error.`
                        : `⚠️ Photo check on ticket #${m.bucketId}: the photo may not match "${m.summary}" (${m.reason}). Reply with the right photo for #${m.bucketId} if that was a mistake.`;
                    try {
                        const delivery = await sendTwilioMessage(m.phone, body, m.source);
                        await recordOutboundMessage(sql, {
                            nodeId: m.nodeId,
                            memberId: m.memberId,
                            providerMessageId: delivery.sid ?? null,
                            channel: m.source,
                            body,
                        });
                    } catch (err) {
                        console.warn('[HarnessMedia] Failed sending photo mismatch alert:', err);
                    }
                }
            },
        },
        { limit: options.limit, leaseMs: options.leaseMs, maxAttempts: options.maxAttempts },
    );
}
