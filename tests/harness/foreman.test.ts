import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';
import { dispatchDueIntents } from '../../src/harness/delivery.js';
import type { CoordinationGoal } from '../../src/harness/storage.js';
import type { CoordinationScope, EvidenceEvent, OutboundIntent, SourceRef, Tenant } from '../../src/harness/types.js';
import { pinWorkflow } from '../../src/harness/workflows.js';
import {
    applyPlanInstruction,
    buildForemanPortfolio,
    type CoordinatorPlanInstruction,
    goalTurn,
    parseGoalCommand,
    reconcileProjectGoals,
    runForemanCheckins,
} from '../../src/services/foremanAgent/index.js';
import { FakeDispatcher, FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

function makeSource(eventId: string): SourceRef {
    return {
        provider: 'twilio',
        accountId: 'construction-test',
        eventId,
    };
}

async function claimAllDueIntents(
    storage: FakeHarnessStorage,
    tenant: Tenant,
    nowIso: string,
): Promise<OutboundIntent[]> {
    const leaseUntil = new Date(Date.parse(nowIso) + 60_000).toISOString();
    const claims = await storage.claimDueIntents(tenant, nowIso, leaseUntil, 100);
    return claims.map(c => c.intent);
}

describe('M3 Foreman Goals, Planning, Evaluators & Portfolio', () => {
    it('reconciles Westside readiness independently: blocker escalation, non-lead ignored, lead completion, and later retraction reopening', async () => {
        const fixture = twoProjects();
        const storage = new FakeHarnessStorage();
        const tenant: Tenant = { nodeId: fixture.westside.nodeId, packId: fixture.westside.packId };

        await storage.saveGoal(fixture.readinessGoal, null);
        await storage.saveGoal(fixture.hoursGoal, null);

        // 1. Worker 20 reports "3.5 hours framing, waiting on brackets" on Westside
        const bracketsReport: EvidenceEvent = {
            ...fixture.report,
            ...fixture.westside,
            source: makeSource('westside-brackets-1'),
            record: { kind: 'bucket', id: 101, revision: 1 },
            occurredAt: '2026-11-25T18:00:00.000Z',
            effectiveDate: '2026-11-25',
            summary: '3.5 hours framing, waiting on brackets',
            hours: 3.5,
            blocker: { quote: 'waiting on brackets', state: 'reported' },
            readiness: null,
            retracted: false,
        };
        await storage.appendEvidence(bracketsReport);

        const step1 = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.westside.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.westside.scopeRef, projectName: 'Westside' },
            [],
            '2026-11-25T18:05:00.000Z',
            { config: fixture.config },
        );

        expect(step1.goals[0].status).toBe('blocked');
        expect(step1.goals[0].revision).toBe(2);
        expect(step1.newIntents).toHaveLength(1);
        expect(step1.newIntents[0]).toMatchObject({
            version: 1,
            purpose: 'blocker',
            recipientId: fixture.westside.coordinatorId,
            coordinatorId: fixture.westside.coordinatorId,
            goal: { id: fixture.readinessGoal.id, revision: 2 },
        });
        expect(step1.newIntents[0].body).toContain('waiting on brackets');

        // City Hall goal remains untouched by Westside updates
        const cityHallGoals = await storage.listGoals(fixture.cityHall);
        expect(cityHallGoals[0].status).toBe('active');
        expect(cityHallGoals[0].revision).toBe(1);

        // 2. Non-lead worker (actorId: 20) claims ready after resolving brackets -> clears blocker, does NOT close goal
        const nonLeadReady: EvidenceEvent = {
            ...bracketsReport,
            source: makeSource('westside-worker-ready'),
            actorId: 20,
            record: { kind: 'checkin', id: 102, revision: 1 },
            occurredAt: '2026-11-25T19:00:00.000Z',
            hours: null,
            blocker: { quote: 'waiting on brackets', state: 'resolved' },
            readiness: { milestone: 'framing', ready: true },
        };
        await storage.appendEvidence(nonLeadReady);

        const step2 = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.westside.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.westside.scopeRef, projectName: 'Westside' },
            [],
            '2026-11-25T19:05:00.000Z',
            { config: fixture.config },
        );
        expect(step2.goals[0].status).toBe('active');
        expect(step2.goals[0].status).not.toBe('completed');
        expect(step2.newIntents).toHaveLength(0);

        // 3. Authorized lead (actorId: 22) confirms inspection readiness -> completes goal + 1 digest to coordinator
        const leadReady: EvidenceEvent = {
            ...bracketsReport,
            source: makeSource('westside-lead-ready'),
            actorId: 22,
            record: { kind: 'checkin', id: 103, revision: 1 },
            occurredAt: '2026-11-25T20:00:00.000Z',
            hours: null,
            blocker: null,
            readiness: { milestone: 'framing', ready: true },
        };
        await storage.appendEvidence(leadReady);

        const step3 = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.westside.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.westside.scopeRef, projectName: 'Westside' },
            [],
            '2026-11-25T20:05:00.000Z',
            { config: fixture.config },
        );
        expect(step3.goals[0].status).toBe('completed');
        expect(step3.goals[0].linkedEvidence).toEqual([{ kind: 'checkin', id: 103, revision: 1 }]);
        expect(step3.newIntents).toHaveLength(1);
        expect(step3.newIntents[0]).toMatchObject({
            version: 1,
            purpose: 'digest',
            recipientId: fixture.westside.coordinatorId,
            coordinatorId: fixture.westside.coordinatorId,
            goal: { id: fixture.readinessGoal.id, revision: step3.goals[0].revision },
        });

        // 4. Later retraction of the lead's confirmation reopens the goal, advances revision, and notifies coordinator
        const leadRetraction: EvidenceEvent = {
            ...leadReady,
            source: makeSource('westside-lead-retract'),
            record: { kind: 'checkin', id: 103, revision: 2 },
            occurredAt: '2026-11-25T21:00:00.000Z',
            retracted: true,
        };
        await storage.appendEvidence(leadRetraction);

        const step4 = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.westside.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.westside.scopeRef, projectName: 'Westside' },
            [],
            '2026-11-25T21:05:00.000Z',
            { config: fixture.config },
        );
        expect(step4.goals[0].status).toBe('active');
        expect(step4.goals[0].revision).toBe(step3.goals[0].revision + 1);
        expect(step4.goals[0].linkedEvidence).toEqual([]);
        expect(step4.newIntents).toHaveLength(1);
        expect(step4.newIntents[0]).toMatchObject({
            purpose: 'digest',
            recipientId: fixture.westside.coordinatorId,
            goal: { id: fixture.readinessGoal.id, revision: step4.goals[0].revision },
        });
        expect(step4.newIntents[0].body).toContain('reopened');
    });

    it('reconciles City Hall crew hours: targeted checkpoint nudge, completion with 7.5h, stale nudge suppression, and overdue suspension', async () => {
        const fixture = twoProjects();
        const storage = new FakeHarnessStorage();
        const tenant: Tenant = { nodeId: fixture.cityHall.nodeId, packId: fixture.cityHall.packId };

        await storage.saveGoal(fixture.hoursGoal, null);

        // Worker 20 logs 3.5h before checkpoint
        const worker20Report: EvidenceEvent = {
            ...fixture.report,
            blocker: null,
            record: { kind: 'bucket', id: 201, revision: 1 },
            actorId: 20,
            hours: 3.5,
            occurredAt: '2026-11-25T22:00:00.000Z',
            effectiveDate: '2026-11-25',
        };
        await storage.appendEvidence(worker20Report);

        // Checkpoint arrives -> nudges ONLY missing worker 21
        const atCheckpoint = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.cityHall.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.cityHall.scopeRef, projectName: 'City Hall' },
            [],
            fixture.now,
            { config: fixture.config, memberNames: { 20: 'Ana', 21: 'Carlos' } },
        );

        expect(atCheckpoint.goals[0].status).toBe('active');
        expect(atCheckpoint.goals[0].revision).toBe(1);
        expect(atCheckpoint.newIntents).toHaveLength(1);
        expect(atCheckpoint.newIntents[0]).toMatchObject({
            version: 1,
            effectKey: 'goal:2:1:member:21:checkpoint:2026-11-25',
            purpose: 'missing_fact',
            recipientId: 21,
            coordinatorId: fixture.cityHall.coordinatorId,
            goal: { id: 2, revision: 1 },
        });

        // Worker 21 reports 4.0h BEFORE dispatcher drains the queued nudge
        const worker21Report: EvidenceEvent = {
            ...worker20Report,
            source: makeSource('city-hall-worker-21'),
            record: { kind: 'bucket', id: 202, revision: 1 },
            actorId: 21,
            hours: 4.0,
            occurredAt: '2026-11-25T23:10:00.000Z',
        };
        await storage.appendEvidence(worker21Report);

        const afterCompletion = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.cityHall.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.cityHall.scopeRef, projectName: 'City Hall' },
            [],
            '2026-11-25T23:15:00.000Z',
            { config: fixture.config, memberNames: { 20: 'Ana', 21: 'Carlos' } },
        );

        expect(afterCompletion.goals[0].status).toBe('completed');
        expect(afterCompletion.goals[0].revision).toBe(2);
        expect(afterCompletion.goals[0].linkedEvidence).toEqual([
            { kind: 'bucket', id: 201, revision: 1 },
            { kind: 'bucket', id: 202, revision: 1 },
        ]);
        expect(afterCompletion.newIntents).toHaveLength(1);
        expect(afterCompletion.newIntents[0].purpose).toBe('digest');
        expect(afterCompletion.newIntents[0].recipientId).toBe(fixture.cityHall.coordinatorId);
        expect(afterCompletion.newIntents[0].body).toContain('7.5h');

        // Dispatching due intents skips the stale missing_fact nudge to worker 21 and only sends the result digest to coordinator 10
        const dispatcher = new FakeDispatcher();
        const outcomes = await dispatchDueIntents(tenant, {
            storage,
            dispatcher,
            clock: () => new Date('2026-11-25T23:16:00.000Z'),
            policy: async () => ({ kind: 'send' }),
        });
        const nudgeOutcome = outcomes.find(o => o.effectKey === 'goal:2:1:member:21:checkpoint:2026-11-25');
        expect(nudgeOutcome).toMatchObject({ status: 'skipped', reason: 'stale_goal' });
        expect(dispatcher.attempts).toHaveLength(1);
        expect(dispatcher.attempts[0].recipientId).toBe(fixture.cityHall.coordinatorId);

        // Overdue variant on a separate hours goal: suspends routine reminders after deadline
        const storageOverdue = new FakeHarnessStorage();
        await storageOverdue.saveGoal(fixture.hoursGoal, null);
        await storageOverdue.appendEvidence(worker20Report);

        const overdueStep = await reconcileProjectGoals(
            storageOverdue,
            tenant,
            fixture.cityHall.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.cityHall.scopeRef, projectName: 'City Hall' },
            [],
            '2026-11-28T01:05:00.000Z',
            { config: fixture.config, memberNames: { 20: 'Ana', 21: 'Carlos' } },
        );
        expect(overdueStep.goals[0].status).toBe('overdue');
        expect(overdueStep.goals[0].nextCheckpointAt).toBeNull();
        expect(overdueStep.newIntents).toHaveLength(1);
        expect(overdueStep.newIntents[0]).toMatchObject({
            purpose: 'digest',
            recipientId: fixture.cityHall.coordinatorId,
        });
        expect(overdueStep.newIntents[0].body).toContain('Carlos (#21)');

        // Subsequent tick after deadline produces ZERO routine reminders
        const postOverdueTick = await reconcileProjectGoals(
            storageOverdue,
            tenant,
            fixture.cityHall.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.cityHall.scopeRef, projectName: 'City Hall' },
            [],
            '2026-11-28T03:00:00.000Z',
            { config: fixture.config, memberNames: { 20: 'Ana', 21: 'Carlos' } },
        );
        expect(postOverdueTick.newIntents).toHaveLength(0);
    });

    it('replays the full Project X wall exchange end-to-end with cumulative deltas and zero crew messages on plan edits', async () => {
        const fixture = twoProjects();
        const storage = new FakeHarnessStorage();
        const tenant: Tenant = { nodeId: 1, packId: 'construction' };
        const samId = 10;
        const otherManagerId = 11;
        const anaLeadId = 5;
        const workerId = 20;
        const projectX = { scopeKind: 'project' as const, scopeRef: 'project-x', projectName: 'Project X' };
        const crewRoster = [
            { memberId: anaLeadId, role: 'lead', assignedAt: '2026-11-28T08:00:00.000Z' },
            { memberId: workerId, role: 'crew', assignedAt: '2026-11-28T08:00:00.000Z' },
        ];

        // 1. Sam: "Need to get the east wall panels done today at Project X."
        const step1 = await applyPlanInstruction(
            storage,
            tenant,
            samId,
            projectX,
            {
                deltaId: 'px-1',
                sourceMessageId: 'msg-1',
                authorId: samId,
                effectiveAt: '2026-11-28T08:30:00.000Z',
                goalId: 'panels',
                kind: 'add',
                terms: {
                    objective: 'Install east wall panels',
                    ownerId: anaLeadId,
                    deadlineAt: '2026-11-28T18:00:00.000Z',
                    completionRule: 'milestone:east wall panels',
                },
                participants: crewRoster,
                nextCheckpointAt: '2026-11-28T16:00:00.000Z',
            },
            '2026-11-28T08:30:00.000Z',
            { config: fixture.config },
        );
        expect(step1.goals).toHaveLength(1);
        expect(step1.goals[0]).toMatchObject({
            id: 1,
            revision: 1,
            status: 'active',
            objective: 'Install east wall panels',
            deadlineAt: '2026-11-28T18:00:00.000Z',
        });
        expect(step1.newIntents).toHaveLength(0);

        // 2. Sam adds: "Also get the frame checked."
        const step2 = await applyPlanInstruction(
            storage,
            tenant,
            samId,
            projectX,
            {
                deltaId: 'px-2',
                sourceMessageId: 'msg-2',
                authorId: samId,
                effectiveAt: '2026-11-28T08:35:00.000Z',
                goalId: 'frame',
                kind: 'add',
                terms: {
                    objective: 'Frame check',
                    ownerId: anaLeadId,
                    deadlineAt: '2026-11-28T18:00:00.000Z',
                    completionRule: 'milestone:frame',
                },
                participants: crewRoster,
            },
            '2026-11-28T08:35:00.000Z',
            { config: fixture.config },
        );
        expect(step2.goals).toHaveLength(2);
        expect(step2.goals[0].deadlineAt).toBe('2026-11-28T18:00:00.000Z');
        expect(step2.goals[1]).toMatchObject({ id: 2, revision: 1, status: 'active', objective: 'Frame check' });
        expect(step2.newIntents).toHaveLength(0);

        // 3. Another manager says "Panels tomorrow" without explicit replacement -> 1 clarification to Sam, 0 crew intents
        const step3 = await applyPlanInstruction(
            storage,
            tenant,
            samId,
            projectX,
            {
                deltaId: 'px-3',
                sourceMessageId: 'msg-3',
                authorId: otherManagerId,
                effectiveAt: '2026-11-28T09:15:00.000Z',
                goalId: 'panels',
                kind: 'amend',
                change: { field: 'deadlineAt', value: '2026-11-29T18:00:00.000Z' },
                explicitlyReplaces: false,
            },
            '2026-11-28T09:15:00.000Z',
            { config: fixture.config },
        );
        const panelsDuringDispute = step3.goals.find(g => g.id === 1)!;
        expect(panelsDuringDispute.deadlineAt).toBe('2026-11-28T18:00:00.000Z');
        expect(panelsDuringDispute.revision).toBe(1);
        expect(step3.newIntents).toHaveLength(1);
        expect(step3.newIntents[0]).toMatchObject({
            purpose: 'clarification',
            recipientId: samId,
            coordinatorId: samId,
        });
        expect(step3.newIntents[0].body).toContain('Frame check');

        // 4. Ana reports "Frame checked at noon. I spent three hours on it."
        // Run reconciliation at 16:05 (past panels' original checkpoint!) to verify panels stays paused while frame completes!
        const anaReport: EvidenceEvent = {
            nodeId: 1,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: 'project-x',
            version: 1,
            source: makeSource('ana-noon-frame'),
            actorId: anaLeadId,
            record: { kind: 'bucket', id: 301, revision: 1 },
            occurredAt: '2026-11-28T12:00:00.000Z',
            effectiveDate: '2026-11-28',
            summary: 'Frame checked at noon. Spent 3 hours.',
            hours: 3,
            blocker: null,
            readiness: { milestone: 'frame', ready: true },
            retracted: false,
        };
        await storage.appendEvidence(anaReport);

        const step4 = await reconcileProjectGoals(
            storage,
            tenant,
            samId,
            projectX,
            [],
            '2026-11-28T16:05:00.000Z',
            { config: fixture.config, memberNames: { [anaLeadId]: 'Ana' } },
        );
        const panelsAfterAna = step4.goals.find(g => g.id === 1)!;
        const frameAfterAna = step4.goals.find(g => g.id === 2)!;
        expect(frameAfterAna.status).toBe('completed');
        expect(frameAfterAna.revision).toBe(2);
        expect(frameAfterAna.linkedEvidence).toEqual([{ kind: 'bucket', id: 301, revision: 1 }]);
        expect(panelsAfterAna.status).toBe('active');
        expect(panelsAfterAna.revision).toBe(1);
        // Zero missing_fact reminders emitted for disputed panels goal even past 16:00 checkpoint!
        expect(step4.newIntents.filter(i => i.purpose === 'missing_fact')).toHaveLength(0);
        expect(step4.newIntents).toHaveLength(1);
        expect(step4.newIntents[0]).toMatchObject({
            purpose: 'digest',
            recipientId: samId,
            goal: { id: 2, revision: 2 },
        });

        const midPortfolio = await buildForemanPortfolio(storage, tenant, samId, [projectX], { [anaLeadId]: 'Ana' });
        expect(midPortfolio.projects[0].recentHours).toBe(3);
        expect(midPortfolio.projects[0].recentReportsCount).toBe(1);
        expect(midPortfolio.projects[0].pendingManagerClarifications).toHaveLength(1);
        expect(midPortfolio.projects[0].completedGoals).toHaveLength(1);

        // 5. Sam confirms: "Yes, frame today, panels tomorrow."
        const step5 = await applyPlanInstruction(
            storage,
            tenant,
            samId,
            projectX,
            {
                deltaId: 'px-5',
                sourceMessageId: 'msg-5',
                authorId: samId,
                effectiveAt: '2026-11-28T16:15:00.000Z',
                goalId: 'panels',
                kind: 'resolve',
                pendingId: 'px-3',
                accept: true,
            },
            '2026-11-28T16:15:00.000Z',
            { config: fixture.config },
        );
        const panelsResolved = step5.goals.find(g => g.id === 1)!;
        const frameRetained = step5.goals.find(g => g.id === 2)!;
        expect(panelsResolved.deadlineAt).toBe('2026-11-29T18:00:00.000Z');
        expect(panelsResolved.revision).toBe(2);
        expect(panelsResolved.status).toBe('active');
        expect(frameRetained.status).toBe('completed');
        expect(step5.newIntents).toHaveLength(0);

        const finalPortfolio = await buildForemanPortfolio(storage, tenant, samId, [projectX], { [anaLeadId]: 'Ana' });
        expect(finalPortfolio.projects[0].pendingManagerClarifications).toHaveLength(0);
        expect(finalPortfolio.projects[0].recentHours).toBe(3);

        // Verify across the entire exchange ZERO intents ever targeted Ana or worker 20
        const allQueued = await claimAllDueIntents(storage, tenant, '2026-11-28T16:20:00.000Z');
        expect(allQueued.every(intent => intent.recipientId === samId)).toBe(true);
    });

    it('keeps vague or unassigned goals in draft with one manager clarification and invalidates stale outreach on cancellation', async () => {
        const fixture = twoProjects();
        const storage = new FakeHarnessStorage();
        const tenant: Tenant = { nodeId: 1, packId: 'construction' };
        const scopeInfo = { scopeKind: 'project' as const, scopeRef: '101', projectName: 'Westside' };

        // 1. Vague objective "keep things moving" stays in draft and asks manager 1 clarification
        const vagueRes = await applyPlanInstruction(
            storage,
            tenant,
            10,
            scopeInfo,
            {
                deltaId: 'vague-1',
                sourceMessageId: 'm-vague',
                authorId: 10,
                effectiveAt: '2026-11-25T09:00:00.000Z',
                goalId: 'vague-goal',
                kind: 'add',
                terms: {
                    objective: 'Keep things moving',
                    ownerId: 22,
                    deadlineAt: '2026-11-25T18:00:00.000Z',
                    completionRule: '',
                },
            },
            '2026-11-25T09:00:00.000Z',
            { config: fixture.config },
        );
        expect(vagueRes.goals[0].status).toBe('draft');
        expect(vagueRes.newIntents).toHaveLength(1);
        expect(vagueRes.newIntents[0]).toMatchObject({
            purpose: 'clarification',
            recipientId: 10,
        });

        // Amending the draft goal to a checkable milestone activates it silently for crew
        const clarifiedRes = await applyPlanInstruction(
            storage,
            tenant,
            10,
            scopeInfo,
            {
                deltaId: 'vague-2',
                sourceMessageId: 'm-clarified',
                authorId: 10,
                effectiveAt: '2026-11-25T09:10:00.000Z',
                goalId: 'vague-goal',
                kind: 'amend',
                change: { field: 'objective', value: 'Westside framing ready for inspection' },
                explicitlyReplaces: true,
            },
            '2026-11-25T09:10:00.000Z',
            { config: fixture.config },
        );
        expect(clarifiedRes.goals[0].status).toBe('active');
        expect(clarifiedRes.goals[0].workflow).toEqual(pinWorkflow(fixture.config, 'inspection_readiness'));
        expect(clarifiedRes.goals[0].revision).toBe(2);
        expect(clarifiedRes.newIntents).toHaveLength(0);

        // 2. Cancellation invalidates queued crew reminders
        const cancelStorage = new FakeHarnessStorage();
        await cancelStorage.saveGoal(fixture.hoursGoal, null);
        // Trigger checkpoint nudge for missing workers 20 and 21
        const checkpointRes = await reconcileProjectGoals(
            cancelStorage,
            tenant,
            fixture.cityHall.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.cityHall.scopeRef, projectName: 'City Hall' },
            [],
            fixture.now,
            { config: fixture.config },
        );
        expect(checkpointRes.newIntents).toHaveLength(2);

        // Foreman cancels goal #2 before dispatch runs
        const cancelledRes = await applyPlanInstruction(
            cancelStorage,
            tenant,
            fixture.cityHall.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.cityHall.scopeRef, projectName: 'City Hall' },
            {
                deltaId: 'cancel-hours',
                sourceMessageId: 'm-cancel',
                authorId: fixture.cityHall.coordinatorId,
                effectiveAt: '2026-11-25T23:02:00.000Z',
                goalId: String(fixture.hoursGoal.id),
                kind: 'cancel',
            },
            '2026-11-25T23:02:00.000Z',
            { config: fixture.config },
        );
        expect(cancelledRes.goals[0].status).toBe('cancelled');
        expect(cancelledRes.goals[0].revision).toBe(2);
        expect(cancelledRes.newIntents).toHaveLength(0);

        const dispatcher = new FakeDispatcher();
        const outcomes = await dispatchDueIntents(tenant, {
            storage: cancelStorage,
            dispatcher,
            clock: () => new Date('2026-11-25T23:03:00.000Z'),
            policy: async () => ({ kind: 'send' }),
        });
        expect(outcomes).toHaveLength(2);
        expect(outcomes.every(o => o.status === 'skipped')).toBe(true);
        expect(dispatcher.attempts).toHaveLength(0);
    });

    it('enforces supervisory scope, owner reassignment, and former-member outreach suppression', async () => {
        const fixture = twoProjects();
        const storage = new FakeHarnessStorage();
        const tenant: Tenant = { nodeId: 1, packId: 'construction' };

        await storage.saveGoal(fixture.readinessGoal, null);
        await storage.saveGoal(fixture.hoursGoal, null);

        // 1. Loss of supervisory scope skips mutations and outreach completely
        const lostScope = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.cityHall.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.cityHall.scopeRef, projectName: 'City Hall' },
            [],
            fixture.now,
            {
                config: fixture.config,
                authorization: { supervisedScopeRefs: [fixture.westside.scopeRef] },
            },
        );
        expect(lostScope.skippedReason).toBe('lost_supervisory_scope');
        expect(lostScope.newIntents).toHaveLength(0);

        // 2. Removed crew member (worker 21 no longer in authorizedMemberIds) receives zero outreach
        const removedWorkerRes = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.cityHall.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.cityHall.scopeRef, projectName: 'City Hall' },
            [],
            fixture.now,
            {
                config: fixture.config,
                authorization: { authorizedMemberIds: [10, 20] },
            },
        );
        expect(removedWorkerRes.newIntents).toHaveLength(1);
        expect(removedWorkerRes.newIntents[0].recipientId).toBe(20);

        // 3. Lead reassignment on Westside advances revision, invalidates former lead (22), and requires new lead (23)
        const reassigned = await applyPlanInstruction(
            storage,
            tenant,
            fixture.westside.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.westside.scopeRef, projectName: 'Westside' },
            {
                deltaId: 'reassign-lead',
                sourceMessageId: 'm-reassign',
                authorId: fixture.westside.coordinatorId,
                effectiveAt: '2026-11-25T23:05:00.000Z',
                goalId: String(fixture.readinessGoal.id),
                kind: 'amend',
                change: { field: 'ownerId', value: 23 },
                explicitlyReplaces: true,
            },
            '2026-11-25T23:05:00.000Z',
            { config: fixture.config },
        );
        expect(reassigned.goals[0].ownerId).toBe(23);
        expect(reassigned.goals[0].revision).toBe(2);
        expect(reassigned.newIntents).toHaveLength(0);

        // Former lead 22 submits ready -> ignored because 23 is now the authorized lead
        await storage.appendEvidence({
            ...fixture.report,
            ...fixture.westside,
            actorId: 22,
            blocker: null,
            hours: null,
            readiness: { milestone: 'inspection', ready: true },
            record: { kind: 'checkin', id: 401, revision: 1 },
            occurredAt: '2026-11-25T23:10:00.000Z',
        });
        const afterFormerLead = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.westside.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.westside.scopeRef, projectName: 'Westside' },
            [],
            '2026-11-25T23:11:00.000Z',
            { config: fixture.config },
        );
        expect(afterFormerLead.goals[0].status).toBe('active');

        // New lead 23 submits ready -> completes goal
        await storage.appendEvidence({
            ...fixture.report,
            ...fixture.westside,
            actorId: 23,
            blocker: null,
            hours: null,
            readiness: { milestone: 'inspection', ready: true },
            record: { kind: 'checkin', id: 402, revision: 1 },
            occurredAt: '2026-11-25T23:12:00.000Z',
        });
        const afterNewLead = await reconcileProjectGoals(
            storage,
            tenant,
            fixture.westside.coordinatorId,
            { scopeKind: 'project', scopeRef: fixture.westside.scopeRef, projectName: 'Westside' },
            [],
            '2026-11-25T23:13:00.000Z',
            { config: fixture.config },
        );
        expect(afterNewLead.goals[0].status).toBe('completed');
    });

    it('builds portfolio across active and zero-goal projects without double-counting edited or retracted evidence', async () => {
        const fixture = twoProjects();
        const storage = new FakeHarnessStorage();
        const tenant: Tenant = { nodeId: 1, packId: 'construction' };
        const northYard: CoordinationScope = { ...fixture.westside, scopeRef: '103' };

        await storage.saveGoal(fixture.hoursGoal, null);

        // City Hall: bucket 501 edited from 2h (rev 1) -> 5h (rev 2); bucket 502 logged 4h (rev 1) then retracted (rev 2)
        await storage.appendEvidence({
            ...fixture.report,
            record: { kind: 'bucket', id: 501, revision: 1 },
            actorId: 20,
            hours: 2,
            blocker: null,
            occurredAt: '2026-11-25T14:00:00.000Z',
        });
        await storage.appendEvidence({
            ...fixture.report,
            record: { kind: 'bucket', id: 501, revision: 2 },
            actorId: 20,
            hours: 5,
            blocker: null,
            occurredAt: '2026-11-25T14:05:00.000Z',
        });
        await storage.appendEvidence({
            ...fixture.report,
            record: { kind: 'bucket', id: 502, revision: 1 },
            actorId: 21,
            hours: 4,
            blocker: null,
            occurredAt: '2026-11-25T15:00:00.000Z',
        });
        await storage.appendEvidence({
            ...fixture.report,
            record: { kind: 'bucket', id: 502, revision: 2 },
            actorId: 21,
            hours: 4,
            blocker: null,
            retracted: true,
            occurredAt: '2026-11-25T15:02:00.000Z',
        });

        // North Yard (zero delegated goals!): 1 progress-only report (0h) with a blocker + 1 labor report (2.5h)
        await storage.appendEvidence({
            ...fixture.report,
            ...northYard,
            record: { kind: 'checkin', id: 601, revision: 1 },
            actorId: 20,
            hours: null,
            blocker: { quote: 'gate locked', state: 'reported' },
            occurredAt: '2026-11-25T16:00:00.000Z',
        });
        await storage.appendEvidence({
            ...fixture.report,
            ...northYard,
            record: { kind: 'bucket', id: 602, revision: 1 },
            actorId: 20,
            hours: 2.5,
            blocker: null,
            occurredAt: '2026-11-25T17:00:00.000Z',
        });

        const portfolio = await buildForemanPortfolio(
            storage,
            tenant,
            10,
            [
                { scopeKind: 'project', scopeRef: '102', projectName: 'City Hall' },
                { scopeKind: 'project', scopeRef: '103', projectName: 'North Yard' },
            ],
            { 20: 'Ana', 21: 'Carlos' },
            { config: fixture.config },
        );

        expect(portfolio.projects).toHaveLength(2);
        const cityHallView = portfolio.projects.find(p => p.scopeRef === '102')!;
        expect(cityHallView.recentHours).toBe(5);
        expect(cityHallView.recentReportsCount).toBe(1);
        expect(cityHallView.outstandingItems).toEqual(['Goal #2 (Collect City Hall crew hours): missing_hours:21:Carlos']);

        const northYardView = portfolio.projects.find(p => p.scopeRef === '103')!;
        expect(northYardView.goals).toHaveLength(0);
        expect(northYardView.recentHours).toBe(2.5);
        expect(northYardView.recentReportsCount).toBe(2);
        expect(northYardView.blockers).toEqual([
            { goalId: 0, objective: 'North Yard', quote: 'gate locked', workerId: 20 },
        ]);
        expect(portfolio.summaryText).toContain('7.5h reported (3 reports)');
    });

    it('operates goalTurn and runForemanCheckins on canonical coordination_goals + outbound_intents', async () => {
        const storage = new FakeHarnessStorage();
        const tenant: Tenant = { nodeId: 10, packId: 'construction' };
        const boss = {
            id: 1,
            company_id: 10,
            full_name: 'Sam Reyes',
            phone_number: '+15550001',
            language_preference: 'en',
        };
        const sql = (async (strings: TemplateStringsArray) => {
            const q = strings.join(' ');
            if (q.includes('to_regclass')) return [{ available: true }];
            if (q.includes('JOIN nodes')) return [{ ...boss, timezone: 'America/Los_Angeles' }];
            if (q.includes('FROM projects p JOIN members m')) {
                return [{ node_id: 10, scope_ref: '101', project_name: 'Westside', coordinator_id: 1 }];
            }
            if (q.includes('FROM nodes')) return [{ timezone: 'America/Los_Angeles' }];
            if (q.includes('FROM projects') && !q.includes('LEFT JOIN txns')) {
                return [{ id: 101, name: 'Westside' }, { id: 102, name: 'City Hall' }];
            }
            if (q.includes('FROM members') && q.includes('NOT EXISTS')) {
                return [
                    { id: 21, language_preference: 'en', last_inbound_at: '2026-09-26T18:00:00Z' },
                    { id: 22, language_preference: 'es', last_inbound_at: '2026-09-19T20:00:00Z' },
                ];
            }
            if (q.includes('FROM members')) {
                return [
                    { id: 20, full_name: 'Ana', role: 'Lead Carpenter', member_kind: 'worker' },
                    { id: 21, full_name: 'Carlos', role: 'General Labor', member_kind: 'worker' },
                ];
            }
            return [];
        }) as unknown as Sql;

        // 8:00 AM PDT with zero goals -> enqueues 1 canonical planning OutboundIntent
        await runForemanCheckins(sql, new Date('2026-09-26T15:00:00.000Z'), { storage });
        const morningClaims = await claimAllDueIntents(storage, tenant, '2026-09-26T15:01:00.000Z');
        expect(morningClaims).toHaveLength(1);
        expect(morningClaims[0].purpose).toBe('planning');
        expect(morningClaims[0].recipientId).toBe(1);

        const ambiguous = await goalTurn(sql, boss, parseGoalCommand('Today: framing ready for inspection')!,
            new Date('2026-09-26T16:00:00.000Z'), 'SM-ambiguous', { storage });
        expect(ambiguous).toContain('Which site?');
        expect(ambiguous).toContain('Westside, City Hall');

        // Foreman sets a goal via goalTurn -> stored in canonical coordination_goals on Westside (101)
        const planCmd = parseGoalCommand('Today: Westside framing ready for inspection')!;
        const planReply = await goalTurn(sql, boss, planCmd, new Date('2026-09-26T16:00:00.000Z'), 'SM-1', { storage });
        expect(planReply).toContain('Tracking goal #1 through 2026-09-26');

        const storedWestsideGoals: CoordinationGoal[] = await storage.listGoals({
            nodeId: 10,
            packId: 'construction',
            coordinatorId: 1,
            scopeKind: 'project',
            scopeRef: '101',
        });
        expect(storedWestsideGoals).toHaveLength(1);
        expect(storedWestsideGoals[0].workflow.template).toBe('inspection_readiness');
        expect(storedWestsideGoals[0].status).toBe('active');

        // Midday check-ins enqueue generic missing_fact prompt without leaking objective text
        await runForemanCheckins(sql, new Date('2026-09-26T20:00:00.000Z'), { storage });
        const middayClaims = await claimAllDueIntents(storage, tenant, '2026-09-26T20:01:00.000Z');
        expect(middayClaims).toHaveLength(1);
        expect(middayClaims[0]).toMatchObject({
            purpose: 'missing_fact',
            recipientId: 21,
            body: 'Send your project, work update and hours for today.',
        });

        // View command ("Where do things stand?") reads canonical goals
        const viewReply = await goalTurn(sql, boss, parseGoalCommand('Where do things stand?')!, new Date('2026-09-26T21:00:00.000Z'), null, { storage });
        expect(viewReply).toContain('#1 (2026-09-26) [active] Westside framing ready for inspection');

        // Done command closes canonical goal
        const doneReply = await goalTurn(sql, boss, parseGoalCommand('goal done 1')!, new Date('2026-09-26T22:00:00.000Z'), null, { storage });
        expect(doneReply).toBe('Goal #1 complete.');
        const closedGoals = await storage.listGoals({
            nodeId: 10,
            packId: 'construction',
            coordinatorId: 1,
            scopeKind: 'project',
            scopeRef: '101',
        });
        expect(closedGoals[0].status).toBe('completed');
    });
});
