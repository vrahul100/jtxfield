import { AsyncLocalStorage } from 'node:async_hooks';
import type { Sql } from 'postgres';

export type CostSurface = 'whatsapp' | 'sms' | 'web_chat' | 'cron' | 'api';
export type CostCategory =
    | 'messaging_in'
    | 'messaging_out'
    | 'llm_qa'
    | 'vision'
    | 'transcription'
    | 'tts'
    | 'translation'
    | 'jev_routing'
    | 'rollup';
export type CostProvider = 'twilio' | 'groq' | 'openrouter';
export type CostUnitType = 'per_1m_tokens' | 'per_1m_chars' | 'per_hour' | 'per_message' | 'per_segment';

export interface CostContext {
    sql: Sql;
    nodeId: number;
    memberId?: number | null;
    conversationId: string;
    interactionId: string;
    surface: CostSurface;
    bucketId?: number | null;
    projectId?: number | null;
}

export interface ProviderRate {
    provider: string;
    modelOrChannel: string;
    unitType: CostUnitType;
    inputRateUsd: number;
    outputRateUsd: number;
    flatRateUsd: number;
}

export interface RecordUsageEventInput {
    sql?: Sql;
    nodeId?: number;
    memberId?: number | null;
    conversationId?: string;
    interactionId?: string;
    bucketId?: number | null;
    projectId?: number | null;
    surface?: CostSurface;
    category: CostCategory;
    provider: CostProvider;
    modelOrChannel: string;
    providerRef?: string | null;
    inputUnits?: number;
    outputUnits?: number;
    actualCostUsd?: number | null;
    latencyMs?: number | null;
    metadata?: Record<string, unknown>;
}

const DEFAULT_RATES: ProviderRate[] = [
    { provider: 'twilio', modelOrChannel: 'whatsapp_inbound', unitType: 'per_message', inputRateUsd: 0, outputRateUsd: 0, flatRateUsd: 0.005 },
    { provider: 'twilio', modelOrChannel: 'whatsapp_session', unitType: 'per_message', inputRateUsd: 0, outputRateUsd: 0, flatRateUsd: 0.005 },
    { provider: 'twilio', modelOrChannel: 'whatsapp_template', unitType: 'per_message', inputRateUsd: 0, outputRateUsd: 0, flatRateUsd: 0.014 },
    { provider: 'twilio', modelOrChannel: 'sms_inbound', unitType: 'per_segment', inputRateUsd: 0.0079, outputRateUsd: 0, flatRateUsd: 0 },
    { provider: 'twilio', modelOrChannel: 'sms_segment', unitType: 'per_segment', inputRateUsd: 0.0079, outputRateUsd: 0, flatRateUsd: 0 },
    { provider: 'groq', modelOrChannel: 'openai/gpt-oss-20b', unitType: 'per_1m_tokens', inputRateUsd: 0.1, outputRateUsd: 0.5, flatRateUsd: 0 },
    { provider: 'groq', modelOrChannel: 'qwen/qwen3.6-27b', unitType: 'per_1m_tokens', inputRateUsd: 0.2, outputRateUsd: 0.6, flatRateUsd: 0 },
    { provider: 'groq', modelOrChannel: 'whisper-large-v3', unitType: 'per_hour', inputRateUsd: 0.111, outputRateUsd: 0, flatRateUsd: 0 },
    { provider: 'groq', modelOrChannel: 'canopylabs/orpheus-v1-english', unitType: 'per_1m_chars', inputRateUsd: 22.0, outputRateUsd: 0, flatRateUsd: 0 },
    { provider: 'openrouter', modelOrChannel: 'typesafe/jev-latest', unitType: 'per_message', inputRateUsd: 0, outputRateUsd: 0, flatRateUsd: 0.0005 },
];

const costStorage = new AsyncLocalStorage<CostContext>();

let cachedRates: Map<string, ProviderRate> | null = null;
let cachedRatesAt = 0;
const RATE_CACHE_TTL_MS = 60_000;

function rateKey(provider: string, modelOrChannel: string): string {
    return `${provider.toLowerCase()}:${modelOrChannel.toLowerCase()}`;
}

export function clearRateCardCache(): void {
    cachedRates = null;
    cachedRatesAt = 0;
}

export function buildSessionConversationId(nodeId: number, memberId: number, dateLabel?: string): string {
    const day = dateLabel || new Date().toISOString().slice(0, 10);
    return `session:${nodeId}:${memberId}:${day}`;
}

