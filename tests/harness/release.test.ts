import { describe, expect, it } from 'vitest';
import { CrewCoordinator, InMemoryCrewDomainStore, type CrewMemberProfile, type CrewProjectInfo } from '../../src/harness/crew.js';
import { runHarnessTick } from '../../src/harness/tick.js';
import type { CoordinationScope, Tenant } from '../../src/harness/types.js';
import { applyPlanInstruction, buildForemanPortfolio } from '../../src/services/foremanAgent/index.js';
import { FakeDispatcher, FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

const NODE = 1;
const SAM = 10;
const ANA = 20;
const CARLOS = 21;
const LEAD = 22;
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
    { id: SAM, nodeId: NODE, name: 'Sam', role: 'foreman', language: 'en', assignedScopeRefs: ['101', '102'] },
    { id: ANA, nodeId: NODE, name: 'Ana', role: 'crew', language: 'en', assignedScopeRefs: ['101'] },
    { id: CARLOS, nodeId: NODE, name: 'Carlos', role: 'crew', language: 'en', assignedScopeRefs: ['102'] },
    { id: LEAD, nodeId: NODE, name: 'Lena', role: 'lead', language: 'en', assignedScopeRefs: ['101'] },
];

function tenantConfig(scopes: CoordinationScope[], digest = false) {
    return {
        nodeId: NODE,
        packId: 'construction' as const,
        timeZone: 'America/Los_Angeles',
        constructionConfig: twoProjects().config,
        scopes,
        coordinators: [{ coordinatorId: SAM, scopes }],
        schedules: {
            enableMorningPlanning: false,
            enableAfternoonDigest: digest,
            digestStartHour: 16,
            digestEndHour: 18,
        },
    };
}

function setup() {
    const storage = new FakeHarnessStorage();
    const domain = new InMemoryCrewDomainStore({
        nodeId: NODE,
        timeZone: 'America/Los_Angeles',
        nextTicketId: 11,
        projects: PROJECTS,
        members: MEMBERS,
    });
    const coordinator = () => new CrewCoordinator({ storage, domain, config: twoProjects().config });
    return { storage, domain, coordinator };
}

