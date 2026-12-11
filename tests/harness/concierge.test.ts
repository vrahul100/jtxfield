import { describe, expect, it } from 'vitest';
import {
    coalesceBatchedIntents,
    runConciergeDecision,
    type ConciergeProcess,
} from '../../src/harness/concierge.js';
import {
    CrewCoordinator,
    InMemoryCrewDomainStore,
    type CrewMemberProfile,
    type CrewProjectInfo,
} from '../../src/harness/crew.js';
import {
    getDomainPack,
    listPackProcesses,
    registerPackProcess,
    unregisterPackProcess,
} from '../../src/harness/pack.js';
import { runHarnessTick } from '../../src/harness/tick.js';
import type { CoordinationScope, OutboundIntent, Tenant } from '../../src/harness/types.js';
import { applyPlanInstruction } from '../../src/services/foremanAgent/index.js';
import { FakeDispatcher, FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

const NODE = 1;
const SAM = 10;
const ANA = 20;
const CARLOS = 21;
const TENANT: Tenant = { nodeId: NODE, packId: 'construction' };
const WESTSIDE: CoordinationScope = {
    nodeId: NODE, packId: 'construction', coordinatorId: SAM, scopeKind: 'project', scopeRef: '101',
};
const CITY_HALL: CoordinationScope = { ...WESTSIDE, scopeRef: '102' };

const PROJECTS: CrewProjectInfo[] = [
    { scopeRef: '101', projectId: 101, name: 'Westside', coordinatorId: SAM },
    { scopeRef: '102', projectId: 102, name: 'City Hall', coordinatorId: SAM },
];

const MEMBERS: CrewMemberProfile[] = [
    { id: SAM, nodeId: NODE, name: 'Sam Foreman', role: 'foreman', language: 'en', assignedScopeRefs: ['101', '102'] },
    { id: ANA, nodeId: NODE, name: 'Ana Worker', role: 'crew', language: 'en', assignedScopeRefs: ['101', '102'] },
    { id: CARLOS, nodeId: NODE, name: 'Carlos Diaz', role: 'crew', language: 'es', assignedScopeRefs: ['101'] },
];

describe('Ambient Concierge & Extensible ConciergeProcess Architecture', () => {
    it('coalesces multiple nudge_batched intents for the same recipient into ONE outbound WhatsApp message', () => {
        const base: Omit<OutboundIntent, 'effectKey' | 'body' | 'purpose'> = {
            nodeId: NODE,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: '101',
            version: 1,
            goal: null,
            source: { provider: 'harness', accountId: 'node-1', eventId: 'ev-1' },
            coordinatorId: SAM,
            recipientId: CARLOS,
            channel: 'whatsapp',
            releaseAt: '2026-11-25T20:00:00.000Z',
            expiresAt: '2026-11-26T04:00:00.000Z',
        };

        const coalesced = coalesceBatchedIntents([
            { ...base, effectKey: 'missing:101:21', purpose: 'missing_fact', body: 'How many hours on Westside?' },
            { ...base, effectKey: 'safety:101:21', purpose: 'digest', body: 'Please send morning tailgate photo.' },
            { ...base, recipientId: ANA, effectKey: 'missing:102:20', purpose: 'missing_fact', body: 'How many hours on City Hall?' },
        ]);

        // Carlos gets 1 merged message; Ana gets her own 1 message -> 2 total instead of 3.
        expect(coalesced).toHaveLength(2);
        const forCarlos = coalesced.find(i => i.recipientId === CARLOS)!;
        expect(forCarlos.purpose).toBe('missing_fact');
        expect(forCarlos.body).toContain('• How many hours on Westside?');
        expect(forCarlos.body).toContain('• Please send morning tailgate photo.');

        const forAna = coalesced.find(i => i.recipientId === ANA)!;
        expect(forAna.body).toBe('How many hours on City Hall?');
    });

    it('sends ONE 4:30 PM worker daily receipt covering silent intake tickets and deduplicates across ticks', async () => {
        const storage = new FakeHarnessStorage();
        const domain = new InMemoryCrewDomainStore({
            nodeId: NODE,
            timeZone: 'America/Los_Angeles',
            nextTicketId: 11,
            projects: PROJECTS,
            members: MEMBERS,
        });
        const crew = new CrewCoordinator({ storage, domain, config: twoProjects().config });

        // Ana logs two jobs during the day (receives concise confirmations + 4:30 PM daily receipt)
        const t1 = await crew.processTurn({
            actor: MEMBERS[1],
            text: '3.5 hours framing on Westside',
            messageSid: 'SM-concierge-1',
            now: '2026-11-25T18:00:00.000Z', // 10:00 AM PST
        });
        const t2 = await crew.processTurn({
            actor: MEMBERS[1],
            text: '2 hours trim on City Hall',
            messageSid: 'SM-concierge-2',
            now: '2026-11-25T21:00:00.000Z', // 1:00 PM PST
        });
        expect(t1.reply).toContain('3.5');
        expect(t2.reply).toContain('2');

        const dispatcher = new FakeDispatcher();
        const runAt = (iso: string) => runHarnessTick({
            storage,
            dispatcher,
            clock: () => new Date(iso),
            resolveParticipant: (_t, id) => {
                const m = MEMBERS.find(x => x.id === id);
                return m ? { id: m.id, nodeId: NODE, fullName: m.name, phone: `+15550000${id}`, language: m.language, lastInboundAt: '2026-11-25T21:00:00.000Z' } : null;
            },
            tenants: [{
                nodeId: NODE,
                packId: 'construction',
                timeZone: 'America/Los_Angeles',
                scopes: [WESTSIDE, CITY_HALL],
                scopeNames: { '101': 'Westside', '102': 'City Hall' },
                coordinators: [{ coordinatorId: SAM, scopes: [WESTSIDE, CITY_HALL] }],
                schedules: {
                    enableMorningPlanning: false,
                    enableAfternoonDigest: false,
                    enableWorkerDailyReceipt: true,
                },
            }],
        });

        // 4:00 PM PST -> before 4:30 PM receipt window -> 0 messages
        await runAt('2026-11-26T00:00:00.000Z');
        expect(dispatcher.attempts).toHaveLength(0);

        // 4:30 PM PST (2026-11-26T00:30:00Z) -> sends 1 consolidated receipt to Ana
        await runAt('2026-11-26T00:30:00.000Z');
        expect(dispatcher.attempts).toHaveLength(1);
        expect(dispatcher.attempts[0].recipientId).toBe(ANA);
        expect(dispatcher.attempts[0].body).toContain('#11 Westside 3.5h');
        expect(dispatcher.attempts[0].body).toContain('#12 City Hall 2h');
        expect(dispatcher.attempts[0].body).toContain('5.5h total');

        // Re-running at 4:45 PM PST does NOT duplicate the receipt
        await runAt('2026-11-26T00:45:00.000Z');
        expect(dispatcher.attempts).toHaveLength(1);
    });

    it('mediates blockers 2-way: crew reports blocker -> foreman replies naturally -> concierge relays back to worker & summarizes in digest', async () => {
        const fixture = twoProjects();
        const storage = new FakeHarnessStorage();
        const domain = new InMemoryCrewDomainStore({
            nodeId: NODE,
            timeZone: 'America/Los_Angeles',
            nextTicketId: 11,
            projects: PROJECTS,
            members: MEMBERS,
        });

        // 1. Sam sets Westside readiness goal
        await applyPlanInstruction(
            storage,
            TENANT,
            SAM,
            { scopeKind: 'project', scopeRef: '101', projectName: 'Westside' },
            {
                deltaId: 'goal-westside',
                sourceMessageId: 'mon-1',
                authorId: SAM,
                effectiveAt: '2026-11-25T16:00:00.000Z',
                goalId: 'westside-framing',
                kind: 'add',
                terms: {
                    objective: 'Westside framing ready for inspection',
                    ownerId: ANA,
                    deadlineAt: '2026-11-27T20:00:00.000Z',
                    completionRule: 'milestone:framing',
                },
                workflowTemplate: 'inspection_readiness',
                participants: [{ memberId: ANA, role: 'lead' }],
                completionRuleObject: { kind: 'assigned_lead_confirmed', milestone: 'framing' },
            },
            '2026-11-25T16:00:00.000Z',
            { config: fixture.config, timeZone: 'America/Los_Angeles' },
        );

        // 2. Ana reports a blocker -> goal auto-reconciles to 'blocked'
        const crew = new CrewCoordinator({ storage, domain, config: fixture.config });
        await crew.processTurn({
            actor: MEMBERS[1],
            text: '3.5 hours framing on Westside, still waiting on brackets',
            messageSid: 'SM-blocker-1',
            now: '2026-11-25T19:00:00.000Z',
        });

        const goalsAfterBlocker = await storage.listGoals(WESTSIDE);
        expect(goalsAfterBlocker[0].status).toBe('blocked');

        // 3. Sam replies naturally without typing "ask Ana ..." -> blocker_mediation relays to Ana!
        const decision = await runConciergeDecision(
            listPackProcesses('construction'),
            {
                nodeId: NODE,
                packId: 'construction',
                coordinatorId: SAM,
                coordinatorName: 'Sam Foreman',
                coordinatorLang: 'en',
                text: 'Pick them up at Home Depot under PO #44',
                source: { provider: 'twilio', accountId: 'AC-1', eventId: 'SM-sam-reply-1' },
                scopes: [WESTSIDE, CITY_HALL],
                scopeNames: new Map([['101', 'Westside'], ['102', 'City Hall']]),
                now: new Date('2026-11-25T19:05:00.000Z'),
                resolveParticipant: (_t, id) => {
                    const m = MEMBERS.find(x => x.id === id);
                    return m ? { id: m.id, nodeId: NODE, fullName: m.name, phone: `+15550000${id}`, language: m.language, lastInboundAt: '2026-11-25T19:00:00.000Z' } : null;
                },
            },
            storage,
        );

        expect(decision.handled).toBe(true);
        if (!decision.handled) return;
        expect(decision.reply).toContain('Ana Worker');
        expect(decision.reply).toContain('Westside');

        // 4. Afternoon tick dispatches the mediated reply to Ana AND includes "Active blockers" in Sam's single portfolio digest!
        const dispatcher = new FakeDispatcher();
        await runHarnessTick({
            storage,
            dispatcher,
            clock: () => new Date('2026-11-26T00:15:00.000Z'), // 4:15 PM PST
            resolveParticipant: (_t, id) => {
                const m = MEMBERS.find(x => x.id === id);
                return m ? { id: m.id, nodeId: NODE, fullName: m.name, phone: `+15550000${id}`, language: m.language, lastInboundAt: '2026-11-25T23:00:00.000Z' } : null;
            },
            tenants: [{
                nodeId: NODE,
                packId: 'construction',
                timeZone: 'America/Los_Angeles',
                scopes: [WESTSIDE, CITY_HALL],
                scopeNames: { '101': 'Westside', '102': 'City Hall' },
                coordinators: [{ coordinatorId: SAM, scopes: [WESTSIDE, CITY_HALL] }],
                schedules: {
                    enableMorningPlanning: false,
                    enableAfternoonDigest: true,
                    enableWorkerDailyReceipt: false,
                },
            }],
        });

        const relayToAna = dispatcher.attempts.find(a => a.recipientId === ANA && a.purpose === 'relay');
        expect(relayToAna).toBeDefined();
        expect(relayToAna!.body).toContain('Pick them up at Home Depot under PO #44');

        const digestToSam = dispatcher.attempts.find(a => a.recipientId === SAM && a.purpose === 'digest');
        expect(digestToSam).toBeDefined();
        expect(digestToSam!.body).toContain('Active blockers');
        expect(digestToSam!.body).toContain('waiting on brackets');
    });

    it('lets new business processes plug into DomainPack (e.g. Change Orders) and share the single digest & coalescer', async () => {
        const storage = new FakeHarnessStorage();
        const scrubbedKeys: string[] = [];

        const changeOrderProcess: ConciergeProcess = {
            id: 'change_order_capture',
            packId: 'construction',
            async scrub(now, ctx) {
                return [
                    {
                        kind: 'silent_fix',
                        key: `co-draft-scrub:${ctx.nodeId}`,
                        apply: async () => {
                            scrubbedKeys.push(`co-draft-scrub:${ctx.nodeId}`);
                        },
                    },
                    {
                        kind: 'nudge_batched',
                        intent: {
                            nodeId: ctx.nodeId,
                            packId: ctx.packId,
                            scopeKind: 'project',
                            scopeRef: '101',
                            version: 1,
                            effectKey: 'co-photo:101:21',
                            goal: null,
                            source: { provider: 'harness', accountId: 'node-1', eventId: 'co-photo:101:21' },
                            coordinatorId: SAM,
                            recipientId: CARLOS,
                            purpose: 'missing_fact',
                            channel: 'whatsapp',
                            body: 'Send photo of added hallway door for CO #3.',
                            releaseAt: now.toISOString(),
                            expiresAt: new Date(now.getTime() + 4 * 60 * 60 * 1000).toISOString(),
                        },
                    },
                ];
            },
            async summarizeForDigest(ctx) {
                if (ctx.recipientRole !== 'coordinator') return null;
                return { title: 'Draft Change Orders', lines: ['CO #3 (Westside added door) awaiting OM review'] };
            },
        };

        registerPackProcess('construction', changeOrderProcess);
        try {
            expect(getDomainPack('construction').processes.some(p => p.id === 'change_order_capture')).toBe(true);

            const dispatcher = new FakeDispatcher();
            await runHarnessTick({
                storage,
                dispatcher,
                clock: () => new Date('2026-11-26T00:15:00.000Z'), // 4:15 PM PST
                resolveParticipant: (_t, id) => {
                    const m = MEMBERS.find(x => x.id === id);
                    return m ? { id: m.id, nodeId: NODE, fullName: m.name, phone: `+15550000${id}`, language: m.language, lastInboundAt: '2026-11-25T23:00:00.000Z' } : null;
                },
                tenants: [{
                    nodeId: NODE,
                    packId: 'construction',
                    timeZone: 'America/Los_Angeles',
                    scopes: [WESTSIDE],
                    coordinators: [{ coordinatorId: SAM, scopes: [WESTSIDE] }],
                    schedules: {
                        enableMorningPlanning: false,
                        enableAfternoonDigest: true,
                        emitEmptyDigest: true,
                        enableWorkerDailyReceipt: false,
                    },
                }],
            });

            expect(scrubbedKeys).toEqual(['co-draft-scrub:1']);
            expect(dispatcher.attempts.find(a => a.recipientId === CARLOS)?.body).toContain('CO #3');
            // Digest includes the new process's section inside the SAME single message to Sam ($0 extra!)
            const samDigests = dispatcher.attempts.filter(a => a.recipientId === SAM && a.purpose === 'digest');
            expect(samDigests).toHaveLength(1);
            expect(samDigests[0].body).toContain('Draft Change Orders: CO #3');
        } finally {
            unregisterPackProcess('construction', 'change_order_capture');
        }
    });
});