export function buildWebConversationId(nodeId: number, foremanId: number, dateLabel?: string): string {
    const day = dateLabel || new Date().toISOString().slice(0, 10);
    return `web:${nodeId}:${foremanId}:${day}`;
}

export function runWithCostContext<T>(ctx: CostContext, fn: () => Promise<T>): Promise<T> {
    return costStorage.run({ ...ctx }, fn);
}

export function getCostContext(): CostContext | undefined {
    return costStorage.getStore();
}

export function patchCostContext(patch: Partial<Pick<CostContext, 'bucketId' | 'projectId' | 'conversationId' | 'memberId'>>): void {
    const store = costStorage.getStore();
    if (!store) return;
    if (patch.bucketId !== undefined) store.bucketId = patch.bucketId;
    if (patch.projectId !== undefined) store.projectId = patch.projectId;
    if (patch.conversationId !== undefined) store.conversationId = patch.conversationId;
    if (patch.memberId !== undefined) store.memberId = patch.memberId;
}

export function estimateSmsSegments(body: string): number {
    const text = body || '';
    if (!text.length) return 1;
    // Any non-ASCII character forces UCS-2 encoding (70 chars single, 67 multi-part)
    const isUnicode = /[^\x00-\x7F]/.test(text);
    const singleMax = isUnicode ? 70 : 160;
    const multiMax = isUnicode ? 67 : 153;
    if (text.length <= singleMax) return 1;
    return Math.ceil(text.length / multiMax);
}

export function computeEstimatedCostUsd(
    rate: ProviderRate | undefined,
    inputUnits: number,
    outputUnits: number,
): number {
    if (!rate) return 0;
    const inVal = Number.isFinite(inputUnits) && inputUnits > 0 ? inputUnits : 0;
    const outVal = Number.isFinite(outputUnits) && outputUnits > 0 ? outputUnits : 0;

    let cost = 0;
    switch (rate.unitType) {
        case 'per_1m_tokens':
            cost = (inVal / 1_000_000) * rate.inputRateUsd + (outVal / 1_000_000) * rate.outputRateUsd;
            break;
        case 'per_1m_chars':
            cost = (inVal / 1_000_000) * rate.inputRateUsd;
            break;
        case 'per_hour':
            cost = (inVal / 3600) * rate.inputRateUsd;
            break;
        case 'per_segment':
            cost = Math.max(1, inVal) * (rate.inputRateUsd || rate.flatRateUsd);
            break;
        case 'per_message':
            cost = rate.flatRateUsd + inVal * rate.inputRateUsd;
            break;
    }
    return Number(Math.max(0, cost).toFixed(6));
}

async function loadRateMap(sql: Sql): Promise<Map<string, ProviderRate>> {
    const now = Date.now();
    if (cachedRates && now - cachedRatesAt < RATE_CACHE_TTL_MS) {
        return cachedRates;
    }

    const map = new Map<string, ProviderRate>();
    for (const r of DEFAULT_RATES) {
        map.set(rateKey(r.provider, r.modelOrChannel), r);
    }

    try {
        const rows = await sql<{
            provider: string;
            model_or_channel: string;
            unit_type: CostUnitType;
            input_rate_usd: string | number;
            output_rate_usd: string | number;
            flat_rate_usd: string | number;
        }[]>`
            SELECT provider, model_or_channel, unit_type, input_rate_usd, output_rate_usd, flat_rate_usd
            FROM provider_rate_cards
            ORDER BY effective_from ASC, id ASC
        `;
        for (const row of rows) {
            map.set(rateKey(row.provider, row.model_or_channel), {
                provider: row.provider,
                modelOrChannel: row.model_or_channel,
                unitType: row.unit_type,
                inputRateUsd: Number(row.input_rate_usd) || 0,
                outputRateUsd: Number(row.output_rate_usd) || 0,
                flatRateUsd: Number(row.flat_rate_usd) || 0,
            });
        }
    } catch {
        // Table may not exist yet in older databases — fall back to DEFAULT_RATES silently.
    }

    cachedRates = map;
    cachedRatesAt = now;
    return map;
}

function resolveFallbackRate(map: Map<string, ProviderRate>, provider: CostProvider, modelOrChannel: string): ProviderRate | undefined {
    const exact = map.get(rateKey(provider, modelOrChannel));
    if (exact) return exact;
    if (provider === 'groq') {
        const lower = modelOrChannel.toLowerCase();
        if (lower.includes('whisper')) {
            return map.get(rateKey('groq', process.env.WHISPER_MODEL || 'whisper-large-v3'));
        }
        if (lower.includes('orpheus')) {
            return map.get(rateKey('groq', process.env.TTS_MODEL || 'canopylabs/orpheus-v1-english'));
        }
        if (lower.includes('qwen')) {
            return map.get(rateKey('groq', process.env.VISION_MODEL || 'qwen/qwen3.6-27b'));
        }
        return map.get(rateKey('groq', process.env.GENERAL_MODEL || 'openai/gpt-oss-20b'));
    }
    if (provider === 'openrouter') {
        return map.get(rateKey('openrouter', 'typesafe/jev-latest'));
    }
    return undefined;
}

