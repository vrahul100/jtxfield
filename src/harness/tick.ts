import type { z } from 'zod';
import { collapseAuthoritativeEvidence } from '../services/foremanAgent/evaluators.js';
import {
    isQuietHours,
    zonedDayBounds,
    zonedHourMinute,
} from '../services/foremanAgent/time.js';
import {
    type ChannelAdapter,
    createHarnessDispatcher,
    type Participant,
} from './channels.js';
import {
    type DispatchDependencies,
    dispatchDueIntents,
    type DispatchOutcome,
} from './delivery.js';
import {
    collectConciergeDigestSections,
    runConciergeScrub,
    type ConciergeProcess,
    type DigestSection,
} from './concierge.js';
import { getDomainPack } from './pack.js';
import {
    type PackPolicyRule,
    parseJobDeliveryCorrelation,
    recordAcceptedNudge,
} from './policy.js';
import type {
    CoordinationDelivery,
    CoordinationGoal,
    CoordinationJob,
    HarnessStorage,
} from './storage.js';
import { normalizeLanguage, type Translator } from './translate.js';
import type {
    CoordinationScope,
    Dispatcher,
    OutboundIntent,
    PackId,
    Scope,
    SendResult,
    Tenant,
} from './types.js';
import type { constructionConfig } from './workflows.js';

export interface IntentReconciliationItem {
    intent: OutboundIntent;
    token: string;
}

export interface TickJobStorage {
    createJob?(job: CoordinationJob): Promise<boolean>;
    listJobs?(scope: CoordinationScope): Promise<CoordinationJob[]>;
    updateJobStatus?(
        scope: CoordinationScope,
        id: number,
        expectedStatus: CoordinationJob['status'],
        status: CoordinationJob['status'],
    ): Promise<boolean>;
    createDelivery?(delivery: CoordinationDelivery): Promise<boolean>;
    listDeliveries?(scope: CoordinationScope, jobId: number): Promise<CoordinationDelivery[]>;
    updateDelivery?(
        scope: CoordinationScope,
        id: number,
        expectedStatus: CoordinationDelivery['status'],
        change: Pick<CoordinationDelivery, 'status' | 'releaseAt' | 'providerMessageId'>,
    ): Promise<boolean>;
    listIntentReconciliations?(tenant: Tenant, limit: number): Promise<IntentReconciliationItem[]>;
    resolveIntentReconciliation?(
        reconciliation: IntentReconciliationItem,
        result: Exclude<SendResult, { status: 'unknown' }>,
        retryAt?: string,
    ): Promise<boolean>;
}

export type TickStorage = HarnessStorage & TickJobStorage;

export interface ReconciliationGap {
    key: string;
    tenant: Tenant;
    payload: unknown;
}

export interface DesiredStateRule {
    id: string;
    schedule: 'every_tick' | { localTime: string };
    findGaps(now: Date, context: { tenant: NodeTickConfig; storage: TickStorage }): Promise<ReconciliationGap[]>;
    reconcile(gap: ReconciliationGap, context: { now: Date; tenant: NodeTickConfig }): OutboundIntent | null;
}

export interface CoordinatorScheduleTarget {
    coordinatorId: number;
    language?: 'en' | 'es' | string | null;
    channel?: OutboundIntent['channel'];
    scopes?: CoordinationScope[];
}

export interface NodeScheduleOptions {
    enableMorningPlanning?: boolean;
    planningStartHour?: number;
    planningStartMinute?: number;
    planningEndHour?: number;
    planningCadence?: 'daily' | 'weekly';
    enableAfternoonDigest?: boolean;
    digestStartHour?: number;
    digestStartMinute?: number;
    digestEndHour?: number;
    emitEmptyDigest?: boolean;
    enableWorkerDailyReceipt?: boolean;
    workerReceiptStartHour?: number;
    workerReceiptStartMinute?: number;
    workerReceiptEndHour?: number;
}

