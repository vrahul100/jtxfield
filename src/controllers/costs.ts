import type { Context } from 'hono';
import type { Sql } from 'postgres';
import { clearRateCardCache, reconcileTwilioUsageCosts } from '../services/costTracker.js';
import { getPricingPlan } from '../config/pricingPlans.js';
import { getRequestBody } from '../utils/request.js';

function parseOptionalNodeId(raw: string | undefined): number | null {
    if (!raw || raw === 'all') return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseDateParam(raw: string | undefined, endOfDay: boolean): Date | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
    const iso = endOfDay ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * GET /api/costs/summary?nodeId=&startDate=&endDate=
 * SU-only unit economics & spend overview.
 */
export async function getCostSummary(c: Context, sql: Sql) {
    try {
        const nodeId = parseOptionalNodeId(c.req.query('nodeId'));
        const startDate = parseDateParam(c.req.query('startDate'), false);
        const endDate = parseDateParam(c.req.query('endDate'), true);

        const nodeCond = nodeId ? sql`AND e.node_id = ${nodeId}` : sql``;
        const startCond = startDate ? sql`AND e.created_at >= ${startDate}` : sql``;
        const endCond = endDate ? sql`AND e.created_at <= ${endDate}` : sql``;

        const [[totals], byCategory, byDay, byCompany, [zeroLlmStats], [ticketCountRow], [activeWorkersRow], [ticketPercentiles]] = await Promise.all([
            sql<{
                total_cost_usd: string | number;
                estimated_cost_usd: string | number;
                reconciled_events: number;
                total_events: number;
                conversation_count: number;
                interaction_count: number;
                messaging_cost_usd: string | number;
                sms_cost_usd: string | number;
                ai_cost_usd: string | number;
            }[]>`
                SELECT
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)), 0)::numeric AS total_cost_usd,
                    COALESCE(SUM(e.estimated_cost_usd), 0)::numeric AS estimated_cost_usd,
                    COUNT(*) FILTER (WHERE e.cost_source IN ('reconciled', 'provider_exact'))::int AS reconciled_events,
                    COUNT(*)::int AS total_events,
                    COUNT(DISTINCT e.conversation_id)::int AS conversation_count,
                    COUNT(DISTINCT e.interaction_id)::int AS interaction_count,
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)) FILTER (WHERE e.provider = 'twilio'), 0)::numeric AS messaging_cost_usd,
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)) FILTER (WHERE e.provider = 'twilio' AND e.model_or_channel LIKE 'sms%'), 0)::numeric AS sms_cost_usd,
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)) FILTER (WHERE e.provider <> 'twilio'), 0)::numeric AS ai_cost_usd
                FROM usage_events e
                WHERE 1=1 ${nodeCond} ${startCond} ${endCond}
            `,
            sql<{
                category: string;
                provider: string;
                event_count: number;
                input_units: string | number;
                output_units: string | number;
                total_cost_usd: string | number;
                avg_latency_ms: number | null;
            }[]>`
                SELECT
                    e.category,
                    e.provider,
                    COUNT(*)::int AS event_count,
                    COALESCE(SUM(e.input_units), 0)::numeric AS input_units,
                    COALESCE(SUM(e.output_units), 0)::numeric AS output_units,
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)), 0)::numeric AS total_cost_usd,
                    ROUND(AVG(e.latency_ms))::int AS avg_latency_ms
                FROM usage_events e
                WHERE 1=1 ${nodeCond} ${startCond} ${endCond}
                GROUP BY e.category, e.provider
                ORDER BY total_cost_usd DESC
            `,
            sql<{
                day: string;
                total_cost_usd: string | number;
                messaging_cost_usd: string | number;
                ai_cost_usd: string | number;
                interaction_count: number;
            }[]>`
                SELECT
                    TO_CHAR(DATE_TRUNC('day', e.created_at), 'YYYY-MM-DD') AS day,
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)), 0)::numeric AS total_cost_usd,
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)) FILTER (WHERE e.provider = 'twilio'), 0)::numeric AS messaging_cost_usd,
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)) FILTER (WHERE e.provider <> 'twilio'), 0)::numeric AS ai_cost_usd,
                    COUNT(DISTINCT e.interaction_id)::int AS interaction_count
                FROM usage_events e
                WHERE 1=1 ${nodeCond} ${startCond} ${endCond}
                GROUP BY DATE_TRUNC('day', e.created_at)
                ORDER BY DATE_TRUNC('day', e.created_at) ASC
                LIMIT 60
            `,
            sql<{
                node_id: number;
                node_name: string | null;
                pricing_plan: string | null;
                conversation_count: number;
                interaction_count: number;
                total_cost_usd: string | number;
            }[]>`
                SELECT
                    e.node_id,
                    n.name AS node_name,
                    n.pricing_plan,
                    COUNT(DISTINCT e.conversation_id)::int AS conversation_count,
                    COUNT(DISTINCT e.interaction_id)::int AS interaction_count,
                    COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)), 0)::numeric AS total_cost_usd
                FROM usage_events e
                LEFT JOIN nodes n ON n.id = e.node_id
                WHERE 1=1 ${nodeCond} ${startCond} ${endCond}
                GROUP BY e.node_id, n.name, n.pricing_plan
                ORDER BY total_cost_usd DESC
            `,
            sql<{ total_interactions: number; zero_llm_interactions: number }[]>`
                WITH per_turn AS (
                    SELECT
                        e.node_id,
                        e.interaction_id,
                        BOOL_OR(e.provider <> 'twilio') AS used_ai
                    FROM usage_events e
                    WHERE 1=1 ${nodeCond} ${startCond} ${endCond}
                    GROUP BY e.node_id, e.interaction_id
                )
                SELECT
                    COUNT(*)::int AS total_interactions,
                    COUNT(*) FILTER (WHERE NOT used_ai)::int AS zero_llm_interactions
                FROM per_turn
            `,
            sql<{ count: number }[]>`
                SELECT COUNT(*)::int AS count
                FROM buckets b
                WHERE 1=1
                ${nodeId ? sql`AND b.node_id = ${nodeId}` : sql``}
                ${startDate ? sql`AND b.created_at >= ${startDate}` : sql``}
                ${endDate ? sql`AND b.created_at <= ${endDate}` : sql``}
            `,
            sql<{ count: number }[]>`
                SELECT COUNT(DISTINCT e.member_id)::int AS count
                FROM usage_events e
                WHERE e.member_id IS NOT NULL ${nodeCond} ${startCond} ${endCond}
            `,
            sql<{ p50: string | number | null; p95: string | number | null }[]>`
                WITH per_ticket AS (
                    SELECT
                        e.bucket_id,
                        SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd))::numeric AS ticket_cost
                    FROM usage_events e
                    WHERE e.bucket_id IS NOT NULL ${nodeCond} ${startCond} ${endCond}
                    GROUP BY e.bucket_id
                )
                SELECT
                    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ticket_cost) AS p50,
                    PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY ticket_cost) AS p95
                FROM per_ticket
            `,
        ]);

        const totalCostUsd = Number(totals?.total_cost_usd || 0);
        const smsCostUsd = Number(totals?.sms_cost_usd || 0);
        const conversationCount = totals?.conversation_count || 0;
        const interactionCount = totals?.interaction_count || 0;
        const ticketCount = ticketCountRow?.count || 0;
        const activeWorkers = activeWorkersRow?.count || 0;
        const totalTurns = zeroLlmStats?.total_interactions || 0;
        const zeroLlmTurns = zeroLlmStats?.zero_llm_interactions || 0;
        const periodDays = startDate && endDate
            ? Math.max(1, Math.round((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)))
            : 30;
        const monthlyScale = 30 / periodDays;
        const projectedMonthlyCostUsd = totalCostUsd * monthlyScale;
        const avgCostPerWorkerUsd = activeWorkers > 0 ? totalCostUsd / activeWorkers : 0;
        const estimatedCostPerWorkerMonthUsd = activeWorkers > 0 ? (projectedMonthlyCostUsd / activeWorkers) : 0;

        const companiesWithPlans = byCompany.map(r => {
            const plan = getPricingPlan(r.pricing_plan);
            return {
                nodeId: r.node_id,
                nodeName: r.node_name || `Company #${r.node_id}`,
                pricingPlan: plan.id,
                planMonthlyUsd: plan.monthlyPriceUsd,
                conversationCount: r.conversation_count,
                interactionCount: r.interaction_count,
                totalCostUsd: Number(Number(r.total_cost_usd || 0).toFixed(6)),
            };
        });

        const estimatedMonthlyMrrUsd = companiesWithPlans.reduce((sum, r) => sum + r.planMonthlyUsd, 0);
        const estimatedGrossMarginPct = estimatedMonthlyMrrUsd > 0
            ? Number((((estimatedMonthlyMrrUsd - projectedMonthlyCostUsd) / estimatedMonthlyMrrUsd) * 100).toFixed(1))
            : null;

        return c.json({
            summary: {
                totalCostUsd: Number(totalCostUsd.toFixed(6)),
                estimatedCostUsd: Number(Number(totals?.estimated_cost_usd || 0).toFixed(6)),
                messagingCostUsd: Number(Number(totals?.messaging_cost_usd || 0).toFixed(6)),
                smsCostUsd: Number(smsCostUsd.toFixed(6)),
                aiCostUsd: Number(Number(totals?.ai_cost_usd || 0).toFixed(6)),
                totalEvents: totals?.total_events || 0,
                reconciledEvents: totals?.reconciled_events || 0,
                conversationCount,
                interactionCount,
                ticketCount,
                activeWorkers,
                periodDays,
                avgCostPerConversationUsd: conversationCount > 0 ? Number((totalCostUsd / conversationCount).toFixed(6)) : 0,
                avgCostPerInteractionUsd: interactionCount > 0 ? Number((totalCostUsd / interactionCount).toFixed(6)) : 0,
                avgCostPerTicketUsd: ticketCount > 0 ? Number((totalCostUsd / ticketCount).toFixed(6)) : 0,
                p50CostPerTicketUsd: Number(Number(ticketPercentiles?.p50 || 0).toFixed(6)),
                p95CostPerTicketUsd: Number(Number(ticketPercentiles?.p95 || 0).toFixed(6)),
                avgCostPerWorkerUsd: Number(avgCostPerWorkerUsd.toFixed(6)),
                estimatedCostPerWorkerMonthUsd: Number(estimatedCostPerWorkerMonthUsd.toFixed(6)),
                estimatedMonthlyMrrUsd,
                estimatedGrossMarginPct,
                zeroLlmTurnRate: totalTurns > 0 ? Number(((zeroLlmTurns / totalTurns) * 100).toFixed(1)) : 100,
            },
            byCategory: byCategory.map(r => ({
                category: r.category,
                provider: r.provider,
                eventCount: r.event_count,
                inputUnits: Number(r.input_units || 0),
                outputUnits: Number(r.output_units || 0),
                totalCostUsd: Number(Number(r.total_cost_usd || 0).toFixed(6)),
                avgLatencyMs: r.avg_latency_ms,
            })),
            byDay: byDay.map(r => ({
                day: r.day,
                totalCostUsd: Number(Number(r.total_cost_usd || 0).toFixed(6)),
                messagingCostUsd: Number(Number(r.messaging_cost_usd || 0).toFixed(6)),
                aiCostUsd: Number(Number(r.ai_cost_usd || 0).toFixed(6)),
                interactionCount: r.interaction_count,
            })),
            byCompany: companiesWithPlans,
        });
    } catch (error) {
        console.error('[Costs] Summary error:', error);
        return c.json({ error: 'Failed to load cost summary' }, 500);
    }
}

/**
 * GET /api/costs/conversations?nodeId=&startDate=&endDate=&sort=cost|recent&limit=50
 * SU-only ranked conversation spend list.
 */
export async function getCostConversations(c: Context, sql: Sql) {
    try {
        const nodeId = parseOptionalNodeId(c.req.query('nodeId'));
        const startDate = parseDateParam(c.req.query('startDate'), false);
        const endDate = parseDateParam(c.req.query('endDate'), true);
        const sort = c.req.query('sort') === 'recent' ? 'recent' : 'cost';
        const rawLimit = Number(c.req.query('limit') ?? '50');
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;

        const nodeCond = nodeId ? sql`AND e.node_id = ${nodeId}` : sql``;
        const startCond = startDate ? sql`AND e.created_at >= ${startDate}` : sql``;
        const endCond = endDate ? sql`AND e.created_at <= ${endDate}` : sql``;
        const orderBy = sort === 'recent'
            ? sql`ORDER BY MAX(e.created_at) DESC`
            : sql`ORDER BY total_cost_usd DESC, MAX(e.created_at) DESC`;

        const rows = await sql<{
            conversation_id: string;
            node_id: number;
            node_name: string | null;
            member_id: number | null;
            member_name: string | null;
            member_kind: string | null;
            surfaces: string[];
            interaction_count: number;
            event_count: number;
            message_count: number;
            ai_call_count: number;
            ticket_ids: number[];
            total_cost_usd: string | number;
            messaging_cost_usd: string | number;
            ai_cost_usd: string | number;
            reconciled_count: number;
            first_at: Date | string;
            last_at: Date | string;
        }[]>`
            SELECT
                e.conversation_id,
                e.node_id,
                n.name AS node_name,
                MAX(e.member_id)::int AS member_id,
                MAX(m.full_name) AS member_name,
                MAX(m.member_kind) AS member_kind,
                ARRAY_AGG(DISTINCT e.surface) AS surfaces,
                COUNT(DISTINCT e.interaction_id)::int AS interaction_count,
                COUNT(*)::int AS event_count,
                COUNT(*) FILTER (WHERE e.provider = 'twilio')::int AS message_count,
                COUNT(*) FILTER (WHERE e.provider <> 'twilio')::int AS ai_call_count,
                COALESCE(ARRAY_AGG(DISTINCT e.bucket_id) FILTER (WHERE e.bucket_id IS NOT NULL), '{}') AS ticket_ids,
                COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)), 0)::numeric AS total_cost_usd,
                COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)) FILTER (WHERE e.provider = 'twilio'), 0)::numeric AS messaging_cost_usd,
                COALESCE(SUM(COALESCE(e.actual_cost_usd, e.estimated_cost_usd)) FILTER (WHERE e.provider <> 'twilio'), 0)::numeric AS ai_cost_usd,
                COUNT(*) FILTER (WHERE e.cost_source IN ('reconciled', 'provider_exact'))::int AS reconciled_count,
                MIN(e.created_at) AS first_at,
                MAX(e.created_at) AS last_at
            FROM usage_events e
            LEFT JOIN nodes n ON n.id = e.node_id
            LEFT JOIN members m ON m.id = e.member_id
            WHERE 1=1 ${nodeCond} ${startCond} ${endCond}
            GROUP BY e.conversation_id, e.node_id, n.name
            ${orderBy}
            LIMIT ${limit}
        `;

        return c.json({
            conversations: rows.map(r => ({
                conversationId: r.conversation_id,
                nodeId: r.node_id,
                nodeName: r.node_name || `Company #${r.node_id}`,
                memberId: r.member_id,
                memberName: r.member_name || (r.member_id ? `Member #${r.member_id}` : 'System'),
                memberKind: r.member_kind || 'worker',
                surfaces: r.surfaces ?? [],
                interactionCount: r.interaction_count,
                eventCount: r.event_count,
                messageCount: r.message_count,
                aiCallCount: r.ai_call_count,
                ticketIds: r.ticket_ids ?? [],
                totalCostUsd: Number(Number(r.total_cost_usd || 0).toFixed(6)),
                messagingCostUsd: Number(Number(r.messaging_cost_usd || 0).toFixed(6)),
                aiCostUsd: Number(Number(r.ai_cost_usd || 0).toFixed(6)),
                reconciledCount: r.reconciled_count,
                firstAt: r.first_at,
                lastAt: r.last_at,
            })),
        });
    } catch (error) {
        console.error('[Costs] Conversations error:', error);
        return c.json({ error: 'Failed to load conversation costs' }, 500);
    }
}

/**
 * GET /api/costs/conversations/:conversationId
 * SU-only interaction-by-interaction drilldown for one conversation.
 */
export async function getConversationCostDetail(c: Context, sql: Sql) {
    try {
        const conversationId = decodeURIComponent(c.req.param('conversationId') || '').trim();
        if (!conversationId) {
            return c.json({ error: 'Conversation ID is required' }, 400);
        }

        const events = await sql<{
            id: string | number;
            node_id: number;
            node_name: string | null;
            member_id: number | null;
            member_name: string | null;
            interaction_id: string;
            bucket_id: number | null;
            project_id: number | null;
            project_name: string | null;
            surface: string;
            category: string;
            provider: string;
            model_or_channel: string;
            provider_ref: string | null;
            input_units: string | number;
            output_units: string | number;
            estimated_cost_usd: string | number;
            actual_cost_usd: string | number | null;
            cost_source: string;
            latency_ms: number | null;
            metadata: Record<string, unknown> | null;
            created_at: Date | string;
        }[]>`
            SELECT
                e.*,
                n.name AS node_name,
                m.full_name AS member_name,
                p.name AS project_name
            FROM usage_events e
            LEFT JOIN nodes n ON n.id = e.node_id
            LEFT JOIN members m ON m.id = e.member_id
            LEFT JOIN projects p ON p.id = e.project_id
            WHERE e.conversation_id = ${conversationId}
            ORDER BY e.created_at ASC, e.id ASC
        `;

        if (events.length === 0) {
            return c.json({ error: 'Conversation not found' }, 404);
        }

        const interactionsMap = new Map<string, {
            interactionId: string;
            surface: string;
            startedAt: Date | string;
            bucketId: number | null;
            projectName: string | null;
            totalCostUsd: number;
            events: Array<{
                id: number;
                category: string;
                provider: string;
                modelOrChannel: string;
                providerRef: string | null;
                inputUnits: number;
                outputUnits: number;
                estimatedCostUsd: number;
                actualCostUsd: number | null;
                effectiveCostUsd: number;
                costSource: string;
                latencyMs: number | null;
                metadata: Record<string, unknown>;
                createdAt: Date | string;
            }>;
        }>();

        let totalCostUsd = 0;
        for (const ev of events) {
            const est = Number(ev.estimated_cost_usd || 0);
            const act = ev.actual_cost_usd !== null && ev.actual_cost_usd !== undefined ? Number(ev.actual_cost_usd) : null;
            const eff = act ?? est;
            totalCostUsd += eff;

            let group = interactionsMap.get(ev.interaction_id);
            if (!group) {
                group = {
                    interactionId: ev.interaction_id,
                    surface: ev.surface,
                    startedAt: ev.created_at,
                    bucketId: ev.bucket_id,
                    projectName: ev.project_name,
                    totalCostUsd: 0,
                    events: [],
                };
                interactionsMap.set(ev.interaction_id, group);
            }
            if (!group.bucketId && ev.bucket_id) group.bucketId = ev.bucket_id;
            if (!group.projectName && ev.project_name) group.projectName = ev.project_name;
            group.totalCostUsd = Number((group.totalCostUsd + eff).toFixed(6));
            group.events.push({
                id: Number(ev.id),
                category: ev.category,
                provider: ev.provider,
                modelOrChannel: ev.model_or_channel,
                providerRef: ev.provider_ref,
                inputUnits: Number(ev.input_units || 0),
                outputUnits: Number(ev.output_units || 0),
                estimatedCostUsd: Number(est.toFixed(6)),
                actualCostUsd: act !== null ? Number(act.toFixed(6)) : null,
                effectiveCostUsd: Number(eff.toFixed(6)),
                costSource: ev.cost_source,
                latencyMs: ev.latency_ms,
                metadata: ev.metadata ?? {},
                createdAt: ev.created_at,
            });
        }

        const first = events[0];
        return c.json({
            conversationId,
            nodeId: first.node_id,
            nodeName: first.node_name || `Company #${first.node_id}`,
            memberId: first.member_id,
            memberName: first.member_name || (first.member_id ? `Member #${first.member_id}` : 'System'),
            totalCostUsd: Number(totalCostUsd.toFixed(6)),
            interactionCount: interactionsMap.size,
            interactions: [...interactionsMap.values()],
        });
    } catch (error) {
        console.error('[Costs] Conversation detail error:', error);
        return c.json({ error: 'Failed to load conversation cost detail' }, 500);
    }
}

/**
 * GET /api/costs/rates
 * SU-only list of provider rate cards.
 */
export async function getProviderRates(c: Context, sql: Sql) {
    try {
        const rows = await sql`
            SELECT id, provider, model_or_channel, unit_type, input_rate_usd, output_rate_usd, flat_rate_usd, effective_from, notes
            FROM provider_rate_cards
            ORDER BY provider ASC, model_or_channel ASC
        `;
        return c.json({
            rates: rows.map(r => ({
                id: r.id,
                provider: r.provider,
                modelOrChannel: r.model_or_channel,
                unitType: r.unit_type,
                inputRateUsd: Number(r.input_rate_usd),
                outputRateUsd: Number(r.output_rate_usd),
                flatRateUsd: Number(r.flat_rate_usd),
                effectiveFrom: r.effective_from,
                notes: r.notes,
            })),
        });
    } catch (error) {
        console.error('[Costs] Get rates error:', error);
        return c.json({ error: 'Failed to load provider rates' }, 500);
    }
}

/**
 * PUT /api/costs/rates/:id
 * SU-only update of a provider rate card entry.
 */
export async function updateProviderRate(c: Context, sql: Sql) {
    try {
        const id = Number(c.req.param('id'));
        if (!Number.isSafeInteger(id) || id < 1) {
            return c.json({ error: 'Invalid rate ID' }, 400);
        }
        const body = await getRequestBody(c);
        const inputRateUsd = body.inputRateUsd !== undefined ? Number(body.inputRateUsd) : null;
        const outputRateUsd = body.outputRateUsd !== undefined ? Number(body.outputRateUsd) : null;
        const flatRateUsd = body.flatRateUsd !== undefined ? Number(body.flatRateUsd) : null;
        const notes = body.notes !== undefined ? String(body.notes) : null;

        if (
            (inputRateUsd !== null && (!Number.isFinite(inputRateUsd) || inputRateUsd < 0))
            || (outputRateUsd !== null && (!Number.isFinite(outputRateUsd) || outputRateUsd < 0))
            || (flatRateUsd !== null && (!Number.isFinite(flatRateUsd) || flatRateUsd < 0))
        ) {
            return c.json({ error: 'Rates must be valid non-negative numbers' }, 400);
        }

        const [updated] = await sql`
            UPDATE provider_rate_cards
            SET input_rate_usd = COALESCE(${inputRateUsd}, input_rate_usd),
                output_rate_usd = COALESCE(${outputRateUsd}, output_rate_usd),
                flat_rate_usd = COALESCE(${flatRateUsd}, flat_rate_usd),
                notes = COALESCE(${notes}, notes),
                effective_from = NOW()
            WHERE id = ${id}
            RETURNING id, provider, model_or_channel, unit_type, input_rate_usd, output_rate_usd, flat_rate_usd, effective_from, notes
        `;

        if (!updated) {
            return c.json({ error: 'Rate not found' }, 404);
        }

        clearRateCardCache();

        return c.json({
            rate: {
                id: updated.id,
                provider: updated.provider,
                modelOrChannel: updated.model_or_channel,
                unitType: updated.unit_type,
                inputRateUsd: Number(updated.input_rate_usd),
                outputRateUsd: Number(updated.output_rate_usd),
                flatRateUsd: Number(updated.flat_rate_usd),
                effectiveFrom: updated.effective_from,
                notes: updated.notes,
            },
        });
    } catch (error) {
        console.error('[Costs] Update rate error:', error);
        return c.json({ error: 'Failed to update provider rate' }, 500);
    }
}

/**
 * POST /api/costs/reconcile-twilio
 * SU-only on-demand Twilio exact price reconciliation.
 */
export async function triggerTwilioReconcile(c: Context, sql: Sql) {
    try {
        const body = await getRequestBody(c).catch(() => ({}));
        const limit = typeof body?.limit === 'number' ? body.limit : 50;
        const minAgeMinutes = typeof body?.minAgeMinutes === 'number' ? body.minAgeMinutes : 0;
        const result = await reconcileTwilioUsageCosts(sql, { limit, minAgeMinutes });
        return c.json({ ok: true, ...result });
    } catch (error) {
        console.error('[Costs] Reconcile Twilio error:', error);
        return c.json({ error: 'Failed to reconcile Twilio usage' }, 500);
    }
}
