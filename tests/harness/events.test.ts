import { describe, expect, it } from 'vitest';
import type { CoordinationGoal } from '../../src/harness/storage.js';
import type { CoordinationScope, EvidenceEvent, OutboundIntent, SourceRef } from '../../src/harness/types.js';
import {
    EventsCoordinator,
    evaluateEventsGoal,
    eventsConfig,
    parseReadinessReply,
    pinEventsWorkflow,
    reconcileEventGoal,
    validateEventsConfigUpdate,
} from '../../src/harness/events.js';
import { FakeHarnessStorage } from './fakes.js';

const NODE = 7;
const EVENT = 'evt-doors';
const PRODUCER = 70;

function scope(coordinatorId = PRODUCER): CoordinationScope {
    return {
        nodeId: NODE,
        packId: 'events',
        coordinatorId,
        scopeKind: 'event',
        scopeRef: EVENT,
    };
}

function config() {
    return eventsConfig.parse({
        workflows: [
            { template: 'vendor_checkin', revision: 1 },
            { template: 'incident_report', revision: 1, resolution_template: 'incident_resolution' },
            { template: 'incident_resolution', revision: 1 },
            {
                template: 'zone_readiness',
                revision: 1,
                zones: ['North', 'South', 'East', 'West', 'AV'],
                eligible_leads: {
                    North: [81], South: [82], East: [83], West: [84], AV: [85],
                },
                sla_minutes: 5,
                on_timeout: 'notify_coordinator',
            },
            { template: 'cue_change', revision: 1, confirmation: 'explicit' },
        ],
    });
}

function goal(
    template: string,
    id: number,
    completionRule: CoordinationGoal['completionRule'],
    overrides: Partial<CoordinationGoal> = {},
): CoordinationGoal {
    return {
        ...scope(),
        id,
        revision: 1,
        workflow: pinEventsWorkflow(config(), template),
        objective: template,
        ownerId: PRODUCER,
        participants: [],
        period: { startsOn: '2026-11-29', endsOn: '2026-11-29' },
        deadlineAt: '2026-11-30T02:00:00.000Z',
        nextCheckpointAt: '2026-11-29T18:00:00.000Z',
        completionRule,
        status: 'active',
        linkedEvidence: [],
        ...overrides,
    };
}

function source(eventId: string): SourceRef {
    return { provider: 'twilio', accountId: 'events-fixture', eventId };
}

function readinessEvent(
    actorId: number,
    zone: string,
    ready: boolean,
    recordId: number,
    occurredAt: string,
    extra: Partial<EvidenceEvent> = {},
): EvidenceEvent {
    return {
        ...scope(),
        version: 1,
        source: source(`ready-${zone}-${recordId}`),
        actorId,
        record: { kind: 'reply', id: recordId, revision: 1 },
        occurredAt,
        effectiveDate: '2026-11-29',
        summary: ready ? `${zone} ready` : `${zone} blocked`,
        hours: null,
        blocker: ready ? null : { quote: `${zone} waiting on mic check`, state: 'reported' },
        readiness: { milestone: zone, ready },
        retracted: false,
        ...extra,
    };
}

