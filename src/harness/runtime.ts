import type { Sql } from 'postgres';
import {
    createHarnessDispatcher,
    createTwilioSmsAdapter,
    createTwilioWhatsAppAdapter,
    type ChannelAdapter,
    type Participant,
} from './channels.js';
import { PostgresHarnessStorage } from './postgres.js';
import { isEdgeBucketProcessorEnabled, processDueMediaJobsFromSql } from './media.js';
import { listConstructionProjectCoordinators } from './constructionScopes.js';
import { isHarnessNodeEnabled } from './rollout.js';
import { reconcileTwilioUsageCosts } from '../services/costTracker.js';
import { purgeExpiredRawCoordinates } from '../services/locationCheck.js';
import { processDueCarryoverSweeps, processDueSiteFollowups } from '../services/operationalMemory/workers.js';
import { processDueForemanRecaps } from '../services/operationalMemory/recap.js';
import type { CoordinationScope, Dispatcher, PackId, Tenant } from './types.js';
import {
    runHarnessTick,
    type CoordinatorScheduleTarget,
    type HarnessTickDependencies,
    type HarnessTickResult,
    type NodeTickConfig,
} from './tick.js';
import { constructionConfig } from './workflows.js';

const DEFAULT_CONSTRUCTION_CONFIG = constructionConfig.parse({
    workflows: [
        { template: 'work_log', revision: 1 },
        { template: 'collect_crew_hours', revision: 1 },
        { template: 'inspection_readiness', revision: 1 },
    ],
});

interface NodeRow {
    id: number;
    timezone: string | null;
}

interface ForemanRow {
    id: number;
    company_id: number;
    language_preference: string | null;
}

interface GoalScopeRow {
    node_id: number;
    pack_id: string;
    coordinator_id: number;
    scope_kind: CoordinationScope['scopeKind'];
    scope_ref: string;
}

export interface HarnessRuntimeOptions {
    storage?: HarnessTickDependencies['storage'];
    tenants?: NodeTickConfig[];
    clock?: () => Date;
    dispatcher?: Dispatcher;
    adapters?: Partial<Record<'whatsapp' | 'sms', ChannelAdapter>>;
    resolveParticipant?: (tenant: Tenant, memberId: number) => Promise<Participant | null> | Participant | null;
    constructionConfig?: NodeTickConfig['constructionConfig'];
    dispatchOptions?: HarnessTickDependencies['dispatchOptions'];
    policy?: HarnessTickDependencies['policy'];
    rules?: HarnessTickDependencies['rules'];
    reconcileUncertainIntent?: HarnessTickDependencies['reconcileUncertainIntent'];
}

function scopeKey(scope: CoordinationScope) {
    return `${scope.nodeId}:${scope.packId}:${scope.coordinatorId}:${scope.scopeKind}:${scope.scopeRef}`;
}

/**
 * Build one tick configuration per active tenant/pack from the canonical tables.
 * A node with a foreman but no goals still gets planning and digest schedules.
 */