describe('M5 Construction weekly replay', () => {
    it('plans two projects, survives a restart, and closes the week with the timesheet, escalation, outstanding worker and one final digest', async () => {
        const fixture = twoProjects();
        const { storage, domain, coordinator } = setup();
        const dispatcher = new FakeDispatcher();

        // Monday 09:00 local: Sam sets both project goals. Plan edits emit zero crew messages.
        const monday = '2026-11-23T17:00:00.000Z';
        const westsidePlan = await applyPlanInstruction(
            storage,
            TENANT,
            SAM,
            { scopeKind: 'project', scopeRef: '101', projectName: 'Westside' },
            {
                deltaId: 'week-westside',
                sourceMessageId: 'mon-westside',
                authorId: SAM,
                effectiveAt: monday,
                goalId: 'westside-readiness',
                kind: 'add',
                terms: {
                    objective: 'Westside framing ready for inspection',
                    ownerId: LEAD,
                    deadlineAt: '2026-11-26T20:00:00.000Z',
                    completionRule: 'milestone:framing',
                },
                workflowTemplate: 'inspection_readiness',
                participants: [{ memberId: LEAD, role: 'lead' }],
                completionRuleObject: { kind: 'assigned_lead_confirmed', milestone: 'framing' },
                nextCheckpointAt: '2026-11-25T18:00:00.000Z',
            },
            monday,
            { config: fixture.config, timeZone: 'America/Los_Angeles' },
        );
        const cityPlan = await applyPlanInstruction(
            storage,
            TENANT,
            SAM,
            { scopeKind: 'project', scopeRef: '102', projectName: 'City Hall' },
            {
                deltaId: 'week-city-hall',
                sourceMessageId: 'mon-city-hall',
                authorId: SAM,
                effectiveAt: monday,
                goalId: 'city-hall-hours',
                kind: 'add',
                terms: {
                    objective: 'Collect City Hall crew hours',
                    ownerId: SAM,
                    deadlineAt: '2026-11-28T00:00:00.000Z',
                    completionRule: 'all_assigned_workers_reported',
                },
                workflowTemplate: 'collect_crew_hours',
                participants: [
                    { memberId: ANA, role: 'crew' },
                    { memberId: CARLOS, role: 'crew' },
                ],
                completionRuleObject: { kind: 'all_assigned_workers_reported' },
                nextCheckpointAt: '2026-11-27T20:00:00.000Z',
            },
            monday,
            { config: fixture.config, timeZone: 'America/Los_Angeles' },
        );
        expect(westsidePlan.goals[0].status).toBe('active');
        expect(cityPlan.goals[0].status).toBe('active');
        expect([...westsidePlan.newIntents, ...cityPlan.newIntents]).toHaveLength(0);

        // Wednesday: Ana reports 3.5h framing and the brackets blocker.
        // Live path: processTurn appends evidence and auto-reconciles (no manual reconcileProjectGoals).
        const ana = MEMBERS.find(member => member.id === ANA)!;
        const wednesday = new Date('2026-11-25T18:00:00.000Z');
        const anaReport = await coordinator().processTurn({
            actor: ana,
            text: 'Westside framing, 3.5h, still waiting on brackets',
            messageSid: 'SM-ana-wed',
            now: wednesday,
        });
        expect(anaReport.handled).toBe(true);
        expect((await domain.getTimesheet(NODE, ANA, '2026-11-25')).totalHours).toBe(3.5);

        const westsideAfterAna = await storage.listGoals(WESTSIDE);
        expect(westsideAfterAna[0].status).toBe('blocked');

        // Dispatch the blocker escalation before the goal changes again.
        const wednesdayTick = await runHarnessTick({
            storage,
            clock: () => new Date('2026-11-25T18:06:00.000Z'),
            dispatcher,
            tenants: [tenantConfig([WESTSIDE, CITY_HALL])],
        });
        expect(wednesdayTick.tenants[0].dispatched.some(outcome => outcome.status === 'accepted')).toBe(true);
        expect(dispatcher.attempts.some(intent => intent.recipientId === SAM && intent.body.includes('brackets'))).toBe(true);

        // Midweek restart: new coordinator instance, same durable storage and domain records.
        const restarted = coordinator();

        // Thursday: the blocker clears; auto-reconcile queues a checkpoint nudge for the lead.
        const carlosBrackets = await restarted.processTurn({
            actor: MEMBERS.find(member => member.id === ANA)!,
            text: 'No longer waiting on brackets at Westside',
            messageSid: 'SM-brackets-arrived',
            now: new Date('2026-11-26T16:00:00.000Z'),
        });
        expect(carlosBrackets.handled).toBe(true);

        const westsideAfterClear = await storage.listGoals(WESTSIDE);
        expect(westsideAfterClear[0].status).toBe('active');

        const lead = MEMBERS.find(member => member.id === LEAD)!;
        const leadReady = await restarted.processTurn({
            actor: lead,
            text: 'Westside framing ready for inspection',
            messageSid: 'SM-lead-ready',
            now: new Date('2026-11-26T18:00:00.000Z'),
        });
        expect(leadReady.handled).toBe(true);

        const westsideCompleted = await storage.listGoals(WESTSIDE);
        expect(westsideCompleted[0].status).toBe('completed');

        // The queued lead nudge is now pinned to the previous goal revision and must not send.
        const restartTick = await runHarnessTick({
            storage,
            clock: () => new Date('2026-11-26T18:10:00.000Z'),
            dispatcher,
            tenants: [tenantConfig([WESTSIDE, CITY_HALL])],
        });
        expect(restartTick.tenants[0].dispatched.some(outcome => outcome.status === 'skipped')).toBe(true);
        expect(dispatcher.attempts.some(intent =>
            intent.recipientId === LEAD
            && intent.purpose === 'missing_fact'
            && intent.scopeRef === '101')).toBe(false);

        // Friday: only Carlos is still missing City Hall hours.
        // Auto-reconcile after Ana's report enqueues the outstanding-worker nudge.
        const anaCity = await restarted.processTurn({
            actor: ana,
            text: 'City Hall 4 hours',
            messageSid: 'SM-ana-city',
            now: new Date('2026-11-27T20:00:00.000Z'),
        });
        expect(anaCity.handled).toBe(true);
        expect((await domain.getTimesheet(NODE, ANA, '2026-11-27')).totalHours).toBe(4);

        const cityAfterAna = await storage.listGoals(CITY_HALL);
        expect(cityAfterAna[0].status).toBe('active');

        // Before the deadline, contact only the worker still missing City Hall hours.
        const fridayNudgeTick = await runHarnessTick({
            storage,
            clock: () => new Date('2026-11-27T22:00:00.000Z'),
            dispatcher,
            tenants: [tenantConfig([WESTSIDE, CITY_HALL])],
        });
        expect(fridayNudgeTick.tenants[0].dispatched.some(outcome => outcome.status === 'accepted')).toBe(true);

        // Friday digest window: send the final portfolio digest after the deadline.
        const fridayTick = await runHarnessTick({
            storage,
            clock: () => new Date('2026-11-28T00:30:00.000Z'),
            dispatcher,
            tenants: [tenantConfig([WESTSIDE, CITY_HALL], true)],
        });
        expect(fridayTick.tenants[0].dispatched.length).toBeGreaterThan(0);

        const attempts = dispatcher.attempts;
        // The stale Westside lead nudge is suppressed after the goal completed on a newer revision.
        expect(attempts.some(intent =>
            intent.recipientId === LEAD
            && intent.purpose === 'missing_fact'
            && intent.scopeRef === '101')).toBe(false);
        // Only the still-missing City Hall worker is contacted.
        expect(attempts.some(intent => intent.recipientId === CARLOS && intent.purpose === 'missing_fact')).toBe(true);
        expect(attempts.some(intent => intent.recipientId === ANA && intent.purpose === 'missing_fact')).toBe(false);

        const finalDigest = attempts.find(intent =>
            intent.recipientId === SAM
            && intent.purpose === 'digest'
            && intent.body.includes('Portfolio update'));
        expect(finalDigest).toBeDefined();
        expect(finalDigest!.body).toContain('Westside');
        expect(finalDigest!.body).toContain('City Hall');

        const portfolio = await buildForemanPortfolio(
            storage,
            TENANT,
            SAM,
            [
                { scopeKind: 'project', scopeRef: '101', projectName: 'Westside' },
                { scopeKind: 'project', scopeRef: '102', projectName: 'City Hall' },
            ],
            { [ANA]: 'Ana', [CARLOS]: 'Carlos', [LEAD]: 'Lena' },
        );
        expect(portfolio.projects.find(project => project.scopeRef === '101')?.completedGoals).toHaveLength(1);
        expect(portfolio.projects.find(project => project.scopeRef === '102')?.outstandingItems)
            .toEqual(expect.arrayContaining([expect.stringContaining(String(CARLOS))]));
        expect((await domain.getTimesheet(NODE, ANA, '2026-11-25')).totalHours).toBe(3.5);
        expect((await domain.getTimesheet(NODE, ANA, '2026-11-27')).totalHours).toBe(4);
    });
});