export interface NodeTickConfig {
    nodeId: number;
    packId: PackId;
    timeZone: string;
    constructionConfig?: z.infer<typeof constructionConfig>;
    scopes?: CoordinationScope[];
    scopeNames?: Record<string, string>;
    coordinators?: CoordinatorScheduleTarget[];
    schedules?: NodeScheduleOptions;
    /** When false, skip clock-driven goal reconcile (policy/delivery unit tests). Default true. */
    enableGoalReconcile?: boolean;
    onSlaTimeout?: 'silent' | 'notify_coordinator' | 'escalate';
    onJobTimeout?: 'silent' | 'notify_coordinator' | 'escalate';
    notifyOnHeldExpiry?: boolean;
    escalationCoordinatorId?: number;
    coordinatorChannel?: OutboundIntent['channel'];
    packRules?: PackPolicyRule[];
}

export interface HarnessTickDependencies {
    storage: TickStorage;
    clock?: () => Date;
    dispatcher?: Dispatcher;
    adapters?: Partial<Record<OutboundIntent['channel'], ChannelAdapter>>;
    resolveParticipant?: (tenant: Tenant, memberId: number) => Promise<Participant | null> | Participant | null;
    translator?: Translator;
    tenants: NodeTickConfig[];
    policy?: DispatchDependencies['policy'];
    rules?: DesiredStateRule[];
    extraProcesses?: ConciergeProcess[];
    reconcileUncertainIntent?: (
        intent: OutboundIntent,
        now: Date,
        attemptToken: string,
    ) => Promise<Exclude<SendResult, { status: 'unknown' }> | null>;
    dispatchOptions?: {
        limit?: number;
        leaseMs?: number;
        retryDelayMs?: number;
    };
}

export interface TenantTickSummary {
    nodeId: number;
    packId: PackId;
    dispatched: DispatchOutcome[];
    reconciledCount: number;
    slaEnqueuedKeys: string[];
    expiredJobIds: number[];
    timedOutDeliveryIds: number[];
    scheduledEnqueuedKeys: string[];
}

export interface HarnessTickResult {
    ranAt: string;
    tenants: TenantTickSummary[];
}

function collectTenantScopes(config: NodeTickConfig): CoordinationScope[] {
    const map = new Map<string, CoordinationScope>();
    for (const s of config.scopes ?? []) {
        map.set(`${s.nodeId}:${s.packId}:${s.coordinatorId}:${s.scopeKind}:${s.scopeRef}`, s);
    }
    for (const coord of config.coordinators ?? []) {
        for (const s of coord.scopes ?? []) {
            map.set(`${s.nodeId}:${s.packId}:${s.coordinatorId}:${s.scopeKind}:${s.scopeRef}`, s);
        }
    }
    return [...map.values()];
}

function defaultCoordinatorScope(config: NodeTickConfig, coordinatorId: number): Scope {
    const coordTarget = config.coordinators?.find(c => c.coordinatorId === coordinatorId);
    const first = coordTarget?.scopes?.[0] ?? config.scopes?.find(s => s.coordinatorId === coordinatorId) ?? config.scopes?.[0];
    if (first) {
        return {
            nodeId: config.nodeId,
            packId: config.packId,
            scopeKind: first.scopeKind,
            scopeRef: first.scopeRef,
        };
    }
    return {
        nodeId: config.nodeId,
        packId: config.packId,
        scopeKind: 'project',
        scopeRef: 'portfolio',
    };
}