/**
 * Append a single billable usage event. Never throws so telemetry cannot break live turns.
 */
export async function recordUsageEvent(input: RecordUsageEventInput): Promise<void> {
    const ctx = costStorage.getStore();
    const sql = input.sql ?? ctx?.sql;
    const nodeId = input.nodeId ?? ctx?.nodeId;
    const conversationId = input.conversationId ?? ctx?.conversationId;
    const interactionId = input.interactionId ?? ctx?.interactionId;
    const surface = input.surface ?? ctx?.surface;

    if (!sql || !nodeId || !conversationId || !interactionId || !surface) {
        return;
    }

    const memberId = input.memberId !== undefined ? input.memberId : (ctx?.memberId ?? null);
    const bucketId = input.bucketId !== undefined ? input.bucketId : (ctx?.bucketId ?? null);
    const projectId = input.projectId !== undefined ? input.projectId : (ctx?.projectId ?? null);
    const inputUnits = Number.isFinite(input.inputUnits) ? Number(input.inputUnits) : 0;
    const outputUnits = Number.isFinite(input.outputUnits) ? Number(input.outputUnits) : 0;
    const providerRef = input.providerRef?.trim() || null;

    try {
        const rates = await loadRateMap(sql);
        const rate = resolveFallbackRate(rates, input.provider, input.modelOrChannel);
        const estimatedCostUsd = computeEstimatedCostUsd(rate, inputUnits, outputUnits);
        const hasExact = typeof input.actualCostUsd === 'number' && Number.isFinite(input.actualCostUsd) && input.actualCostUsd >= 0;
        const actualCostUsd = hasExact ? Number(input.actualCostUsd!.toFixed(6)) : null;
        const costSource = hasExact ? 'provider_exact' : 'estimated';
        const finalEstimated = hasExact && estimatedCostUsd === 0 ? actualCostUsd! : estimatedCostUsd;
        const latencyMs = typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs)
            ? Math.max(0, Math.round(input.latencyMs))
            : null;
        const metadata = input.metadata ?? {};

        if (providerRef) {
            await sql`
                INSERT INTO usage_events (
                    node_id, member_id, conversation_id, interaction_id, bucket_id, project_id,
                    surface, category, provider, model_or_channel, provider_ref,
                    input_units, output_units, estimated_cost_usd, actual_cost_usd,
                    cost_source, latency_ms, metadata
                ) VALUES (
                    ${nodeId}, ${memberId}, ${conversationId}, ${interactionId}, ${bucketId}, ${projectId},
                    ${surface}, ${input.category}, ${input.provider}, ${input.modelOrChannel}, ${providerRef},
                    ${inputUnits}, ${outputUnits}, ${finalEstimated}, ${actualCostUsd},
                    ${costSource}, ${latencyMs}, ${sql.json(metadata as any)}
                )
                ON CONFLICT (provider, provider_ref) WHERE provider_ref IS NOT NULL DO NOTHING
            `;
        } else {
            await sql`
                INSERT INTO usage_events (
                    node_id, member_id, conversation_id, interaction_id, bucket_id, project_id,
                    surface, category, provider, model_or_channel, provider_ref,
                    input_units, output_units, estimated_cost_usd, actual_cost_usd,
                    cost_source, latency_ms, metadata
                ) VALUES (
                    ${nodeId}, ${memberId}, ${conversationId}, ${interactionId}, ${bucketId}, ${projectId},
                    ${surface}, ${input.category}, ${input.provider}, ${input.modelOrChannel}, NULL,
                    ${inputUnits}, ${outputUnits}, ${finalEstimated}, ${actualCostUsd},
                    ${costSource}, ${latencyMs}, ${sql.json(metadata as any)}
                )
            `;
        }
    } catch (err) {
        console.warn('[CostTracker] Failed to record usage event:', err instanceof Error ? err.message : err);
    }
}

/**
 * Link already-recorded events for an interaction to the created/updated ticket and project.
 */
