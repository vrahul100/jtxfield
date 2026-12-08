import { describe, expect, it, vi } from 'vitest';
import {
    type ChannelAdapter,
    classifyTwilioOutcome,
    createTwilioWhatsAppAdapter,
    type Participant,
    type TransportPolicyContext,
    type TwilioTransportRequest,
    type TwilioTransportResult,
    type WhatsAppTemplateCatalog,
} from '../../src/harness/channels.js';
import {
    applyActorSnooze,
    batchWorkerPrompts,
    combineMissingFieldsPrompt,
    getMissingWorkLogFields,
    parseSnoozeCommand,
} from '../../src/harness/policy.js';
import type {
    CoordinationDelivery,
    CoordinationJob,
    IntentClaim,
} from '../../src/harness/storage.js';
import {
    type IntentReconciliationItem,
    runHarnessTick,
    type TickStorage,
} from '../../src/harness/tick.js';
import {
    createTranslator,
    translateInboundReply,
    translateOutbound,
} from '../../src/harness/translate.js';
import type {
    CoordinationScope,
    OutboundIntent,
    SendResult,
    Tenant,
} from '../../src/harness/types.js';
import { constructionConfig, resolveWorkflow } from '../../src/harness/workflows.js';
import { FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

function coordinationScopeKey(scope: CoordinationScope): string {
    return `${scope.nodeId}:${scope.packId}:${scope.coordinatorId}:${scope.scopeKind}:${scope.scopeRef}`;
}

function tenantEffectKey(tenant: Tenant, effectKey: string): string {
    return `${tenant.nodeId}:${tenant.packId}:${effectKey}`;
}

class TestTickStorage extends FakeHarnessStorage implements TickStorage {
    private jobs = new Map<string, CoordinationJob>();
    private jobIdempotencyKeys = new Set<string>();
    private deliveries = new Map<string, CoordinationDelivery>();
    private activeClaims = new Map<string, IntentClaim>();
    private reconciliations = new Map<string, IntentReconciliationItem>();

    async createJob(job: CoordinationJob): Promise<boolean> {
        const key = `${coordinationScopeKey(job)}:job:${job.id}`;
        const idemKey = `${job.nodeId}:${job.packId}:${job.idempotencyKey}`;
        if (this.jobs.has(key) || this.jobIdempotencyKeys.has(idemKey)) return false;
        this.jobs.set(key, structuredClone(job));
        this.jobIdempotencyKeys.add(idemKey);
        return true;
    }

    async listJobs(scope: CoordinationScope): Promise<CoordinationJob[]> {
        const prefix = `${coordinationScopeKey(scope)}:job:`;
        const matches: CoordinationJob[] = [];
        for (const [key, job] of this.jobs.entries()) {
            if (key.startsWith(prefix)) matches.push(structuredClone(job));
        }
        return matches.sort((a, b) => a.id - b.id);
    }

    async updateJobStatus(
        scope: CoordinationScope,
        id: number,
        expectedStatus: CoordinationJob['status'],
        status: CoordinationJob['status'],
    ): Promise<boolean> {
        const key = `${coordinationScopeKey(scope)}:job:${id}`;
        const current = this.jobs.get(key);
        if (!current || current.status !== expectedStatus) return false;
        this.jobs.set(key, { ...current, status });
        return true;
    }

    async createDelivery(delivery: CoordinationDelivery): Promise<boolean> {
        const key = `${coordinationScopeKey(delivery)}:delivery:${delivery.id}`;
        if (this.deliveries.has(key)) return false;
        this.deliveries.set(key, structuredClone(delivery));
        return true;
    }

    async listDeliveries(scope: CoordinationScope, jobId: number): Promise<CoordinationDelivery[]> {
        const prefix = `${coordinationScopeKey(scope)}:delivery:`;
        const matches: CoordinationDelivery[] = [];
        for (const [key, delivery] of this.deliveries.entries()) {
            if (key.startsWith(prefix) && delivery.jobId === jobId) {
                matches.push(structuredClone(delivery));
            }
        }
        return matches.sort((a, b) => a.id - b.id);
    }

    async updateDelivery(
        scope: CoordinationScope,
        id: number,
        expectedStatus: CoordinationDelivery['status'],
        change: Pick<CoordinationDelivery, 'status' | 'releaseAt' | 'providerMessageId'>,
    ): Promise<boolean> {
        const key = `${coordinationScopeKey(scope)}:delivery:${id}`;
        const current = this.deliveries.get(key);
        if (!current || current.status !== expectedStatus) return false;
        this.deliveries.set(key, {
            ...current,
            status: change.status,
            releaseAt: change.releaseAt,
            providerMessageId: change.providerMessageId,
        });
        return true;
    }

    override async claimDueIntents(
        tenant: Tenant,
        now: string,
        leaseUntil: string,
        limit: number,
    ): Promise<IntentClaim[]> {
        const nowMs = Date.parse(now);
        for (const [key, claim] of this.activeClaims.entries()) {
            if (
                claim.intent.nodeId === tenant.nodeId
                && claim.intent.packId === tenant.packId
                && Date.parse(claim.leaseUntil) <= nowMs
            ) {
                this.activeClaims.delete(key);
                this.reconciliations.set(key, { intent: structuredClone(claim.intent), token: claim.token });
            }
        }
        const claims = await super.claimDueIntents(tenant, now, leaseUntil, limit);
        for (const claim of claims) {
            this.activeClaims.set(tenantEffectKey(claim.intent, claim.intent.effectKey), structuredClone(claim));
        }
        return claims;
    }

    override async completeIntent(
        claim: IntentClaim,
        now: string,
        result: SendResult,
        retryAt?: string,
    ): Promise<boolean> {
        const ok = await super.completeIntent(claim, now, result, retryAt);
        if (!ok) return false;
        const key = tenantEffectKey(claim.intent, claim.intent.effectKey);
        this.activeClaims.delete(key);
        if (result.status === 'unknown') {
            this.reconciliations.set(key, { intent: structuredClone(claim.intent), token: claim.token });
        }
        return true;
    }

    async listIntentReconciliations(tenant: Tenant, limit: number): Promise<IntentReconciliationItem[]> {
        const items: IntentReconciliationItem[] = [];
        for (const item of this.reconciliations.values()) {
            if (item.intent.nodeId === tenant.nodeId && item.intent.packId === tenant.packId) {
                items.push(structuredClone(item));
            }
            if (items.length >= limit) break;
        }
        return items;
    }

    async resolveIntentReconciliation(
        reconciliation: IntentReconciliationItem,
        _result: Exclude<SendResult, { status: 'unknown' }>,
        _retryAt?: string,
    ): Promise<boolean> {
        const key = tenantEffectKey(reconciliation.intent, reconciliation.intent.effectKey);
        const existing = this.reconciliations.get(key);
        if (!existing || existing.token !== reconciliation.token) return false;
        this.reconciliations.delete(key);
        return true;
    }
}

interface FakeWhatsAppAdapterOptions {
    templates?: WhatsAppTemplateCatalog;
    outcomes?: Array<TwilioTransportResult | Error>;
    delayMs?: number;
}

function createFakeWhatsAppChannel(options: FakeWhatsAppAdapterOptions = {}) {
    const sentFreeform: Array<{ to: string; body: string }> = [];
    const sentTemplates: Array<{ to: string; templateKey: string; variables: Record<string, string> }> = [];
    const policyCalls: Array<{ recipient: Participant; now: Date; context?: TransportPolicyContext }> = [];
    let callIndex = 0;

    const baseAdapter = createTwilioWhatsAppAdapter({
        templates: options.templates ?? {
            default: { en: 'HX_DEFAULT_EN', es: 'HX_DEFAULT_ES' },
            relay: { en: 'HX_RELAY_EN', es: 'HX_RELAY_ES' },
            missing_fact: { en: 'HX_MISSING_EN', es: 'HX_MISSING_ES' },
        },
        transport: async (req: TwilioTransportRequest) => {
            if (options.delayMs && options.delayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, options.delayMs));
            }
            if (req.kind === 'freeform') {
                sentFreeform.push({ to: req.to, body: req.body });
            } else {
                sentTemplates.push({
                    to: req.to,
                    templateKey: req.templateKey,
                    variables: structuredClone(req.variables),
                });
            }
            const index = callIndex++;
            const next = options.outcomes?.[index];
            if (next instanceof Error) throw next;
            if (next) return next;
            return { ok: true, sid: `SM_FAKE_${index + 1}` };
        },
    });

    const adapter: ChannelAdapter = {
        channel: 'whatsapp',
        evaluateTransportPolicy(recipient, now, context) {
            policyCalls.push({ recipient, now, context });
            return baseAdapter.evaluateTransportPolicy(recipient, now, context);
        },
        sendFreeform(to, body) {
            return baseAdapter.sendFreeform(to, body);
        },
        sendTemplate(to, templateKey, variables) {
            return baseAdapter.sendTemplate!(to, templateKey, variables);
        },
    };

    return { adapter, sentFreeform, sentTemplates, policyCalls };
}