export async function syncDeliveryAfterOutcome(
    storage: TickStorage,
    scopes: CoordinationScope[],
    intent: OutboundIntent,
    outcome: DispatchOutcome,
): Promise<void> {
    if (!storage.listDeliveries || !storage.updateDelivery) return;

    const { jobId, deliveryId } = parseJobDeliveryCorrelation(intent);
    if (jobId === null && deliveryId === null) return;

    const candidateScopes = intent.coordinatorId !== undefined
        ? [{ ...intent, coordinatorId: intent.coordinatorId }, ...scopes]
        : scopes;

    const seenScopes = new Set<string>();
    for (const scope of candidateScopes) {
        const scopeId = `${scope.nodeId}:${scope.packId}:${scope.coordinatorId}:${scope.scopeKind}:${scope.scopeRef}`;
        if (seenScopes.has(scopeId)) continue;
        seenScopes.add(scopeId);

        const jobs = jobId !== null
            ? [{ id: jobId, status: 'HELD' as CoordinationJob['status'] }]
            : (storage.listJobs ? await storage.listJobs(scope) : []);

        for (const jobRef of jobs) {
            const deliveries = await storage.listDeliveries(scope, jobRef.id);
            const target = deliveryId !== null
                ? deliveries.find(d => d.id === deliveryId)
                : deliveries.find(d => d.recipientId === intent.recipientId && d.status === 'HELD');
            if (!target) continue;

            if (outcome.status === 'accepted' && target.status === 'HELD') {
                await storage.updateDelivery(scope, target.id, 'HELD', {
                    status: 'SENT',
                    releaseAt: target.releaseAt,
                    providerMessageId: outcome.providerMessageId,
                });
                if (storage.listJobs && storage.updateJobStatus) {
                    const currentJobs = await storage.listJobs(scope);
                    const fullJob = currentJobs.find(j => j.id === target.jobId);
                    if (fullJob?.status === 'HELD') {
                        await storage.updateJobStatus(scope, fullJob.id, 'HELD', 'OPEN');
                    }
                }
                return;
            }

            if (outcome.status === 'deferred' && target.status === 'HELD') {
                await storage.updateDelivery(scope, target.id, 'HELD', {
                    status: 'HELD',
                    releaseAt: outcome.retryAt,
                    providerMessageId: target.providerMessageId,
                });
                return;
            }

            if ((outcome.status === 'skipped' || outcome.status === 'rejected') && target.status === 'HELD') {
                const nextStatus = outcome.status === 'skipped'
                    && (outcome.reason === 'expired' || outcome.reason === 'deferral_past_deadline')
                    ? 'TIMED_OUT'
                    : 'SKIPPED_POLICY';
                await storage.updateDelivery(scope, target.id, 'HELD', {
                    status: nextStatus,
                    releaseAt: target.releaseAt,
                    providerMessageId: target.providerMessageId,
                });
                return;
            }
        }
    }
}

function formatPlanningPromptBody(
    activeGoals: CoordinationGoal[],
    localDateLabel: string,
    lang: string,
): string {
    const isEs = lang === 'es';
    if (activeGoals.length === 0) {
        return isEs
            ? '¿Qué quieres que logre la cuadrilla esta semana?'
            : 'What do you want the crew to get done this week?';
    }
    const items = activeGoals.map(g => `#${g.id} ${g.objective}`).join('; ');
    return isEs
        ? `Metas activas (${localDateLabel}): ${items}. ¿Qué cambió hoy?`
        : `Active goals (${localDateLabel}): ${items}. What has changed today?`;
}

function formatPortfolioDigestBody(
    goals: CoordinationGoal[],
    hoursByScope: Map<string, number>,
    localDateLabel: string,
    nowMs: number,
    lang: string,
    extraSections: readonly DigestSection[] = [],
): string {
    const isEs = lang === 'es';
    const completed = goals.filter(g => g.status === 'completed');
    const overdue = goals.filter(g =>
        g.status === 'overdue'
        || ((g.status === 'active' || g.status === 'blocked') && Date.parse(g.deadlineAt) <= nowMs));
    const open = goals.filter(g =>
        (g.status === 'active' || g.status === 'blocked') && Date.parse(g.deadlineAt) > nowMs);

    const lines: string[] = [
        isEs
            ? `Resumen de portafolio (${localDateLabel}):`
            : `Portfolio update (${localDateLabel}):`,
    ];

    for (const [scopeRef, hours] of hoursByScope.entries()) {
        lines.push(isEs ? `• Proyecto ${scopeRef}: ${hours}h registradas hoy` : `• Scope ${scopeRef}: ${hours}h logged today`);
    }
    if (completed.length > 0) {
        lines.push(
            (isEs ? 'Completadas: ' : 'Completed: ')
            + completed.map(g => `#${g.id} ${g.objective}`).join('; '),
        );
    }
    if (open.length > 0) {
        lines.push(
            (isEs ? 'Pendientes: ' : 'In progress: ')
            + open.map(g => `#${g.id} ${g.objective} (${g.status})`).join('; '),
        );
    }
    if (overdue.length > 0) {
        lines.push(
            (isEs ? 'Vencidas: ' : 'Overdue: ')
            + overdue.map(g => `#${g.id} ${g.objective}`).join('; '),
        );
    }
    for (const section of extraSections) {
        if (section.lines.length === 0) continue;
        lines.push(`${section.title}: ${section.lines.join('; ')}`);
    }
    if (goals.length === 0 && hoursByScope.size === 0 && extraSections.every(s => s.lines.length === 0)) {
        lines.push(isEs ? 'Sin metas activas hoy.' : 'No active goals today.');
    }

    return lines.join('\n');
}