export async function linkInteractionToTicket(
    sql: Sql,
    nodeId: number,
    interactionId: string,
    bucketId: number,
    projectId?: number | null,
): Promise<void> {
    patchCostContext({ bucketId, ...(projectId !== undefined ? { projectId } : {}) });
    try {
        await sql`
            UPDATE usage_events
            SET bucket_id = COALESCE(bucket_id, ${bucketId}),
                project_id = COALESCE(project_id, ${projectId ?? null})
            WHERE node_id = ${nodeId}
              AND interaction_id = ${interactionId}
        `;
    } catch {
        // Best-effort telemetry enrichment
    }
}

/**
 * Return the current total effective USD recorded for a single interaction.
 */
export async function getInteractionCostUsd(
    sql: Sql,
    nodeId: number,
    interactionId: string,
): Promise<number> {
    try {
        const [row] = await sql<{ total_usd: string | number | null }[]>`
            SELECT COALESCE(SUM(COALESCE(actual_cost_usd, estimated_cost_usd)), 0)::numeric AS total_usd
            FROM usage_events
            WHERE node_id = ${nodeId}
              AND interaction_id = ${interactionId}
        `;
        return Number(Number(row?.total_usd || 0).toFixed(6));
    } catch {
        return 0;
    }
}

export interface TwilioReconcileOptions {
    accountSid?: string;
    authToken?: string;
    fetchImpl?: typeof fetch;
    limit?: number;
    minAgeMinutes?: number;
}

export interface TwilioReconcileResult {
    checked: number;
    reconciled: number;
    pending: number;
    errors: number;
}

/**
 * Reconcile estimated Twilio message costs against exact billed `price` from Twilio's Messages API.
 */
export async function reconcileTwilioUsageCosts(
    sql: Sql,
    options: TwilioReconcileOptions = {},
): Promise<TwilioReconcileResult> {
    const accountSid = (options.accountSid ?? process.env.TWILIO_ACCOUNT_SID ?? '').trim();
    const authToken = (options.authToken ?? process.env.TWILIO_AUTH_TOKEN ?? '').trim();
    if (!accountSid || !authToken) {
        return { checked: 0, reconciled: 0, pending: 0, errors: 0 };
    }

    const fetchFn = options.fetchImpl ?? fetch;
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
    const minAgeMinutes = Math.max(options.minAgeMinutes ?? 10, 0);
    const cutoff = minAgeMinutes > 0 ? new Date(Date.now() - minAgeMinutes * 60_000) : null;

    let rows: { id: string | number; provider_ref: string }[] = [];
    try {
        rows = await sql<{ id: string | number; provider_ref: string }[]>`
            SELECT id, provider_ref
            FROM usage_events
            WHERE provider = 'twilio'
              AND actual_cost_usd IS NULL
              AND provider_ref IS NOT NULL
              AND (provider_ref LIKE 'SM%' OR provider_ref LIKE 'MM%')
              ${cutoff ? sql`AND created_at <= ${cutoff}` : sql``}
            ORDER BY created_at ASC
            LIMIT ${limit}
        `;
    } catch {
        return { checked: 0, reconciled: 0, pending: 0, errors: 0 };
    }

    let reconciled = 0;
    let pending = 0;
    let errors = 0;
    const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');

    for (const row of rows) {
        try {
            const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages/${encodeURIComponent(row.provider_ref)}.json`;
            const res = await fetchFn(url, { headers: { Authorization: authHeader } });
            if (!res.ok) {
                errors += 1;
                continue;
            }
            const data = (await res.json()) as {
                price?: string | null;
                price_unit?: string | null;
                num_segments?: string | null;
                status?: string | null;
            };
            if (data.price === null || data.price === undefined || data.price === '') {
                pending += 1;
                continue;
            }
            const parsedPrice = Math.abs(parseFloat(String(data.price)));
            if (!Number.isFinite(parsedPrice)) {
                pending += 1;
                continue;
            }
            const actualUsd = Number(parsedPrice.toFixed(6));
            const metaPatch = {
                twilioPriceUnit: data.price_unit ?? 'USD',
                twilioNumSegments: data.num_segments ? Number(data.num_segments) : undefined,
                twilioStatus: data.status ?? undefined,
                reconciledAt: new Date().toISOString(),
            };
            await sql`
                UPDATE usage_events
                SET actual_cost_usd = ${actualUsd},
                    cost_source = 'reconciled',
                    metadata = COALESCE(metadata, '{}'::jsonb) || ${sql.json(metaPatch as any)}
                WHERE id = ${row.id}
            `;
            reconciled += 1;
        } catch {
            errors += 1;
        }
    }

    return { checked: rows.length, reconciled, pending, errors };
}