describe('M4 Harness Policy, Channel Adapters, Translation & Tick Service', () => {
    it('Worked Use Case D Row 1: 20:30 quiet-hours hold with 8h TTL expires at 04:30 -> job EXPIRED, delivery TIMED_OUT, zero pings', async () => {
        const fixture = twoProjects();
        const storage = new TestTickStorage();
        const { adapter, sentFreeform, sentTemplates } = createFakeWhatsAppChannel();

        const participants = new Map<number, Participant>([
            [10, { id: 10, fullName: 'Sam Foreman', phone: '+15550100', language: 'en', lastInboundAt: '2026-11-26T06:00:00.000Z' }],
            [21, { id: 21, fullName: 'Carlos Diaz', phone: '+15550121', language: 'es', lastInboundAt: '2026-11-24T12:00:00.000Z' }],
        ]);

        const job: CoordinationJob = {
            ...fixture.cityHall,
            id: 101,
            workflow: fixture.hoursGoal.workflow,
            goal: { id: fixture.hoursGoal.id, revision: fixture.hoursGoal.revision },
            idempotencyKey: 'job-row-1-2030',
            status: 'HELD',
            expiresAt: '2026-11-26T04:30:00.000Z', // 20:30 + 8h TTL
            slaAt: null,
        };
        const delivery: CoordinationDelivery = {
            ...fixture.cityHall,
            id: 201,
            jobId: job.id,
            recipientId: 21,
            channel: 'whatsapp',
            status: 'HELD',
            releaseAt: '2026-11-26T06:30:00.000Z',
            providerMessageId: null,
        };

        await storage.saveGoal(fixture.hoursGoal, null);
        await storage.createJob(job);
        await storage.createDelivery(delivery);

        // Intent 1: Held at 20:30 until 06:30, carrying the 04:30 job TTL (filtered at claimDueIntents).
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'job:101:delivery:201',
            correlationKey: 'job:101:delivery:201',
            purpose: 'relay',
            releaseAt: '2026-11-26T06:30:00.000Z',
            expiresAt: '2026-11-26T04:30:00.000Z',
        });

        // Intent 2: Delayed-sweep guard check — even if an intent envelope had a later expiresAt,
        // Sweep 1 rechecks the parent CoordinationJob expiry (04:30 <= 06:30) before Sweep 3 runs.
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'job:101:delivery:201:delayed-sweep-check',
            correlationKey: 'job:101:delivery:201',
            purpose: 'relay',
            releaseAt: '2026-11-26T06:30:00.000Z',
            expiresAt: '2026-11-26T09:00:00.000Z',
        });

        const result = await runHarnessTick({
            storage,
            adapters: { whatsapp: adapter },
            resolveParticipant: (_tenant, memberId) => participants.get(memberId) ?? null,
            clock: () => new Date('2026-11-26T06:30:00.000Z'),
            tenants: [{
                nodeId: fixture.cityHall.nodeId,
                packId: fixture.cityHall.packId,
                enableGoalReconcile: false,
                timeZone: 'UTC',
                scopes: [fixture.cityHall],
            }],
        });

        expect(sentFreeform).toHaveLength(0);
        expect(sentTemplates).toHaveLength(0);
        expect(result.tenants[0].dispatched).toEqual([
            { effectKey: 'job:101:delivery:201:delayed-sweep-check', status: 'skipped', reason: 'expired' },
        ]);
        expect(result.tenants[0].expiredJobIds).toEqual([101]);

        const [updatedJob] = await storage.listJobs(fixture.cityHall);
        const [updatedDelivery] = await storage.listDeliveries(fixture.cityHall, 101);
        expect(updatedJob.status).toBe('EXPIRED');
        expect(updatedDelivery.status).toBe('TIMED_OUT');
        expect(updatedDelivery.providerMessageId).toBeNull();
    });

    it('Worked Use Case D Row 2: 23:00 hold defers to 06:30, remains valid until 07:00, translates & sends localized template, marks delivery SENT', async () => {
        const fixture = twoProjects();
        const storage = new TestTickStorage();
        const { adapter, sentFreeform, sentTemplates } = createFakeWhatsAppChannel({
            templates: {
                relay: { en: 'HX_RELAY_EN', es: 'HX_RELAY_ES' },
            },
            outcomes: [{ ok: true, sid: 'SM_TEMPLATE_0630' }],
        });

        const participants = new Map<number, Participant>([
            [10, { id: 10, fullName: 'Sam Foreman', phone: '+15550100', language: 'en', lastInboundAt: '2026-11-25T22:55:00.000Z' }],
            // Last inbound > 24h before 06:30 -> WhatsApp freeform window is closed!
            [21, { id: 21, fullName: 'Carlos Diaz', phone: '+15550121', language: 'es', lastInboundAt: '2026-11-24T18:00:00.000Z' }],
        ]);

        const translator = createTranslator({
            complete: vi.fn(async () => JSON.stringify({
                translation: '¿Cuántas horas tomó el entramado en City Hall (#11)?',
            })),
        });

        const job: CoordinationJob = {
            ...fixture.cityHall,
            id: 102,
            workflow: fixture.hoursGoal.workflow,
            goal: { id: fixture.hoursGoal.id, revision: fixture.hoursGoal.revision },
            idempotencyKey: 'job-row-2-2300',
            status: 'HELD',
            expiresAt: '2026-11-26T07:00:00.000Z', // 23:00 + 8h TTL -> valid at 06:30
            slaAt: null,
        };
        const delivery: CoordinationDelivery = {
            ...fixture.cityHall,
            id: 202,
            jobId: job.id,
            recipientId: 21,
            channel: 'whatsapp',
            status: 'HELD',
            releaseAt: '2026-11-25T23:00:00.000Z',
            providerMessageId: null,
        };

        await storage.saveGoal(fixture.hoursGoal, null);
        await storage.createJob(job);
        await storage.createDelivery(delivery);
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'job:102:delivery:202',
            correlationKey: 'job:102:delivery:202',
            purpose: 'relay',
            body: 'How many hours did framing take on City Hall (#11)?',
            releaseAt: '2026-11-25T23:00:00.000Z',
            expiresAt: '2026-11-26T07:00:00.000Z',
        });

        let tickTime = '2026-11-25T23:00:00.000Z';
        const tick = () => runHarnessTick({
            storage,
            // No dispatcher override: exercises createHarnessDispatcher + ChannelAdapter.sendTemplate!
            adapters: { whatsapp: adapter },
            resolveParticipant: (_tenant, memberId) => participants.get(memberId) ?? null,
            translator,
            clock: () => new Date(tickTime),
            tenants: [{
                nodeId: fixture.cityHall.nodeId,
                packId: fixture.cityHall.packId,
                enableGoalReconcile: false,
                timeZone: 'UTC',
                scopes: [fixture.cityHall],
            }],
        });

        // 23:00 tick: held during quiet hours until 06:30
        const nightTick = await tick();
        expect(nightTick.tenants[0].dispatched).toEqual([{
            effectKey: 'job:102:delivery:202',
            status: 'deferred',
            reason: 'quiet_hours',
            retryAt: '2026-11-26T06:30:00.000Z',
        }]);
        expect(sentFreeform).toHaveLength(0);
        expect(sentTemplates).toHaveLength(0);

        const [heldDelivery] = await storage.listDeliveries(fixture.cityHall, 102);
        expect(heldDelivery.status).toBe('HELD');
        expect(heldDelivery.releaseAt).toBe('2026-11-26T06:30:00.000Z');

        // 06:30 morning tick: job still valid until 07:00, freeform window closed -> localized ES template sent
        tickTime = '2026-11-26T06:30:00.000Z';
        const morningTick = await tick();
        expect(morningTick.tenants[0].dispatched).toEqual([{
            effectKey: 'job:102:delivery:202',
            status: 'accepted',
            providerMessageId: 'SM_TEMPLATE_0630',
        }]);
        expect(sentFreeform).toHaveLength(0);
        expect(sentTemplates).toEqual([{
            to: '+15550121',
            templateKey: 'HX_RELAY_ES',
            variables: {
                '1': 'Carlos Diaz',
                '2': '¿Cuántas horas tomó el entramado en City Hall (#11)?',
                '3': '102',
            },
        }]);

        const [sentDelivery] = await storage.listDeliveries(fixture.cityHall, 102);
        const [openJob] = await storage.listJobs(fixture.cityHall);
        expect(sentDelivery.status).toBe('SENT');
        expect(sentDelivery.providerMessageId).toBe('SM_TEMPLATE_0630');
        expect(openJob.status).toBe('OPEN');
    });

    it.each([
        ['unknown_status', { status: 'unknown' } as TwilioTransportResult],
        ['network_timeout', new Error('Request timed out after POST')],
    ])('Worked Use Case D Crash Variant (%s): holds in reconcile without blind resend until provider evidence resolves', async (_label, failure) => {
        const fixture = twoProjects();
        const storage = new TestTickStorage();
        const { adapter, sentTemplates } = createFakeWhatsAppChannel({
            outcomes: [failure, { ok: true, sid: 'SHOULD_NOT_BE_CALLED' }],
        });

        const job: CoordinationJob = {
            ...fixture.cityHall,
            id: 103,
            workflow: fixture.hoursGoal.workflow,
            goal: { id: fixture.hoursGoal.id, revision: fixture.hoursGoal.revision },
            idempotencyKey: 'job-crash-variant',
            status: 'HELD',
            expiresAt: '2026-11-26T07:00:00.000Z',
            slaAt: null,
        };
        const delivery: CoordinationDelivery = {
            ...fixture.cityHall,
            id: 203,
            jobId: job.id,
            recipientId: 21,
            channel: 'whatsapp',
            status: 'HELD',
            releaseAt: '2026-11-26T06:30:00.000Z',
            providerMessageId: null,
        };

        await storage.saveGoal(fixture.hoursGoal, null);
        await storage.createJob(job);
        await storage.createDelivery(delivery);
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'job:103:delivery:203',
            correlationKey: 'job:103:delivery:203',
            purpose: 'relay',
            releaseAt: '2026-11-26T06:30:00.000Z',
            expiresAt: '2026-11-26T07:00:00.000Z',
        });

        let tickTime = '2026-11-26T06:30:00.000Z';
        let verifiedOutcome: Exclude<SendResult, { status: 'unknown' }> | null = null;
        const runTick = () => runHarnessTick({
            storage,
            adapters: { whatsapp: adapter },
            resolveParticipant: () => ({
                id: 21,
                fullName: 'Carlos Diaz',
                phone: '+15550121',
                language: 'es',
                lastInboundAt: null,
            }),
            reconcileUncertainIntent: async () => verifiedOutcome,
            clock: () => new Date(tickTime),
            tenants: [{
                nodeId: fixture.cityHall.nodeId,
                packId: fixture.cityHall.packId,
                enableGoalReconcile: false,
                timeZone: 'UTC',
                scopes: [fixture.cityHall],
            }],
        });

        // 06:30 tick: provider acceptance uncertain -> reconciliation_required
        const first = await runTick();
        expect(first.tenants[0].dispatched).toEqual([{
            effectKey: 'job:103:delivery:203',
            status: 'reconciliation_required',
        }]);
        expect(sentTemplates).toHaveLength(1);
        expect((await storage.listIntentReconciliations(fixture.cityHall, 10))).toHaveLength(1);

        // 06:35 tick without reconciliation evidence: held in reconcile, zero duplicate sends!
        tickTime = '2026-11-26T06:35:00.000Z';
        const second = await runTick();
        expect(second.tenants[0].dispatched).toEqual([]);
        expect(second.tenants[0].reconciledCount).toBe(0);
        expect(sentTemplates).toHaveLength(1);
        expect((await storage.listDeliveries(fixture.cityHall, 103))[0].status).toBe('HELD');

        // 06:40 tick after provider reconciliation confirms original send succeeded: updates delivery without resending!
        tickTime = '2026-11-26T06:40:00.000Z';
        verifiedOutcome = { status: 'accepted', providerMessageId: 'SM_RECONCILED_203' };
        const third = await runTick();
        expect(third.tenants[0].reconciledCount).toBe(1);
        expect(third.tenants[0].dispatched).toEqual([]);
        expect(sentTemplates).toHaveLength(1);

        const [reconciledDelivery] = await storage.listDeliveries(fixture.cityHall, 103);
        expect(reconciledDelivery.status).toBe('SENT');
        expect(reconciledDelivery.providerMessageId).toBe('SM_RECONCILED_203');
    });

    it('Qualifying EvidenceEvent arriving before tick suppresses queued missing_fact nudge (hours & readiness)', async () => {
        const fixture = twoProjects();
        const storage = new TestTickStorage();
        const { adapter, sentFreeform, sentTemplates } = createFakeWhatsAppChannel();

        await storage.saveGoal(fixture.hoursGoal, null);
        await storage.saveGoal(fixture.readinessGoal, null);

        // Queued hours nudge on City Hall (recipient 21) + queued readiness nudge on Westside (lead 22)
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'goal:2:1:member:21:checkpoint:2026-11-25',
            releaseAt: '2026-11-26T08:00:00.000Z',
            expiresAt: '2026-11-26T16:00:00.000Z',
        });
        await storage.enqueue({
            ...fixture.westside,
            version: 1,
            effectKey: 'goal:1:1:member:22:checkpoint:2026-11-25',
            goal: { id: fixture.readinessGoal.id, revision: fixture.readinessGoal.revision },
            source: { provider: 'harness', accountId: 'construction-fixture', eventId: 'westside-check' },
            recipientId: 22,
            purpose: 'missing_fact',
            channel: 'whatsapp',
            body: 'Is Westside framing ready for inspection?',
            releaseAt: '2026-11-26T08:00:00.000Z',
            expiresAt: '2026-11-26T16:00:00.000Z',
        });

        // Worker 21 logs qualifying hours on City Hall; Lead 22 confirms readiness on Westside before the tick runs
        await storage.appendEvidence({
            ...fixture.report,
            actorId: 21,
            effectiveDate: '2026-11-25',
            hours: 4,
        });
        await storage.appendEvidence({
            ...fixture.report,
            ...fixture.westside,
            record: { kind: 'checkin', id: 55, revision: 1 },
            actorId: 22,
            hours: null,
            blocker: null,
            readiness: { milestone: 'inspection', ready: true },
        });

        const result = await runHarnessTick({
            storage,
            adapters: { whatsapp: adapter },
            resolveParticipant: (_tenant, memberId) => ({
                id: memberId,
                phone: `+155501${memberId}`,
                language: 'en',
                lastInboundAt: '2026-11-26T07:50:00.000Z',
            }),
            clock: () => new Date('2026-11-26T08:00:00.000Z'),
            tenants: [{
                nodeId: fixture.cityHall.nodeId,
                packId: fixture.cityHall.packId,
                enableGoalReconcile: false,
                timeZone: 'UTC',
                scopes: [fixture.cityHall, fixture.westside],
            }],
        });

        expect(result.tenants[0].dispatched).toEqual([
            { effectKey: 'goal:2:1:member:21:checkpoint:2026-11-25', status: 'skipped', reason: 'evidence_satisfied' },
            { effectKey: 'goal:1:1:member:22:checkpoint:2026-11-25', status: 'skipped', reason: 'evidence_satisfied' },
        ]);
        expect(sentFreeform).toHaveLength(0);
        expect(sentTemplates).toHaveLength(0);
    });

    it('Overlapping concurrent ticks emit at most ONE planning prompt, ONE SLA notice, ONE afternoon digest, and ONE outbound send per logical effectKey', async () => {
        const fixture = twoProjects();
        const storage = new TestTickStorage();
        const { adapter, sentFreeform, sentTemplates } = createFakeWhatsAppChannel({ delayMs: 8 });

        const participants = new Map<number, Participant>([
            [10, { id: 10, fullName: 'Sam Foreman', phone: '+15550100', language: 'en', lastInboundAt: '2026-11-26T08:50:00.000Z' }],
            [21, { id: 21, fullName: 'Carlos Diaz', phone: '+15550121', language: 'en', lastInboundAt: '2026-11-26T08:50:00.000Z' }],
            [22, { id: 22, fullName: 'Ana Lead', phone: '+15550122', language: 'en', lastInboundAt: '2026-11-26T08:50:00.000Z' }],
        ]);

        // Active goal in current period (no due checkpoint yet so morning tick emits planning prompt, afternoon tick emits digest)
        await storage.saveGoal({
            ...fixture.hoursGoal,
            period: { startsOn: '2026-11-23', endsOn: '2026-11-27' },
            nextCheckpointAt: '2026-11-26T16:30:00.000Z',
            deadlineAt: '2026-11-28T01:00:00.000Z',
        }, null);

        // Queued outbound nudge for worker 21
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'goal:2:1:member:21:checkpoint:2026-11-26',
            releaseAt: '2026-11-26T09:00:00.000Z',
            expiresAt: '2026-11-26T17:00:00.000Z',
        });

        // Open job past slaAt (09:10 <= 09:30 < 12:00) with outstanding SENT delivery -> Sweep 2 SLA notification
        await storage.createJob({
            ...fixture.westside,
            id: 301,
            workflow: fixture.readinessGoal.workflow,
            goal: null,
            idempotencyKey: 'westside-sla-job',
            status: 'OPEN',
            slaAt: '2026-11-26T09:10:00.000Z',
            expiresAt: '2026-11-26T12:00:00.000Z',
        });
        await storage.createDelivery({
            ...fixture.westside,
            id: 401,
            jobId: 301,
            recipientId: 22,
            channel: 'whatsapp',
            status: 'SENT',
            releaseAt: '2026-11-26T08:55:00.000Z',
            providerMessageId: 'SM_INITIAL_401',
        });

        let tickTime = '2026-11-26T09:30:00.000Z';
        const makeDeps = () => ({
            storage,
            adapters: { whatsapp: adapter },
            resolveParticipant: (_tenant: Tenant, memberId: number) => participants.get(memberId) ?? null,
            clock: () => new Date(tickTime),
            tenants: [{
                nodeId: fixture.cityHall.nodeId,
                packId: fixture.cityHall.packId,
                enableGoalReconcile: false,
                timeZone: 'UTC',
                scopes: [fixture.cityHall, fixture.westside],
                coordinators: [{
                    coordinatorId: 10,
                    language: 'en',
                    channel: 'whatsapp' as const,
                    scopes: [fixture.cityHall, fixture.westside],
                }],
            }],
        });

        // Overlapping morning ticks (09:30): worker outbound send + SLA timeout alert + morning planning prompt
        const morningResults = await Promise.all([
            runHarnessTick(makeDeps()),
            runHarnessTick(makeDeps()),
        ]);

        const morningAccepted = morningResults
            .flatMap(r => r.tenants[0].dispatched)
            .filter(d => d.status === 'accepted');

        expect(morningAccepted.map(d => d.effectKey).sort()).toEqual([
            'goal:2:1:member:21:checkpoint:2026-11-26',
            'planning:1:construction:coordinator:10:period:2026-11-26',
            'sla:job:301:delivery:401',
        ]);
        expect(sentFreeform).toHaveLength(3);
        expect(sentTemplates).toHaveLength(0);

        // Overlapping afternoon ticks (16:30): afternoon portfolio digest
        tickTime = '2026-11-26T16:30:00.000Z';
        const afternoonResults = await Promise.all([
            runHarnessTick(makeDeps()),
            runHarnessTick(makeDeps()),
        ]);

        const afternoonAccepted = afternoonResults
            .flatMap(r => r.tenants[0].dispatched)
            .filter(d => d.status === 'accepted');

        expect(afternoonAccepted.map(d => d.effectKey)).toEqual([
            'digest:1:construction:coordinator:10:date:2026-11-26',
        ]);
        expect(sentFreeform).toHaveLength(4);
        expect(sentFreeform.filter(m => m.body.includes('Active goals'))).toHaveLength(1);
        expect(sentFreeform.filter(m => m.body.includes('SLA overdue'))).toHaveLength(1);
        expect(sentFreeform.filter(m => m.body.includes('Portfolio update'))).toHaveLength(1);
        expect(sentFreeform.filter(m => m.body.includes('How many hours on City Hall'))).toHaveLength(1);
    });

    it('Node-local quiet hours in America/Los_Angeles (18:00–06:29 PST) defer to next local 06:30 PST', async () => {
        const fixture = twoProjects();
        const storage = new TestTickStorage();
        const { adapter, sentFreeform } = createFakeWhatsAppChannel();

        await storage.saveGoal({
            ...fixture.hoursGoal,
            deadlineAt: '2026-11-28T02:00:00.000Z',
        }, null);

        // 1) 17:45 PST (2026-11-26T01:45:00.000Z — would be 01:45 in UTC, but still 17:45 daytime in LA!)
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'la-daytime-1745',
            purpose: 'relay',
            releaseAt: '2026-11-26T01:45:00.000Z',
            expiresAt: '2026-11-26T09:45:00.000Z',
        });

        let tickTime = '2026-11-26T01:45:00.000Z';
        const runLaTick = () => runHarnessTick({
            storage,
            adapters: { whatsapp: adapter },
            resolveParticipant: () => ({
                id: 21,
                phone: '+15550121',
                language: 'en',
                lastInboundAt: '2026-11-26T01:00:00.000Z',
            }),
            clock: () => new Date(tickTime),
            tenants: [{
                nodeId: fixture.cityHall.nodeId,
                packId: fixture.cityHall.packId,
                enableGoalReconcile: false,
                timeZone: 'America/Los_Angeles',
                scopes: [fixture.cityHall],
            }],
        });

        const beforeQuiet = await runLaTick();
        expect(beforeQuiet.tenants[0].dispatched).toMatchObject([
            { effectKey: 'la-daytime-1745', status: 'accepted' },
        ]);
        expect(sentFreeform).toHaveLength(1);

        // 2) 18:15 PST (2026-11-26T02:15:00.000Z) -> quiet hours in LA -> deferred to 06:30 PST (2026-11-26T14:30:00.000Z)
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'la-quiet-1815',
            purpose: 'planning',
            recipientId: 10,
            releaseAt: '2026-11-26T02:15:00.000Z',
            expiresAt: '2026-11-26T18:00:00.000Z',
        });
        tickTime = '2026-11-26T02:15:00.000Z';
        const duringEveningQuiet = await runLaTick();
        expect(duringEveningQuiet.tenants[0].dispatched).toEqual([{
            effectKey: 'la-quiet-1815',
            status: 'deferred',
            reason: 'quiet_hours',
            retryAt: '2026-11-26T14:30:00.000Z',
        }]);
        expect(sentFreeform).toHaveLength(1);

        // 3) 06:29 PST (2026-11-26T14:29:00.000Z) -> still held; 06:30 PST (2026-11-26T14:30:00.000Z) -> released!
        tickTime = '2026-11-26T14:29:00.000Z';
        expect((await runLaTick()).tenants[0].dispatched).toEqual([]);
        expect(sentFreeform).toHaveLength(1);

        tickTime = '2026-11-26T14:30:00.000Z';
        expect((await runLaTick()).tenants[0].dispatched).toMatchObject([
            { effectKey: 'la-quiet-1815', status: 'accepted' },
        ]);
        expect(sentFreeform).toHaveLength(2);
    });

    it('Snooze ("busy"/"stop" +8h) and 1 unsolicited nudge/shift cap update ActorSession and gate dispatch', async () => {
        const fixture = twoProjects();
        const storage = new TestTickStorage();
        const { adapter, sentFreeform } = createFakeWhatsAppChannel();

        expect(parseSnoozeCommand('busy')).toBe(true);
        expect(parseSnoozeCommand('STOP!')).toBe(true);
        expect(parseSnoozeCommand('driving')).toBe(true);
        expect(parseSnoozeCommand('ocupado')).toBe(true);
        expect(parseSnoozeCommand('3.5 hours framing')).toBe(false);

        await storage.saveGoal({
            ...fixture.hoursGoal,
            deadlineAt: '2026-11-27T02:00:00.000Z',
        }, null);
        await storage.saveGoal({
            ...fixture.hoursGoal,
            ...fixture.westside,
            id: 3,
            objective: 'Collect Westside crew hours',
            deadlineAt: '2026-11-27T02:00:00.000Z',
        }, null);

        // Worker 21 sends "busy" at 08:00 UTC -> snoozeNudgesUntil = 16:00 UTC (+8h)
        const snoozedSession = await applyActorSnooze(
            storage,
            { nodeId: 1, packId: 'construction', memberId: 21, sessionDate: '2026-11-26' },
            new Date('2026-11-26T08:00:00.000Z'),
        );
        expect(snoozedSession.snoozeNudgesUntil).toBe('2026-11-26T16:00:00.000Z');

        // Nudge 1 expires at 17:30 (after snooze ends at 16:00) -> deferred to 16:00
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'nudge-city-hall',
            releaseAt: '2026-11-26T09:00:00.000Z',
            expiresAt: '2026-11-26T17:30:00.000Z',
        });
        // Short-TTL relay expires at 14:00 (before snooze ends at 16:00) -> skipped immediately
        await storage.enqueue({
            ...fixture.reminder,
            effectKey: 'relay-expires-during-snooze',
            purpose: 'relay',
            releaseAt: '2026-11-26T09:00:00.000Z',
            expiresAt: '2026-11-26T14:00:00.000Z',
        });

        let tickTime = '2026-11-26T09:00:00.000Z';
        const runTick = () => runHarnessTick({
            storage,
            adapters: { whatsapp: adapter },
            resolveParticipant: () => ({
                id: 21,
                phone: '+15550121',
                language: 'en',
                lastInboundAt: '2026-11-26T08:00:00.000Z',
            }),
            clock: () => new Date(tickTime),
            tenants: [{
                nodeId: 1,
                packId: 'construction',
                enableGoalReconcile: false,
                timeZone: 'UTC',
                scopes: [fixture.cityHall, fixture.westside],
            }],
        });

        const duringSnooze = await runTick();
        expect(duringSnooze.tenants[0].dispatched).toEqual([
            {
                effectKey: 'nudge-city-hall',
                status: 'deferred',
                reason: 'snoozed',
                retryAt: '2026-11-26T16:00:00.000Z',
            },
            {
                effectKey: 'relay-expires-during-snooze',
                status: 'skipped',
                reason: 'snoozed',
            },
        ]);
        expect(sentFreeform).toHaveLength(0);

        // At 16:00 snooze expires; also enqueue a second missing_fact nudge in the same shift to test 1/shift cap!
        await storage.enqueue({
            ...fixture.reminder,
            ...fixture.westside,
            goal: { id: 3, revision: 1 },
            effectKey: 'nudge-westside-second-in-shift',
            body: 'How many hours on Westside today?',
            releaseAt: '2026-11-26T16:00:00.000Z',
            expiresAt: '2026-11-26T17:30:00.000Z',
        });

        tickTime = '2026-11-26T16:00:00.000Z';
        const afterSnooze = await runTick();
        expect(afterSnooze.tenants[0].dispatched).toEqual([
            {
                effectKey: 'nudge-city-hall',
                status: 'accepted',
                providerMessageId: 'SM_FAKE_1',
            },
            {
                effectKey: 'nudge-westside-second-in-shift',
                status: 'skipped',
                reason: 'daily_nudge_cap',
            },
        ]);
        expect(sentFreeform).toHaveLength(1);

        const updatedSession = await storage.getSession({
            nodeId: 1,
            packId: 'construction',
            memberId: 21,
            sessionDate: '2026-11-26',
        });
        expect(updatedSession?.nudgeCount).toBe(1);
        expect(updatedSession?.lastNudgeAt).toBe('2026-11-26T16:00:00.000Z');
    });

    it('Prompt batching combines missing work_log fields (EN & ES) and merges per-worker missing_fact intents', () => {
        const cfg = constructionConfig.parse({
            workflows: [{
                template: 'work_log',
                revision: 2,
                additional_required_fields: ['photo'],
                prompt_style: 'combine_missing_fields',
            }],
        });
        const workLogWf = resolveWorkflow(cfg, 'work_log');

        const missing = getMissingWorkLogFields({ hasHours: false, hasPhoto: false }, workLogWf);
        expect(missing).toEqual(['hours', 'photo']);

        expect(combineMissingFieldsPrompt({
            missingFields: missing,
            projectName: 'Westside',
            ticketId: 11,
            language: 'en',
            workflow: workLogWf,
        })).toBe('For Westside (#11), please send your hours and a photo to complete your work log.');

        expect(combineMissingFieldsPrompt({
            missingFields: missing,
            projectName: 'Westside',
            ticketId: 11,
            language: 'es',
            workflow: workLogWf,
        })).toBe('Para Westside (#11), por favor envía tus horas y una foto para completar tu registro.');

        expect(combineMissingFieldsPrompt({
            missingFields: ['hours'],
            projectName: 'City Hall',
            ticketId: 19,
            language: 'en',
        })).toBe('How many hours on City Hall (#19) today?');

        const fixture = twoProjects();
        const batched = batchWorkerPrompts([
            {
                ...fixture.reminder,
                effectKey: 'prompt-b',
                body: 'Send photo for #11.',
                releaseAt: '2026-11-26T16:00:00.000Z',
                expiresAt: '2026-11-26T18:00:00.000Z',
            },
            {
                ...fixture.reminder,
                effectKey: 'prompt-a',
                body: 'How many hours on #11?',
                releaseAt: '2026-11-26T16:05:00.000Z',
                expiresAt: '2026-11-26T17:30:00.000Z',
            },
            {
                ...fixture.reminder,
                effectKey: 'relay-separate',
                purpose: 'relay',
                body: 'Did inspection pass?',
            },
        ]);

        expect(batched).toHaveLength(2);
        const combinedNudge = batched.find(i => i.purpose === 'missing_fact')!;
        expect(combinedNudge.effectKey).toBe('batch:prompt-a|prompt-b');
        expect(combinedNudge.body).toBe('How many hours on #11?\nSend photo for #11.');
        expect(combinedNudge.releaseAt).toBe('2026-11-26T16:05:00.000Z');
        expect(combinedNudge.expiresAt).toBe('2026-11-26T17:30:00.000Z');
    });

    it('translate.ts & classifyTwilioOutcome: same-language zero LLM calls, #ticket preservation, inbound quote+orig format, and timeout/error fallback', async () => {
        const completeSpy = vi.fn(async () => JSON.stringify({
            translation: '¿Estuvo incluida la zanja en Westside (#11)?',
        }));

        // 1. Same-language pair (including locale variant) -> zero LLM calls
        const sameLang = await translateOutbound(
            'Was the trench included on Westside (#11)?',
            'en',
            'en-US',
            { complete: completeSpy },
        );
        expect(sameLang.translated).toBe(false);
        expect(sameLang.degraded).toBe(false);
        expect(sameLang.text).toBe('Was the trench included on Westside (#11)?');
        expect(completeSpy).not.toHaveBeenCalled();

        // 2. Outbound translation preserves proper nouns & #ticket IDs
        const outboundEs = await translateOutbound(
            'Was the trench included on Westside (#11)?',
            'en',
            'es',
            { complete: completeSpy },
        );
        expect(completeSpy).toHaveBeenCalledOnce();
        expect(outboundEs.translated).toBe(true);
        expect(outboundEs.degraded).toBe(false);
        expect(outboundEs.text).toBe('¿Estuvo incluida la zanja en Westside (#11)?');

        // 3. Guardrail: if model drops #ticket reference, degrade safely to original text
        const droppedTicket = await translateOutbound(
            'Check hours on #11 please',
            'en',
            'es',
            { complete: async () => JSON.stringify({ translation: 'Revisa las horas por favor' }) },
        );
        expect(droppedTicket.translated).toBe(false);
        expect(droppedTicket.degraded).toBe(true);
        expect(droppedTicket.text).toBe('Check hours on #11 please');

        // 4. Inbound reply renders "<translated>" (orig: "<raw>")
        const inbound = await translateInboundReply(
            {
                senderName: 'Carlos Diaz',
                question: 'was the trench included?',
                replyText: 'Sí, terminamos la zanja al mediodía',
                sourceLang: 'es',
                targetLang: 'en',
            },
            {
                complete: async () => JSON.stringify({ translation: 'Yes, finished the trench at noon' }),
            },
        );
        expect(inbound.translated).toBe(true);
        expect(inbound.formatted).toBe(
            'Carlos Diaz replied to "was the trench included?":\n"Yes, finished the trench at noon" (orig: "Sí, terminamos la zanja al mediodía")',
        );

        // 5. Graceful fallback on provider error AND timeout
        const onError = await translateOutbound(
            'Need brackets on Westside',
            'en',
            'es',
            { complete: async () => { throw new Error('Groq 503'); } },
        );
        expect(onError).toMatchObject({
            text: 'Need brackets on Westside',
            translated: false,
            degraded: true,
        });

        const onTimeout = await translateInboundReply(
            {
                senderName: 'Carlos Diaz',
                question: 'ready?',
                replyText: 'Listo en cinco minutos',
                sourceLang: 'es',
                targetLang: 'en',
            },
            {
                timeoutMs: 15,
                complete: () => new Promise(resolve => setTimeout(() => resolve('{"translation":"Ready in five"}'), 120)),
            },
        );
        expect(onTimeout.translated).toBe(false);
        expect(onTimeout.degraded).toBe(true);
        expect(onTimeout.formatted).toBe('Carlos Diaz replied to "ready?":\n"Listo en cinco minutos"');

        // 6. Twilio outcome classification distinguishes retryable 429, permanent 4xx, and uncertain 5xx/timeout
        expect(classifyTwilioOutcome({ ok: true, sid: 'SM123' })).toEqual({ status: 'accepted', providerMessageId: 'SM123' });
        expect(classifyTwilioOutcome({ ok: false, statusCode: 429 })).toEqual({ status: 'rejected', retryable: true });
        expect(classifyTwilioOutcome({ ok: false, statusCode: 400 })).toEqual({ status: 'rejected', retryable: false });
        expect(classifyTwilioOutcome({ ok: false, statusCode: 503 })).toEqual({ status: 'unknown' });
        expect(classifyTwilioOutcome({ ok: false, error: 'ETIMEDOUT' })).toEqual({ status: 'unknown' });
    });
});