export async function runHarnessTick(deps: HarnessTickDependencies): Promise<HarnessTickResult> {
    const clock = deps.clock ?? (() => new Date());
    const startTime = clock();
    const summaries: TenantTickSummary[] = [];

    for (const tenantConfig of deps.tenants) {
        const tenant: Tenant = { nodeId: tenantConfig.nodeId, packId: tenantConfig.packId };
        const scopes = collectTenantScopes(tenantConfig);

        const dispatcher: Dispatcher | undefined = deps.dispatcher ?? (
            deps.adapters && deps.resolveParticipant
                ? createHarnessDispatcher({
                    resolveParticipant: deps.resolveParticipant,
                    adapters: deps.adapters,
                    clock,
                    translator: deps.translator,
                })
                : undefined
        );
        if (!dispatcher) {
            throw new Error(`Tick requires either dispatcher or (adapters + resolveParticipant) for node ${tenant.nodeId}`);
        }

        const pack = getDomainPack(tenant.packId);
        const defaultPolicy = pack.createDispatchPolicy({
            storage: deps.storage,
            timeZone: tenantConfig.timeZone,
            constructionConfig: tenantConfig.constructionConfig,
            resolveParticipant: deps.resolveParticipant,
            adapters: deps.adapters,
            scopes,
            packRules: tenantConfig.packRules,
        });

        const effectivePolicy: DispatchDependencies['policy'] = deps.policy
            ? async (intent, ctx) => {
                // Always prevent sending for expired/cancelled parent jobs before invoking custom policy.
                const { jobId } = parseJobDeliveryCorrelation(intent);
                if (jobId !== null && intent.coordinatorId !== undefined && deps.storage.listJobs) {
                    const jobs = await deps.storage.listJobs({ ...intent, coordinatorId: intent.coordinatorId });
                    const job = jobs.find(j => j.id === jobId);
                    if (job) {
                        if (job.status === 'CANCELLED') return { kind: 'skip', reason: 'cancelled_job' };
                        if (job.status === 'COMPLETED') return { kind: 'skip', reason: 'completed_job' };
                        if (job.status === 'EXPIRED' || Date.parse(job.expiresAt) <= ctx.now.getTime()) {
                            return { kind: 'skip', reason: 'expired' };
                        }
                    }
                }
                return deps.policy!(intent, ctx);
            }
            : defaultPolicy;

        const onOutcome: NonNullable<DispatchDependencies['onOutcome']> = async (intent, outcome) => {
            const outcomeTime = clock();
            if (outcome.status === 'accepted' && intent.purpose === 'missing_fact') {
                const sessionDate = zonedDayBounds(tenantConfig.timeZone, outcomeTime).label;
                await recordAcceptedNudge(
                    deps.storage,
                    {
                        nodeId: intent.nodeId,
                        packId: intent.packId,
                        memberId: intent.recipientId,
                        sessionDate,
                    },
                    outcomeTime,
                );
            }
            await syncDeliveryAfterOutcome(deps.storage, scopes, intent, outcome);
        };

        const dispatchDeps: DispatchDependencies = {
            storage: deps.storage,
            dispatcher,
            clock,
            policy: effectivePolicy,
            onOutcome,
        };

        // Optional Step 0: Reconcile uncertain provider attempts when a provider verifier is configured
        let reconciledCount = 0;
        if (
            deps.reconcileUncertainIntent
            && deps.storage.listIntentReconciliations
            && deps.storage.resolveIntentReconciliation
        ) {
            const pendingReconciliations = await deps.storage.listIntentReconciliations(
                tenant,
                deps.dispatchOptions?.limit ?? 25,
            );
            for (const item of pendingReconciliations) {
                const now = clock();
                const verified = await deps.reconcileUncertainIntent(item.intent, now, item.token);
                if (!verified) continue; // Keep in 'reconcile' until provider state is known.

                const retryDelayMs = deps.dispatchOptions?.retryDelayMs ?? 60_000;
                const retryCandidate = now.getTime() + retryDelayMs;
                const retryAt = verified.status === 'rejected'
                    && verified.retryable
                    && retryCandidate < Date.parse(item.intent.expiresAt)
                    ? new Date(retryCandidate).toISOString()
                    : undefined;

                const resolved = await deps.storage.resolveIntentReconciliation(item, verified, retryAt);
                if (resolved) {
                    reconciledCount++;
                    if (verified.status === 'accepted') {
                        await onOutcome(item.intent, {
                            effectKey: item.intent.effectKey,
                            status: 'accepted',
                            providerMessageId: verified.providerMessageId,
                        });
                    }
                }
            }
        }

        // Sweep 0.5 — Ambient Concierge scrub: runs all registered pack processes
        // (goal checkpoints, worker daily receipts, plus any custom business processes)
        // with shared attention-budget coalescing per recipient.
        const scopeNameMap = tenantConfig.scopeNames
            ? new Map(Object.entries(tenantConfig.scopeNames))
            : undefined;
        const activeProcesses = [
            ...pack.processes,
            ...(deps.extraProcesses ?? []).filter(p => p.packId === '*' || p.packId === tenant.packId),
        ];
        const scheduledEnqueuedKeys: string[] = [];
        const scrubResult = await runConciergeScrub(activeProcesses, clock(), {
            storage: deps.storage,
            nodeId: tenantConfig.nodeId,
            packId: tenantConfig.packId,
            timeZone: tenantConfig.timeZone,
            scopes,
            scopeNames: scopeNameMap,
            enableGoalReconcile: tenantConfig.enableGoalReconcile,
            schedules: tenantConfig.schedules,
            resolveParticipant: deps.resolveParticipant,
            options: {
                config: tenantConfig.constructionConfig,
                timeZone: tenantConfig.timeZone,
            },
        });
        scheduledEnqueuedKeys.push(...scrubResult.enqueuedKeys);

        // Sweep 1 — Drain due & held outbound intents
        const dispatched: DispatchOutcome[] = [];
        dispatched.push(...(await dispatchDueIntents(tenant, dispatchDeps, deps.dispatchOptions)));

        // Sweep 2 — SLA timeouts & escalations
        const slaEnqueuedKeys: string[] = [];
        const onSla = tenantConfig.onSlaTimeout ?? 'notify_coordinator';
        if (onSla !== 'silent' && deps.storage.listJobs) {
            const now = clock();
            const nowMs = now.getTime();
            const nowIso = now.toISOString();

            for (const scope of scopes) {
                const jobs = await deps.storage.listJobs(scope);
                for (const job of jobs) {
                    if (job.status !== 'OPEN' && job.status !== 'HELD') continue;
                    if (!job.slaAt) continue;
                    if (Date.parse(job.slaAt) > nowMs || Date.parse(job.expiresAt) <= nowMs) continue;

                    const deliveries = deps.storage.listDeliveries
                        ? await deps.storage.listDeliveries(scope, job.id)
                        : [];
                    const outstanding = deliveries.filter(d => d.status === 'SENT' || d.status === 'HELD');
                    if (deliveries.length > 0 && outstanding.length === 0) continue;

                    const targetRecipientId = tenantConfig.escalationCoordinatorId ?? job.coordinatorId;
                    const channel = tenantConfig.coordinatorChannel ?? 'whatsapp';

                    if (outstanding.length > 0) {
                        for (const del of outstanding) {
                            const effectKey = `sla:job:${job.id}:delivery:${del.id}`;
                            const participant = deps.resolveParticipant
                                ? await deps.resolveParticipant(tenant, del.recipientId)
                                : null;
                            const who = participant?.fullName?.trim() || `member #${del.recipientId}`;
                            await deps.storage.enqueue({
                                nodeId: job.nodeId,
                                packId: job.packId,
                                scopeKind: job.scopeKind,
                                scopeRef: job.scopeRef,
                                version: 1,
                                effectKey,
                                goal: job.goal,
                                source: {
                                    provider: 'harness',
                                    accountId: `node-${job.nodeId}`,
                                    eventId: effectKey,
                                },
                                coordinatorId: job.coordinatorId,
                                correlationKey: `job:${job.id}:delivery:${del.id}`,
                                recipientId: targetRecipientId,
                                purpose: 'blocker',
                                channel,
                                body: `SLA overdue on ${job.scopeRef}: waiting on ${who}.`,
                                releaseAt: nowIso,
                                expiresAt: job.expiresAt,
                            });
                            slaEnqueuedKeys.push(effectKey);
                        }
                    } else {
                        const effectKey = `sla:job:${job.id}`;
                        await deps.storage.enqueue({
                            nodeId: job.nodeId,
                            packId: job.packId,
                            scopeKind: job.scopeKind,
                            scopeRef: job.scopeRef,
                            version: 1,
                            effectKey,
                            goal: job.goal,
                            source: {
                                provider: 'harness',
                                accountId: `node-${job.nodeId}`,
                                eventId: effectKey,
                            },
                            coordinatorId: job.coordinatorId,
                            correlationKey: `job:${job.id}`,
                            recipientId: targetRecipientId,
                            purpose: 'blocker',
                            channel,
                            body: `SLA overdue on ${job.scopeRef} (job #${job.id}).`,
                            releaseAt: nowIso,
                            expiresAt: job.expiresAt,
                        });
                        slaEnqueuedKeys.push(effectKey);
                    }
                }
            }
        }

        // Sweep 3 — Expire stale jobs & deliveries
        const expiredJobIds: number[] = [];
        const timedOutDeliveryIds: number[] = [];
        if (deps.storage.listJobs) {
            const now = clock();
            const nowMs = now.getTime();
            const nowIso = now.toISOString();

            for (const scope of scopes) {
                const jobs = await deps.storage.listJobs(scope);
                for (const job of jobs) {
                    if (job.status !== 'OPEN' && job.status !== 'HELD') continue;
                    if (Date.parse(job.expiresAt) > nowMs) continue;

                    const priorJobStatus = job.status;
                    const deliveries = deps.storage.listDeliveries
                        ? await deps.storage.listDeliveries(scope, job.id)
                        : [];
                    const outstandingRecipientIds: number[] = [];

                    for (const del of deliveries) {
                        if (del.status === 'HELD' || del.status === 'SENT') {
                            outstandingRecipientIds.push(del.recipientId);
                            if (deps.storage.updateDelivery) {
                                const updated = await deps.storage.updateDelivery(scope, del.id, del.status, {
                                    status: 'TIMED_OUT',
                                    releaseAt: del.releaseAt,
                                    providerMessageId: del.providerMessageId,
                                });
                                if (updated) timedOutDeliveryIds.push(del.id);
                            }
                        } else if (del.status === 'TIMED_OUT') {
                            outstandingRecipientIds.push(del.recipientId);
                        }
                    }

                    if (deps.storage.updateJobStatus) {
                        const expired = await deps.storage.updateJobStatus(scope, job.id, priorJobStatus, 'EXPIRED');
                        if (expired) expiredJobIds.push(job.id);
                    }

                    const onTimeout = tenantConfig.onJobTimeout ?? 'silent';
                    const shouldNotify = (onTimeout === 'notify_coordinator' || onTimeout === 'escalate')
                        && (priorJobStatus === 'OPEN' || tenantConfig.notifyOnHeldExpiry === true);

                    if (shouldNotify) {
                        const effectKey = `timeout:job:${job.id}`;
                        const names: string[] = [];
                        for (const memberId of [...new Set(outstandingRecipientIds)]) {
                            const p = deps.resolveParticipant
                                ? await deps.resolveParticipant(tenant, memberId)
                                : null;
                            names.push(p?.fullName?.trim() || `member #${memberId}`);
                        }
                        const outstandingText = names.length > 0 ? names.join(', ') : 'none';
                        await deps.storage.enqueue({
                            nodeId: job.nodeId,
                            packId: job.packId,
                            scopeKind: job.scopeKind,
                            scopeRef: job.scopeRef,
                            version: 1,
                            effectKey,
                            goal: job.goal,
                            source: {
                                provider: 'harness',
                                accountId: `node-${job.nodeId}`,
                                eventId: effectKey,
                            },
                            coordinatorId: job.coordinatorId,
                            correlationKey: `job:${job.id}`,
                            recipientId: onTimeout === 'escalate'
                                ? (tenantConfig.escalationCoordinatorId ?? job.coordinatorId)
                                : job.coordinatorId,
                            purpose: 'digest',
                            channel: tenantConfig.coordinatorChannel ?? 'whatsapp',
                            body: `Job #${job.id} on ${job.scopeRef} expired. Outstanding: ${outstandingText}.`,
                            releaseAt: nowIso,
                            expiresAt: new Date(nowMs + 8 * 60 * 60 * 1000).toISOString(),
                        });
                    }
                }
            }
        }

        // Sweep 4 — Pack schedules (morning planning prompts, afternoon digests, custom rules)
        const scheduleNow = clock();
        const scheduleNowMs = scheduleNow.getTime();
        const scheduleNowIso = scheduleNow.toISOString();

        if (!isQuietHours(tenantConfig.timeZone, scheduleNow)) {
            const localBounds = zonedDayBounds(tenantConfig.timeZone, scheduleNow);
            const { hour, minute } = zonedHourMinute(tenantConfig.timeZone, scheduleNow);
            const localMins = hour * 60 + minute;

            const schedOpts = tenantConfig.schedules ?? {};
            const planningEnabled = schedOpts.enableMorningPlanning !== false;
            const planningStart = (schedOpts.planningStartHour ?? 8) * 60 + (schedOpts.planningStartMinute ?? 0);
            const planningEnd = (schedOpts.planningEndHour ?? 12) * 60;

            const digestEnabled = schedOpts.enableAfternoonDigest !== false;
            const digestStart = (schedOpts.digestStartHour ?? 16) * 60 + (schedOpts.digestStartMinute ?? 0);
            const digestEnd = (schedOpts.digestEndHour ?? 18) * 60;

            const promptExpiry = localBounds.end.getTime() > scheduleNowMs
                ? localBounds.end.toISOString()
                : new Date(scheduleNowMs + 4 * 60 * 60 * 1000).toISOString();

            for (const coord of tenantConfig.coordinators ?? []) {
                const coordScopes = coord.scopes
                    ?? scopes.filter(s => s.coordinatorId === coord.coordinatorId);
                const allGoals: CoordinationGoal[] = [];
                for (const s of coordScopes) {
                    allGoals.push(...(await deps.storage.listGoals(s)));
                }

                let coordLang = normalizeLanguage(coord.language);
                if (!coord.language && deps.resolveParticipant) {
                    const p = await deps.resolveParticipant(tenant, coord.coordinatorId);
                    if (p?.language) coordLang = normalizeLanguage(p.language);
                }
                const baseScope = defaultCoordinatorScope(tenantConfig, coord.coordinatorId);
                const channel = coord.channel ?? tenantConfig.coordinatorChannel ?? 'whatsapp';

                if (planningEnabled && localMins >= planningStart && localMins < planningEnd) {
                    const activeInPeriod = allGoals.filter(g =>
                        (g.status === 'active' || g.status === 'blocked')
                        && g.period.startsOn <= localBounds.label
                        && g.period.endsOn >= localBounds.label);
                    const periodKey = schedOpts.planningCadence === 'weekly' && activeInPeriod[0]
                        ? activeInPeriod[0].period.startsOn
                        : localBounds.label;

                    const effectKey = `planning:${tenant.nodeId}:${tenant.packId}:coordinator:${coord.coordinatorId}:period:${periodKey}`;
                    await deps.storage.enqueue({
                        ...baseScope,
                        version: 1,
                        effectKey,
                        goal: null,
                        source: {
                            provider: 'harness',
                            accountId: `node-${tenant.nodeId}`,
                            eventId: effectKey,
                        },
                        coordinatorId: coord.coordinatorId,
                        recipientId: coord.coordinatorId,
                        purpose: 'planning',
                        channel,
                        body: formatPlanningPromptBody(activeInPeriod, localBounds.label, coordLang),
                        releaseAt: scheduleNowIso,
                        expiresAt: promptExpiry,
                    });
                    scheduledEnqueuedKeys.push(effectKey);
                }

                const hasDueGoalCheckpoint = allGoals.some(g =>
                    (g.status === 'active' || g.status === 'blocked')
                    && g.nextCheckpointAt !== null
                    && Date.parse(g.nextCheckpointAt) <= scheduleNowMs);
                const inDigestWindow = localMins >= digestStart && localMins < digestEnd;

                if (digestEnabled && (inDigestWindow || hasDueGoalCheckpoint)) {
                    if (allGoals.length > 0 || schedOpts.emitEmptyDigest) {
                        const hoursByScope = new Map<string, number>();
                        for (const s of coordScopes) {
                            const { active } = collapseAuthoritativeEvidence(await deps.storage.listEvidence(s));
                            const todayHours = active
                                .filter(ev => ev.hours !== null && ev.effectiveDate === localBounds.label)
                                .reduce((sum, ev) => sum + (ev.hours ?? 0), 0);
                            if (todayHours > 0) {
                                hoursByScope.set(s.scopeRef, (hoursByScope.get(s.scopeRef) ?? 0) + todayHours);
                            }
                        }

                        const digestSections = await collectConciergeDigestSections(activeProcesses, {
                            storage: deps.storage,
                            tenant,
                            recipientId: coord.coordinatorId,
                            recipientRole: 'coordinator',
                            scopes: coordScopes,
                            scopeNames: scopeNameMap,
                            localDate: localBounds.label,
                            language: coordLang === 'es' ? 'es' : 'en',
                            now: scheduleNow,
                        });

                        const effectKey = `digest:${tenant.nodeId}:${tenant.packId}:coordinator:${coord.coordinatorId}:date:${localBounds.label}`;
                        await deps.storage.enqueue({
                            ...baseScope,
                            version: 1,
                            effectKey,
                            goal: null,
                            source: {
                                provider: 'harness',
                                accountId: `node-${tenant.nodeId}`,
                                eventId: effectKey,
                            },
                            coordinatorId: coord.coordinatorId,
                            recipientId: coord.coordinatorId,
                            purpose: 'digest',
                            channel,
                            body: formatPortfolioDigestBody(
                                allGoals,
                                hoursByScope,
                                localBounds.label,
                                scheduleNowMs,
                                coordLang,
                                digestSections,
                            ),
                            releaseAt: scheduleNowIso,
                            expiresAt: promptExpiry,
                        });
                        scheduledEnqueuedKeys.push(effectKey);
                    }
                }
            }
        }

        if (deps.rules) {
            const ruleNow = clock();
            const { hour, minute } = zonedHourMinute(tenantConfig.timeZone, ruleNow);
            const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
            for (const rule of deps.rules) {
                const due = rule.schedule === 'every_tick' || rule.schedule.localTime === hhmm;
                if (!due) continue;
                const gaps = await rule.findGaps(ruleNow, { tenant: tenantConfig, storage: deps.storage });
                for (const gap of gaps) {
                    const proposed = rule.reconcile(gap, { now: ruleNow, tenant: tenantConfig });
                    if (proposed) {
                        await deps.storage.enqueue(proposed);
                        scheduledEnqueuedKeys.push(proposed.effectKey);
                    }
                }
            }
        }

        // Post-sweep drain: dispatch any immediate SLA, timeout, or scheduled intents enqueued during Sweeps 2–4
        dispatched.push(...(await dispatchDueIntents(tenant, dispatchDeps, deps.dispatchOptions)));

        summaries.push({
            nodeId: tenant.nodeId,
            packId: tenant.packId,
            dispatched,
            reconciledCount,
            slaEnqueuedKeys,
            expiredJobIds,
            timedOutDeliveryIds,
            scheduledEnqueuedKeys,
        });
    }

    return {
        ranAt: startTime.toISOString(),
        tenants: summaries,
    };
}