describe('M7 Events pack', () => {
    it('records an incident report as complete while its resolution goal remains open', async () => {
        const storage = new FakeHarnessStorage();
        const coordinator = new EventsCoordinator({
            storage,
            config: config(),
            timeZone: 'UTC',
            coordinatorId: PRODUCER,
            clock: () => new Date('2026-11-29T17:00:00.000Z'),
        });
        const incidentGoal = goal('incident_report', 1, { kind: 'incident_recorded' });
        const resolutionGoal = goal('incident_resolution', 2, { kind: 'incident_resolved' });
        await storage.saveGoal(incidentGoal, null);
        await storage.saveGoal(resolutionGoal, null);

        const report = await coordinator.handleReport({
            tenant: { nodeId: NODE, packId: 'events' },
            event: { scopeKind: 'event', scopeRef: EVENT },
            actor: { id: 91, nodeId: NODE, role: 'vendor', zones: ['AV'] },
            text: 'Incident: AV cable damaged near stage left',
            messageSid: 'SM-incident-1',
            occurredAt: new Date('2026-11-29T17:00:00.000Z'),
        });
        expect(report.handled).toBe(true);
        expect(report.kind).toBe('incident');
        expect(report.evidence?.record.kind).toBe('incident');

        const incident = await reconcileEventGoal(storage, incidentGoal, '2026-11-29T17:01:00.000Z');
        expect(incident.goal.status).toBe('completed');
        expect(incident.goal.linkedEvidence).toEqual([{ kind: 'incident', id: report.evidence!.record.id, revision: 1 }]);

        const resolution = await reconcileEventGoal(storage, resolutionGoal, '2026-11-29T17:01:00.000Z');
        expect(resolution.goal.status).toBe('active');
        expect(resolution.assessment.outstanding).toEqual(['incident_resolution']);

        // The resolution goal stays open and does not re-complete the incident report.
        expect((await storage.listGoals(scope())).find(g => g.id === 2)?.status).toBe('active');
    });

    it('replays a five-zone roll call with duplicate READY, an AV blocker, and one SLA notification', async () => {
        const storage = new FakeHarnessStorage();
        const rollCall = goal('zone_readiness', 3, {
            kind: 'all_zones_ready',
            zones: ['North', 'South', 'East', 'West', 'AV'],
            eligibleLeads: { North: [81], South: [82], East: [83], West: [84], AV: [85] },
            slaMinutes: 5,
            onTimeout: 'notify_coordinator',
        });
        await storage.saveGoal(rollCall, null);

        await storage.appendEvidence(readinessEvent(81, 'North', true, 1, '2026-11-29T17:01:00.000Z'));
        await storage.appendEvidence(readinessEvent(81, 'North', true, 2, '2026-11-29T17:02:00.000Z'));
        await storage.appendEvidence(readinessEvent(82, 'South', true, 3, '2026-11-29T17:02:00.000Z'));
        await storage.appendEvidence(readinessEvent(83, 'East', true, 4, '2026-11-29T17:03:00.000Z'));
        await storage.appendEvidence(readinessEvent(84, 'West', true, 5, '2026-11-29T17:03:00.000Z'));
        await storage.appendEvidence(readinessEvent(85, 'AV', false, 6, '2026-11-29T17:04:00.000Z'));
        // A non-lead READY for AV must not satisfy the zone.
        await storage.appendEvidence(readinessEvent(99, 'AV', true, 7, '2026-11-29T17:05:00.000Z'));

        const beforeSla = evaluateEventsGoal(
            (await storage.listGoals(scope()))[0],
            await storage.listEvidence(scope()),
            '2026-11-29T17:04:00.000Z',
        );
        expect(beforeSla.readiness?.readyZones.sort()).toEqual(['East', 'North', 'South', 'West']);
        expect(beforeSla.readiness?.outstandingZones).toEqual(['AV']);
        expect(beforeSla.blockers).toHaveLength(1);

        const emitted = new Set<string>();
        const first = await reconcileEventGoal(
            storage,
            (await storage.listGoals(scope()))[0],
            '2026-11-29T18:05:00.000Z',
            { emittedEffectKeys: emitted },
        );
        expect(first.goal.status).toBe('blocked');
        expect(first.newIntents.filter(i => i.effectKey.startsWith('events:sla:'))).toHaveLength(1);
        expect(first.newIntents.filter(i => i.purpose === 'blocker')).toHaveLength(1);
        expect(first.newIntents.find(i => i.purpose === 'blocker')?.body).toContain('mic check');

        const second = await reconcileEventGoal(
            storage,
            (await storage.listGoals(scope()))[0],
            '2026-11-29T18:06:00.000Z',
            { emittedEffectKeys: emitted },
        );
        expect(second.newIntents).toHaveLength(0);

        const leaseUntil = '2026-11-29T18:07:00.000Z';
        const claims = await storage.claimDueIntents(
            { nodeId: NODE, packId: 'events' },
            '2026-11-29T18:06:30.000Z',
            leaseUntil,
            100,
        );
        const intents = claims.map(claim => claim.intent as OutboundIntent);
        expect(intents.filter(intent => intent.effectKey.startsWith('events:sla:'))).toHaveLength(1);
        expect(intents.filter(intent => intent.effectKey.startsWith('events:blocker:'))).toHaveLength(1);
        expect(intents.some(intent => intent.recipientId === 85 && intent.purpose === 'missing_fact')).toBe(true);
    });

    it('requires explicit confirmation before shifting an event cue and rejects unauthorized roles', async () => {
        const storage = new FakeHarnessStorage();
        const coordinator = new EventsCoordinator({
            storage,
            config: config(),
            timeZone: 'UTC',
            coordinatorId: PRODUCER,
            clock: () => new Date('2026-11-29T18:00:00.000Z'),
        });
        const tenant = { nodeId: NODE, packId: 'events' as const };
        const event = { scopeKind: 'event' as const, scopeRef: EVENT };

        const proposed = await coordinator.handleCueShiftTurn({
            tenant,
            event,
            actor: { id: PRODUCER, nodeId: NODE, role: 'producer' },
            text: 'Shift AV cue to 19:00',
        });
        expect(proposed.handled).toBe(true);
        expect(proposed.requiresConfirmation).toBe(true);
        expect(proposed.applied).toBe(false);
        expect(await storage.listEvidence(scope())).toHaveLength(0);

        const confirmed = await coordinator.handleCueShiftTurn({
            tenant,
            event,
            actor: { id: PRODUCER, nodeId: NODE, role: 'producer' },
            text: 'YES',
        });
        expect(confirmed.requiresConfirmation).toBe(false);
        expect(confirmed.applied).toBe(true);
        const events = await storage.listEvidence(scope());
        expect(events).toHaveLength(1);
        expect(events[0].summary).toContain('AV');

        const denied = await coordinator.handleCueShiftTurn({
            tenant,
            event,
            actor: { id: 91, nodeId: NODE, role: 'vendor' },
            text: 'Shift AV cue to 20:00',
        });
        expect(denied.applied).toBe(false);
        expect(denied.reply).toMatch(/not authorized/i);
    });

    it('parses readiness in EN and ES and validates immutable Events workflow revisions', () => {
        expect(parseReadinessReply('READY')).toEqual({ state: 'ready', quote: 'READY' });
        expect(parseReadinessReply('AV no listo')).toMatchObject({ state: 'not_ready' });
        expect(parseReadinessReply('waiting on mic check')).toMatchObject({ state: 'blocked' });

        const previous = config();
        expect(() => validateEventsConfigUpdate(previous, {
            workflows: previous.workflows.map(workflow =>
                workflow.template === 'zone_readiness'
                    ? { ...workflow, zones: [...workflow.zones, 'Lobby'] }
                    : workflow),
        })).toThrow(/immutable/);
    });

    it('uses Events active-window dispatch policy with critical-urgency bypass and strict auth/channel checks', async () => {
        const { getDomainPack } = await import('../../src/harness/pack.js');
        const storage = new FakeHarnessStorage();
        const eventsPack = getDomainPack('events');

        const eventWindow = {
            startsAt: '2026-11-25T16:00:00.000Z',
            endsAt: '2026-11-26T02:00:00.000Z',
        };
        const baseIntent = {
            nodeId: 1,
            packId: 'events' as const,
            version: 1 as const,
            effectKey: 'events:doors:av:ping',
            scopeKind: 'event' as const,
            scopeRef: 'gala-2026',
            coordinatorId: 10,
            goal: null,
            source: { provider: 'harness' as const, accountId: 'events', eventId: 'cue-1845' },
            recipientId: 21,
            purpose: 'missing_fact' as const,
            channel: 'whatsapp' as const,
            body: 'Is AV ready for doors?',
            releaseAt: '2026-11-25T23:30:00.000Z',
            expiresAt: '2026-11-26T04:00:00.000Z',
        };

        const policy = eventsPack.createDispatchPolicy({
            storage,
            timeZone: 'UTC',
            eventWindow,
            isAuthorized: (intent) => intent.recipientId !== 99,
            adapters: {
                whatsapp: {
                    channel: 'whatsapp',
                    evaluateTransportPolicy: (recipient) => recipient.id === 22
                        ? { decision: 'DENY', reasonCode: 'outside_24h_window', userMessage: 'Closed' }
                        : { decision: 'ALLOW_FREEFORM' },
                    sendFreeform: async () => ({ status: 'accepted', providerMessageId: 'SM-1' }),
                },
            },
            resolveParticipant: (_tenant, memberId) => ({
                id: memberId,
                nodeId: 1,
                phone: '+15550000021',
                language: 'en',
                lastInboundAt: '2026-11-25T23:00:00.000Z',
            }),
        });

        // 1. Late-night inside active event window (23:30 UTC) is ALLOWED (no Construction 18:00 quiet hours)
        expect(await policy(baseIntent, {
            now: new Date('2026-11-25T23:30:00.000Z'),
            goal: null,
            evidence: [],
        })).toEqual({ kind: 'send' });

        // 2. Before active event window (14:00 UTC) defers non-critical nudge to eventWindow.startsAt
        expect(await policy(baseIntent, {
            now: new Date('2026-11-25T14:00:00.000Z'),
            goal: null,
            evidence: [],
        })).toEqual({
            kind: 'defer',
            until: eventWindow.startsAt,
            reason: 'outside_event_window',
        });

        // 3. Critical show-stopper blocker bypasses event quiet hours
        expect(await policy({ ...baseIntent, purpose: 'blocker' }, {
            now: new Date('2026-11-25T14:00:00.000Z'),
            goal: null,
            evidence: [],
        })).toEqual({ kind: 'send' });

        // 4. Authorization and channel eligibility still apply even for critical blockers
        expect(await policy({ ...baseIntent, purpose: 'blocker', recipientId: 99 }, {
            now: new Date('2026-11-25T14:00:00.000Z'),
            goal: null,
            evidence: [],
        })).toEqual({ kind: 'skip', reason: 'unauthorized' });
        expect(await policy({ ...baseIntent, purpose: 'blocker', recipientId: 22 }, {
            now: new Date('2026-11-25T14:00:00.000Z'),
            goal: null,
            evidence: [],
        })).toEqual({ kind: 'skip', reason: 'outside_24h_window' });
    });
});