export async function loadTenantTickConfigs(
    sql: Sql,
    options: Pick<HarnessRuntimeOptions, 'constructionConfig'> = {},
): Promise<NodeTickConfig[]> {
    const nodes = (await sql<NodeRow[]>`SELECT id, timezone FROM nodes ORDER BY id`)
        .filter(node => isHarnessNodeEnabled(node.id));
    if (nodes.length === 0) return [];

    const [foremen, projectCoordinators, adjacentPackScopes, relayScopes, projectRows] = await Promise.all([
        sql<ForemanRow[]>`
            SELECT id, company_id, language_preference
            FROM members
            WHERE member_kind = 'foreman' AND status = 'active'
            ORDER BY id
        `,
        listConstructionProjectCoordinators(sql),
        sql<GoalScopeRow[]>`
            SELECT DISTINCT node_id, pack_id, coordinator_id, scope_kind, scope_ref
            FROM coordination_goals
            WHERE pack_id <> 'construction' AND status IN ('draft', 'active', 'blocked', 'overdue')
            ORDER BY node_id, pack_id, coordinator_id, scope_kind, scope_ref
        `,
        sql<GoalScopeRow[]>`
            SELECT DISTINCT node_id, pack_id, coordinator_id, scope_kind, scope_ref
            FROM coordination_jobs
            WHERE pack_id = 'construction' AND scope_kind = 'project' AND scope_ref = 'relay'
                AND status IN ('OPEN', 'HELD')
        `,
        sql<{ id: number; node_id: number; name: string }[]>`
            SELECT id, node_id, name FROM projects WHERE is_active = true
        `,
    ]);
    const goalScopes: GoalScopeRow[] = [
        ...projectCoordinators.map(row => ({ ...row, pack_id: 'construction', scope_kind: 'project' as const })),
        ...adjacentPackScopes,
    ];

    const configs: NodeTickConfig[] = [];
    for (const node of nodes) {
        const nodeForemen = foremen.filter(foreman => foreman.company_id === node.id);
        const nodeGoals = goalScopes.filter(goal => goal.node_id === node.id);
        const packs = new Set<PackId>();
        for (const goal of nodeGoals) packs.add(goal.pack_id as PackId);
        const nodeRelays = relayScopes.filter(scope => scope.node_id === node.id);
        if (nodeForemen.length > 0 || nodeRelays.length > 0) packs.add('construction');

        for (const packId of packs) {
            const scopes = new Map<string, CoordinationScope>();
            const coordinatorMap = new Map<number, CoordinatorScheduleTarget>();

            for (const goal of nodeGoals.filter(item => item.pack_id === packId)) {
                const scope: CoordinationScope = {
                    nodeId: node.id,
                    packId,
                    coordinatorId: goal.coordinator_id,
                    scopeKind: goal.scope_kind,
                    scopeRef: goal.scope_ref,
                };
                scopes.set(scopeKey(scope), scope);
                const existing = coordinatorMap.get(goal.coordinator_id);
                if (existing) {
                    existing.scopes = [...(existing.scopes ?? []), scope];
                } else {
                    coordinatorMap.set(goal.coordinator_id, {
                        coordinatorId: goal.coordinator_id,
                        scopes: [scope],
                    });
                }
            }

            if (packId === 'construction') {
                for (const foreman of nodeForemen) {
                    coordinatorMap.set(foreman.id, {
                        coordinatorId: foreman.id,
                        language: foreman.language_preference,
                        scopes: coordinatorMap.get(foreman.id)?.scopes ?? [],
                    });
                }
                for (const relay of nodeRelays) {
                    const scope: CoordinationScope = {
                        nodeId: node.id,
                        packId,
                        coordinatorId: relay.coordinator_id,
                        scopeKind: relay.scope_kind,
                        scopeRef: relay.scope_ref,
                    };
                    scopes.set(scopeKey(scope), scope);
                }
            }

            const scopeNames: Record<string, string> = {};
            if (packId === 'construction') {
                for (const proj of projectRows) {
                    if (proj.node_id === node.id) {
                        scopeNames[String(proj.id)] = proj.name;
                    }
                }
            }

            configs.push({
                nodeId: node.id,
                packId,
                timeZone: node.timezone || 'UTC',
                constructionConfig: packId === 'construction'
                    ? (options.constructionConfig ?? DEFAULT_CONSTRUCTION_CONFIG)
                    : undefined,
                scopes: [...scopes.values()],
                scopeNames,
                coordinators: [...coordinatorMap.values()],
                schedules: packId === 'construction'
                    ? { enableWorkerDailyReceipt: true }
                    : {},
            });
        }
    }
    return configs;
}

export async function resolveMemberParticipant(
    sql: Sql,
    tenant: Tenant,
    memberId: number,
): Promise<Participant | null> {
    const [row] = await sql<{
        id: number;
        company_id: number;
        full_name: string | null;
        phone_number: string;
        language_preference: string | null;
        last_inbound_at: Date | string | null;
    }[]>`
        SELECT id, company_id, full_name, phone_number, language_preference, last_inbound_at
        FROM members WHERE id = ${memberId} AND company_id = ${tenant.nodeId} AND status = 'active'
    `;
    if (!row) return null;
    return {
        id: row.id,
        nodeId: row.company_id,
        fullName: row.full_name,
        phone: row.phone_number,
        language: row.language_preference,
        lastInboundAt: row.last_inbound_at,
    };
}

export function createDefaultChannelAdapters(): Partial<Record<'whatsapp' | 'sms', ChannelAdapter>> {
    return {
        whatsapp: createTwilioWhatsAppAdapter(),
        sms: createTwilioSmsAdapter(),
    };
}

/** Run the shared tick entry point against the live SQL composition. */
export async function runHarnessTickFromSql(
    sql: Sql,
    options: HarnessRuntimeOptions = {},
): Promise<HarnessTickResult> {
    const tenants = (options.tenants ?? await loadTenantTickConfigs(sql, options))
        .filter(tenant => isHarnessNodeEnabled(tenant.nodeId));
    if (tenants.length === 0) {
        return { ranAt: (options.clock?.() ?? new Date()).toISOString(), tenants: [] };
    }
    const storage = options.storage ?? new PostgresHarnessStorage(sql);
    const providerStorage = new PostgresHarnessStorage(sql);

    // When MEDIA_JOBS_RUNNER !== 'node' (default), the Supabase `process-bucket` Edge Function
    // handles media_jobs directly inside Postgres via the AFTER INSERT trigger.
    if (!isEdgeBucketProcessorEnabled()) {
        for (const tenant of tenants) {
            try {
                await processDueMediaJobsFromSql(sql, tenant, { clock: options.clock });
            } catch (error) {
                console.error('[HarnessMedia] Failed draining media jobs for tenant', tenant.nodeId, error);
            }
        }
    }

    const resolveParticipant = options.resolveParticipant ?? ((tenant, memberId) => resolveMemberParticipant(sql, tenant, memberId));
    const adapters = options.adapters ?? (options.dispatcher ? undefined : createDefaultChannelAdapters());
    const dispatcher = options.dispatcher ?? (adapters
        ? createHarnessDispatcher({ adapters, clock: options.clock, resolveParticipant, costSql: sql })
        : undefined);

    const tickResult = await runHarnessTick({
        storage,
        tenants,
        clock: options.clock,
        dispatcher,
        adapters: dispatcher ? undefined : adapters,
        resolveParticipant,
        dispatchOptions: options.dispatchOptions,
        policy: options.policy,
        rules: options.rules,
        reconcileUncertainIntent: options.reconcileUncertainIntent ?? (async (_intent, _now, attemptToken) => {
            const providerMessageId = await providerStorage.getProviderAcceptance(attemptToken);
            return providerMessageId ? { status: 'accepted', providerMessageId } : null;
        }),
    });

    // Reconcile estimated Twilio message spend against exact billed `price` from Twilio's Messages API.
    try {
        await reconcileTwilioUsageCosts(sql);
    } catch (error) {
        console.warn('[CostTracker] Twilio reconciliation skipped:', error);
    }

    // Purge raw latitude/longitude older than each company's location_retention_days while keeping audit status.
    try {
        await purgeExpiredRawCoordinates(sql, options.clock?.() ?? new Date());
    } catch (error) {
        console.warn('[LocationCheck] Retention purge skipped:', error);
    }

    // Operational Memory Phase 3 & 4: scheduled follow-ups, morning carryover, and multi-TZ EOD recaps.
    const opNow = options.clock?.() ?? new Date();
    try {
        await processDueCarryoverSweeps(sql, opNow);
    } catch (error) {
        console.warn('[OperationalMemory] Carryover sweep skipped:', error);
    }
    try {
        await processDueSiteFollowups(sql, { now: opNow });
    } catch (error) {
        console.warn('[OperationalMemory] Follow-up worker skipped:', error);
    }
    try {
        await processDueForemanRecaps(sql, { now: opNow });
    } catch (error) {
        console.warn('[OperationalMemory] EOD recap worker skipped:', error);
    }

    return tickResult;
}

let activeScheduler: ReturnType<typeof setInterval> | null = null;

/**
 * Start exactly one in-process scheduler for all tenants. Vercel deployments use the
 * `/api/internal/harness/tick` cron instead and leave this disabled.
 */
export function initHarnessScheduler(
    sql: Sql,
    options: HarnessRuntimeOptions & { intervalMs?: number } = {},
): ReturnType<typeof setInterval> | null {
    if (activeScheduler) return activeScheduler;
    const intervalMs = options.intervalMs
        ?? Number(process.env.HARNESS_TICK_INTERVAL_MS || 60_000);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        throw new RangeError('HARNESS_TICK_INTERVAL_MS must be a positive number');
    }

    const run = () => {
        runHarnessTickFromSql(sql, options).catch(error => {
            console.error('[HarnessScheduler] Tick failed', error);
        });
    };
    activeScheduler = setInterval(run, intervalMs);
    run();
    return activeScheduler;
}

export function stopHarnessScheduler(): void {
    if (!activeScheduler) return;
    clearInterval(activeScheduler);
    activeScheduler = null;
}

export { DEFAULT_CONSTRUCTION_CONFIG };
