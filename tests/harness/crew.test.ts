import { describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import {
    CrewCoordinator,
    InMemoryCrewDomainStore,
    extractBlockerSignal,
    extractReadinessSignal,
    extractStatedHours,
    handleCrewWebhookTurn,
    isProgressOnly,
    isSilentFillerMessage,
    matchProjectInText,
    type CrewMemberProfile,
    type CrewProjectInfo,
    type CrewUndoAction,
} from '../../src/harness/crew.js';
import { constructionConfig, validateConfigUpdate } from '../../src/harness/workflows.js';
import { FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

const WESTSIDE: CrewProjectInfo = {
    scopeRef: '101',
    projectId: 101,
    name: 'Westside',
    coordinatorId: 10,
};

const CITY_HALL: CrewProjectInfo = {
    scopeRef: '102',
    projectId: 102,
    name: 'City Hall',
    coordinatorId: 10,
};

function setupHarness(options?: {
    nextTicketId?: number;
    members?: CrewMemberProfile[];
    projects?: CrewProjectInfo[];
    timeZone?: string;
    config?: ReturnType<typeof constructionConfig.parse>;
}) {
    const fixture = twoProjects();
    const storage = new FakeHarnessStorage();
    const domain = new InMemoryCrewDomainStore({
        nodeId: 1,
        timeZone: options?.timeZone ?? 'America/Los_Angeles',
        nextTicketId: options?.nextTicketId ?? 11,
        projects: options?.projects ?? [WESTSIDE, CITY_HALL],
        members: options?.members ?? [
            { id: 10, nodeId: 1, name: 'Sam', role: 'foreman', language: 'en', assignedScopeRefs: ['101'] },
            { id: 20, nodeId: 1, name: 'Ana', role: 'crew', language: 'en', assignedScopeRefs: ['101'] },
        ],
    });
    const coordinator = new CrewCoordinator({
        storage,
        domain,
        config: options?.config ?? fixture.config,
    });
    return { fixture, storage, domain, coordinator };
}

describe('M2 Crew Coordinator & Intake Harness', () => {
    it('extracts deterministic blocker, readiness, and stated-hours signals accurately', () => {
        expect(extractBlockerSignal('3.5 hours framing, waiting on brackets')).toEqual({
            quote: 'waiting on brackets',
            state: 'reported',
        });
        expect(extractBlockerSignal('Still waiting on brackets at Westside')).toEqual({
            quote: 'waiting on brackets',
            state: 'reported',
        });
        expect(extractBlockerSignal('brackets arrived')).toEqual({
            quote: 'brackets arrived',
            state: 'resolved',
        });
        expect(extractBlockerSignal('No longer waiting on brackets')).toEqual({
            quote: 'waiting on brackets',
            state: 'resolved',
        });

        expect(extractReadinessSignal('Frame checked at noon')).toEqual({
            milestone: 'Frame',
            ready: true,
        });
        expect(extractReadinessSignal('Westside framing ready for inspection')).toEqual({
            milestone: 'Westside framing',
            ready: true,
        });
        expect(extractReadinessSignal('Westside framing not ready for inspection')).toEqual({
            milestone: 'Westside framing',
            ready: false,
        });

        expect(extractStatedHours('3.5 hours framing, waiting on brackets')).toBe(3.5);
        expect(extractStatedHours('Used 3 brackets')).toBeNull();
        expect(isProgressOnly('Frame checked at noon')).toBe(true);
        expect(isProgressOnly('Still waiting on brackets at Westside')).toBe(true);
        expect(isProgressOnly('3.5 hours framing, waiting on brackets')).toBe(false);
    });

    it('replays Worked Use Case A: 3-photo burst, duplicate SID retry, burst close, hours, edit, UNDO, and edit SID replay', async () => {
        const { storage, coordinator } = setupHarness({ nextTicketId: 11 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };

        // 07:00 local (15:00Z in America/Los_Angeles on 2026-11-25)
        const t0 = new Date('2026-11-25T15:00:00.000Z');

        // 1. Photo #1 opens draft #11 in DRAFTING with Westside resolved
        const p1 = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/westside-1.jpg'],
            messageSid: 'SM-burst-1',
            now: t0,
        });
        expect(p1.handled).toBe(true);
        expect(p1.ticketId).toBe(11);
        expect(p1.lifecycleState).toBe('DRAFTING');
        expect(p1.reply).toContain('#11');

        // 2. Photo #2 arrives in burst (+20s)
        const p2 = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/westside-2.jpg'],
            messageSid: 'SM-burst-2',
            now: new Date(t0.getTime() + 20_000),
        });
        expect(p2.handled).toBe(true);
        expect(p2.ticketId).toBe(11);
        expect(p2.lifecycleState).toBe('DRAFTING');
        expect(p2.reply).toContain('#11');

        // 2b. Webhook retry of photo #2's SID resolves to existing receipt with zero duplicate mutations
        const p2Retry = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/westside-2.jpg'],
            messageSid: 'SM-burst-2',
            now: new Date(t0.getTime() + 25_000),
        });
        expect(p2Retry.handled).toBe(true);
        expect(p2Retry.duplicate).toBe(true);
        expect(p2Retry.reply).toBe(p2.reply);

        // 3. Photo #3 arrives in burst (+45s)
        const p3 = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/westside-3.jpg'],
            messageSid: 'SM-burst-3',
            now: new Date(t0.getTime() + 45_000),
        });
        expect(p3.handled).toBe(true);
        expect(p3.ticketId).toBe(11);
        expect(p3.reply).toContain('#11');

        // Zero committed EvidenceEvents or timesheet hours while in DRAFTING
        expect(await storage.listEvidence({ nodeId: 1, packId: 'construction', scopeKind: 'project', scopeRef: '101' })).toHaveLength(0);
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(0);

        // 4. Burst closes (+140s) -> moves #11 to PENDING_HOURS and prompts "How many hours on Westside #11?"
        const tBurstClose = new Date(t0.getTime() + 140_000);
        const closed = await coordinator.closeBurst({
            nodeId: 1,
            actorId: 20,
            now: tBurstClose,
            onlyExpired: true,
        });
        expect(closed).toHaveLength(1);
        expect(closed[0].ticketId).toBe(11);
        expect(closed[0].lifecycleState).toBe('PENDING_HOURS');
        expect(closed[0].prompt).toBe('How many hours on Westside #11?');

        const dueClaims = await storage.claimDueIntents(
            { nodeId: 1, packId: 'construction' },
            tBurstClose.toISOString(),
            new Date(tBurstClose.getTime() + 60_000).toISOString(),
            10,
        );
        expect(dueClaims).toHaveLength(1);
        expect(dueClaims[0].intent.body).toBe('How many hours on Westside #11?');

        // Non-duration quantity ("Used 3 brackets") does NOT prematurely commit hours
        const noteTurn = await coordinator.processTurn({
            actor: ana,
            text: 'Used 3 brackets',
            messageSid: 'SM-note-1',
            now: new Date(tBurstClose.getTime() + 15_000),
        });
        expect(noteTurn.lifecycleState).toBe('PENDING_HOURS');
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(0);

        // 5. Ana replies "3.5 hours" -> commits #11 (revision 1, 3.5h on timesheet, EvidenceEvent rev 1)
        const tHours = new Date(tBurstClose.getTime() + 30_000);
        const committed = await coordinator.processTurn({
            actor: ana,
            text: '3.5 hours',
            messageSid: 'SM-hours-1',
            now: tHours,
        });
        expect(committed.handled).toBe(true);
        expect(committed.ticketId).toBe(11);
        expect(committed.revision).toBe(1);
        expect(committed.lifecycleState).toBe('ACTIVE_TODAY');
        expect(committed.reply).toContain('3.5');

        // 6. Ana edits "#11 change to 4 hours" -> revision 2, timesheet updated to 4h (explicit edit keeps reply)
        const tEdit = new Date(tHours.getTime() + 30_000);
        const edited = await coordinator.processTurn({
            actor: ana,
            text: '#11 change to 4 hours',
            messageSid: 'SM-edit-1',
            now: tEdit,
        });
        expect(edited.handled).toBe(true);
        expect(edited.ticketId).toBe(11);
        expect(edited.revision).toBe(2);
        expect(edited.reply).toContain('#11');
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).entries).toHaveLength(1);
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(4);

        const sessionAfterEdit = await storage.getSession({
            nodeId: 1,
            packId: 'construction',
            memberId: 20,
            sessionDate: '2026-11-25',
        });
        expect(sessionAfterEdit?.lastUndoableAction).toMatchObject({
            ticketId: 11,
            postEditRevision: 2,
            previousHours: 3.5,
        });

        // 7. Ana sends "UNDO" -> revision 3, restores 3.5h, consumes lastUndoableAction
        const tUndo = new Date(tEdit.getTime() + 20_000);
        const undone = await coordinator.processTurn({
            actor: ana,
            text: 'UNDO',
            messageSid: 'SM-undo-1',
            now: tUndo,
        });
        expect(undone.handled).toBe(true);
        expect(undone.ticketId).toBe(11);
        expect(undone.revision).toBe(3);
        expect(undone.reply).toContain('#11 restored to 3.5 hours');

        const sessionAfterUndo = await storage.getSession({
            nodeId: 1,
            packId: 'construction',
            memberId: 20,
            sessionDate: '2026-11-25',
        });
        expect(sessionAfterUndo?.lastUndoableAction).toBeNull();

        // 8. Replay the edit's original SID ('SM-edit-1') AFTER UNDO -> leaves restored 3.5h intact!
        const replayEditAfterUndo = await coordinator.processTurn({
            actor: ana,
            text: '#11 change to 4 hours',
            messageSid: 'SM-edit-1',
            now: new Date(tUndo.getTime() + 10_000),
        });
        expect(replayEditAfterUndo.handled).toBe(true);
        expect(replayEditAfterUndo.duplicate).toBe(true);
        expect(replayEditAfterUndo.reply).toBe(edited.reply);

        // Final assertions: 1 ticket, 3 distinct photos, 1 timesheet entry of 3.5h, EvidenceEvent revisions 1 -> 2 -> 3
        const finalTicket = await coordinator.getTicket(1, 11);
        expect(finalTicket).not.toBeNull();
        expect(finalTicket!.hours).toBe(3.5);
        expect(finalTicket!.mediaRefs).toEqual([
            'https://media.example/westside-1.jpg',
            'https://media.example/westside-2.jpg',
            'https://media.example/westside-3.jpg',
        ]);

        const timesheet = await coordinator.getTimesheet(1, 20, '2026-11-25');
        expect(timesheet.entries).toHaveLength(1);
        expect(timesheet.entries[0]).toMatchObject({ ticketId: 11, hours: 3.5 });
        expect(timesheet.totalHours).toBe(3.5);

        const events = await storage.listEvidence({
            nodeId: 1,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: '101',
        });
        expect(events).toHaveLength(3);
        expect(events.map((e) => ({ rev: e.record.revision, hours: e.hours, retracted: e.retracted }))).toEqual([
            { rev: 1, hours: 3.5, retracted: false },
            { rev: 2, hours: 4, retracted: false },
            { rev: 3, hours: 3.5, retracted: false },
        ]);
    });

    it('replays Worked Use Case C: working foreman edits own ticket vs denied edit on Ana’s ticket #19', async () => {
        const sam: CrewMemberProfile = {
            id: 10,
            nodeId: 1,
            name: 'Sam',
            role: 'foreman',
            language: 'en',
            assignedScopeRefs: ['101'],
        };
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };

        // Part 1: #19 belongs to Sam (working foreman) -> own-ticket edit succeeds & records undo receipt
        {
            const { storage, coordinator } = setupHarness({ nextTicketId: 19, members: [sam, ana] });
            const now = new Date('2026-11-25T18:00:00.000Z');

            const created = await coordinator.processTurn({
                actor: sam,
                text: '4 hours drywall on Westside',
                messageSid: 'SM-sam-create-19',
                now,
            });
            expect(created.ticketId).toBe(19);
            expect(created.revision).toBe(1);

            const edited = await coordinator.processTurn({
                actor: sam,
                text: '#19 change to 6 hours',
                messageSid: 'SM-sam-edit-19',
                now: new Date(now.getTime() + 30_000),
            });
            expect(edited.handled).toBe(true);
            expect(edited.verdict).toEqual({ decision: 'ALLOW_FREEFORM' });
            expect(edited.revision).toBe(2);
            expect((await coordinator.getTicket(1, 19))?.hours).toBe(6);
            expect((await coordinator.getTimesheet(1, 10, '2026-11-25')).totalHours).toBe(6);

            const samSession = await storage.getSession({
                nodeId: 1,
                packId: 'construction',
                memberId: 10,
                sessionDate: '2026-11-25',
            });
            expect(samSession?.lastUndoableAction).toMatchObject({
                ticketId: 19,
                postEditRevision: 2,
                previousHours: 4,
            });
        }

        // Part 2: #19 belongs to Ana while Sam holds a prior undo receipt on #18 -> DENY preserves Ana & Sam state
        {
            const { storage, coordinator } = setupHarness({ nextTicketId: 18, members: [sam, ana] });
            const now = new Date('2026-11-25T18:00:00.000Z');

            // Sam logs his own #18 so Sam has a prior undoable action
            const samOwn = await coordinator.processTurn({
                actor: sam,
                text: '5 hours layout on Westside',
                messageSid: 'SM-sam-18',
                now,
            });
            expect(samOwn.ticketId).toBe(18);

            const samSessionBefore = await storage.getSession({
                nodeId: 1,
                packId: 'construction',
                memberId: 10,
                sessionDate: '2026-11-25',
            });
            const priorSamUndo = structuredClone(samSessionBefore?.lastUndoableAction) as CrewUndoAction;
            expect(priorSamUndo.ticketId).toBe(18);

            // Ana logs her own #19 with 3.5 hours
            const anaOwn = await coordinator.processTurn({
                actor: ana,
                text: '3.5 hours framing on Westside',
                messageSid: 'SM-ana-19',
                now: new Date(now.getTime() + 10_000),
            });
            expect(anaOwn.ticketId).toBe(19);

            // Foreman Sam attempts "#19 change to 6 hours" -> DENY
            const denied = await coordinator.processTurn({
                actor: sam,
                text: '#19 change to 6 hours',
                messageSid: 'SM-sam-deny-19',
                now: new Date(now.getTime() + 20_000),
            });
            expect(denied.handled).toBe(true);
            expect(denied.verdict).toEqual({
                decision: 'DENY',
                reasonCode: 'not_ticket_owner',
                userMessage: 'Only Ana can change her hours on #19',
            });
            expect(denied.reply).toBe('Only Ana can change her hours on #19');

            // Ana's ticket #19 and timesheet remain 3.5 hours at revision 1
            const anaTicket = await coordinator.getTicket(1, 19);
            expect(anaTicket?.hours).toBe(3.5);
            expect(anaTicket?.revision).toBe(1);
            expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(3.5);

            // Sam's previous undo receipt (#18) is preserved intact
            const samSessionAfter = await storage.getSession({
                nodeId: 1,
                packId: 'construction',
                memberId: 10,
                sessionDate: '2026-11-25',
            });
            expect(samSessionAfter?.lastUndoableAction).toEqual(priorSamUndo);
        }
    });

    it('processes twoProjects() "3.5 hours framing, waiting on brackets" into timesheet + blocker EvidenceEvent', async () => {
        const fixture = twoProjects();
        const storage = new FakeHarnessStorage();
        await storage.saveGoal(fixture.hoursGoal, null);
        await storage.saveGoal(fixture.readinessGoal, null);

        const domain = new InMemoryCrewDomainStore({
            nodeId: 1,
            timeZone: 'UTC',
            nextTicketId: 11,
            projects: [WESTSIDE, CITY_HALL],
            members: [
                { id: 20, nodeId: 1, name: 'Ana', role: 'crew', language: 'en' },
                { id: 21, nodeId: 1, name: 'Carlos', role: 'crew', language: 'es' },
                { id: 22, nodeId: 1, name: 'Lead', role: 'lead', language: 'en' },
            ],
        });
        const coordinator = new CrewCoordinator({ storage, domain, config: fixture.config });

        const res = await coordinator.processTurn({
            receipt: fixture.receipt,
            actor: { id: 20, nodeId: 1, name: 'Ana', role: 'crew', language: 'en' },
        });
        expect(res.handled).toBe(true);
        expect(res.ticketId).toBe(11);
        expect(res.revision).toBe(1);

        const timesheet = await coordinator.getTimesheet(1, 20, '2026-11-25');
        expect(timesheet.entries).toHaveLength(1);
        expect(timesheet.totalHours).toBe(3.5);
        expect(timesheet.entries[0].scopeRef).toBe('102');

        const cityHallEvents = await storage.listEvidence({
            nodeId: 1,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: '102',
        });
        expect(cityHallEvents).toHaveLength(1);
        expect(cityHallEvents[0]).toEqual({
            nodeId: 1,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: '102',
            version: 1,
            source: fixture.receipt.source,
            actorId: 20,
            record: { kind: 'bucket', id: 11, revision: 1 },
            occurredAt: fixture.now,
            effectiveDate: '2026-11-25',
            summary: 'Framing',
            hours: 3.5,
            blocker: { quote: 'waiting on brackets', state: 'reported' },
            readiness: null,
            retracted: false,
        });
    });

    it('resolves an ambiguous labor report through project selection and commits the same ticket once', async () => {
        const { storage, domain, coordinator } = setupHarness({ nextTicketId: 60 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101', '102'],
        };
        const t0 = new Date('2026-11-25T17:00:00.000Z');

        const draftTurn = await coordinator.processTurn({
            actor: ana,
            text: '3.5 hours framing',
            messageSid: 'SM-project-draft-1',
            now: t0,
        });
        expect(draftTurn).toMatchObject({
            handled: true,
            ticketId: 60,
            revision: 0,
            lifecycleState: 'PENDING_PROJECT',
        });
        expect(draftTurn.reply).toContain('Select the project');

        const draft = await coordinator.getTicket(1, 60);
        expect(draft).toMatchObject({
            scopeRef: null,
            projectName: null,
            hours: 3.5,
            lifecycleState: 'PENDING_PROJECT',
        });
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(0);
        expect(await storage.listEvidence({ nodeId: 1, packId: 'construction', scopeKind: 'project', scopeRef: '101' })).toHaveLength(0);

        const selectedTurn = await coordinator.processTurn({
            actor: ana,
            text: '1',
            messageSid: 'SM-project-select-1',
            now: new Date(t0.getTime() + 30_000),
        });
        expect(selectedTurn).toMatchObject({
            handled: true,
            ticketId: 60,
            revision: 1,
            lifecycleState: 'ACTIVE_TODAY',
        });
        expect(selectedTurn.reply).not.toContain('Select the project');

        const selected = await coordinator.getTicket(1, 60);
        expect(selected).toMatchObject({
            scopeRef: '101',
            projectName: 'Westside',
            hours: 3.5,
            lifecycleState: 'ACTIVE_TODAY',
            revision: 1,
        });
        expect(await coordinator.getTicket(1, 61)).toBeNull();

        const timesheet = await coordinator.getTimesheet(1, 20, '2026-11-25');
        expect(timesheet.entries).toHaveLength(1);
        expect(timesheet.entries[0]).toMatchObject({ ticketId: 60, scopeRef: '101', hours: 3.5 });
        expect(timesheet.totalHours).toBe(3.5);

        const events = await storage.listEvidence({ nodeId: 1, packId: 'construction', scopeKind: 'project', scopeRef: '101' });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            record: { kind: 'bucket', id: 60, revision: 1 },
            hours: 3.5,
            retracted: false,
        });

        expect(await domain.getMember(1, 20)).toMatchObject({
            lastConfirmedScopeRef: '101',
        });
    });

    it('commits progress-only updates ("Frame checked at noon") with 0 labor hours and hours: null EvidenceEvent', async () => {
        const { storage, coordinator } = setupHarness({ nextTicketId: 30 });
        const lead: CrewMemberProfile = {
            id: 22,
            nodeId: 1,
            name: 'Elena',
            role: 'lead',
            language: 'en',
            assignedScopeRefs: ['101'],
        };

        const res = await coordinator.processTurn({
            actor: lead,
            text: 'Frame checked at noon',
            messageSid: 'SM-progress-1',
            now: '2026-11-25T20:00:00.000Z',
        });
        expect(res.handled).toBe(true);
        expect(res.ticketId).toBe(30);
        expect(res.lifecycleState).toBe('ACTIVE_TODAY');

        // Zero labor hours on local-date timesheet
        const timesheet = await coordinator.getTimesheet(1, 22, '2026-11-25');
        expect(timesheet.entries).toHaveLength(0);
        expect(timesheet.totalHours).toBe(0);

        const events = await storage.listEvidence({
            nodeId: 1,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: '101',
        });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            actorId: 22,
            record: { kind: 'bucket', id: 30, revision: 1 },
            hours: null,
            blocker: null,
            readiness: { milestone: 'Frame', ready: true },
            retracted: false,
        });
    });

    it('enforces configured work_log additional_required_fields: ["photo"] and preserves pinned workflow revisions', async () => {
        const baseConfig = constructionConfig.parse({
            workflows: [
                { template: 'work_log', revision: 1 },
                { template: 'collect_crew_hours', revision: 1 },
                { template: 'inspection_readiness', revision: 1 },
            ],
        });
        const photoRequiredConfig = validateConfigUpdate(baseConfig, {
            workflows: [
                { template: 'work_log', revision: 1 },
                { template: 'work_log', revision: 2, additional_required_fields: ['photo'] },
                { template: 'collect_crew_hours', revision: 1 },
                { template: 'inspection_readiness', revision: 1 },
            ],
        });

        const { storage, coordinator } = setupHarness({
            nextTicketId: 40,
            config: photoRequiredConfig,
        });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101', '102'], // Assigned to both, resolved via explicit "Westside" in text
        };
        const t0 = new Date('2026-11-25T17:00:00.000Z');

        // 1. "3.5 hours framing on Westside" keeps hours, project, and summary, asking ONLY for the photo
        const firstTurn = await coordinator.processTurn({
            actor: ana,
            text: '3.5 hours framing on Westside',
            messageSid: 'SM-req-photo-1',
            now: t0,
        });
        expect(firstTurn.handled).toBe(true);
        expect(firstTurn.ticketId).toBe(40);
        expect(firstTurn.revision).toBe(0);
        expect(firstTurn.reply.toLowerCase()).toContain('photo');
        expect(firstTurn.reply.toLowerCase()).not.toContain('how many hours');
        expect(firstTurn.reply.toLowerCase()).not.toContain('select the project');

        const draft = await coordinator.getTicket(1, 40);
        expect(draft).toMatchObject({
            hours: 3.5,
            scopeRef: '101',
            projectName: 'Westside',
            summary: 'Framing',
            missingPhoto: true,
            workflow: { template: 'work_log', revision: 2 },
        });
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(0);
        expect(await storage.listEvidence({ nodeId: 1, packId: 'construction', scopeKind: 'project', scopeRef: '101' })).toHaveLength(0);

        // 2. Photo arrives -> commits #40 once with 3.5h on timesheet and ONE EvidenceEvent
        const secondTurn = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/framing-proof.jpg'],
            messageSid: 'SM-req-photo-2',
            now: new Date(t0.getTime() + 30_000),
        });
        expect(secondTurn.handled).toBe(true);
        expect(secondTurn.ticketId).toBe(40);
        expect(secondTurn.revision).toBe(1);
        expect(secondTurn.lifecycleState).toBe('ACTIVE_TODAY');

        const timesheet = await coordinator.getTimesheet(1, 20, '2026-11-25');
        expect(timesheet.entries).toHaveLength(1);
        expect(timesheet.totalHours).toBe(3.5);

        const events = await storage.listEvidence({
            nodeId: 1,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: '101',
        });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            record: { kind: 'bucket', id: 40, revision: 1 },
            hours: 3.5,
            summary: 'Framing',
        });
    });

    it('handles UNDO of an initial labor log by retracting EvidenceEvent and zeroing timesheet', async () => {
        const { storage, coordinator } = setupHarness({ nextTicketId: 50 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };
        const t0 = new Date('2026-11-25T19:00:00.000Z');

        await coordinator.processTurn({
            actor: ana,
            text: '4 hours framing on Westside',
            messageSid: 'SM-init-50',
            now: t0,
        });
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(4);

        const undone = await coordinator.processTurn({
            actor: ana,
            text: 'UNDO',
            messageSid: 'SM-undo-50',
            now: new Date(t0.getTime() + 15_000),
        });
        expect(undone.handled).toBe(true);
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(0);

        const events = await storage.listEvidence({
            nodeId: 1,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: '101',
        });
        expect(events).toHaveLength(2);
        expect(events[1]).toMatchObject({
            record: { kind: 'bucket', id: 50, revision: 2 },
            hours: null,
            retracted: true,
        });
    });

    it('sends concise confirmations on crew work intake and keeps filler silent', async () => {
        const { coordinator } = setupHarness({ nextTicketId: 70 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };

        // Clean complete work log -> concise confirmation
        const cleanLog = await coordinator.processTurn({
            actor: ana,
            text: '3.5 hours framing on Westside',
            messageSid: 'SM-confirm-1',
            now: '2026-11-25T18:00:00.000Z',
        });
        expect(cleanLog.handled).toBe(true);
        expect(cleanLog.reply).toContain('3.5');
        expect(cleanLog.reply).toContain('#70');

        // Clean progress-only report -> concise confirmation
        const cleanProgress = await coordinator.processTurn({
            actor: ana,
            text: 'Frame checked at noon',
            messageSid: 'SM-confirm-2',
            now: '2026-11-25T19:00:00.000Z',
        });
        expect(cleanProgress.handled).toBe(true);
        expect(cleanProgress.reply).toContain('Westside');

        // Filler classification
        for (const filler of ['ok', 'Thanks!', 'gracias', '👍', '   ']) {
            expect(isSilentFillerMessage(filler)).toBe(true);
        }
        for (const nonFiller of ['hey', 'hola', '3.5 hours framing', 'UNDO']) {
            expect(isSilentFillerMessage(nonFiller)).toBe(false);
        }
    });

    it('does not create tickets for casual conversation or questions', async () => {
        const { coordinator, domain } = setupHarness({ nextTicketId: 80 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101', '102'],
        };

        const chatter = await coordinator.processTurn({
            actor: ana,
            text: 'running 10 minutes late',
            messageSid: 'SM-chat-1',
            now: '2026-11-25T16:00:00.000Z',
        });
        expect(chatter.handled).toBe(true);
        expect(chatter.ticketId).toBeUndefined();
        expect(chatter.reply).toContain('no work ticket was created');

        const questionWithProject = await coordinator.processTurn({
            actor: ana,
            text: 'what time do we start on Westside?',
            messageSid: 'SM-chat-2',
            now: '2026-11-25T16:01:00.000Z',
        });
        expect(questionWithProject.handled).toBe(true);
        expect(questionWithProject.ticketId).toBeUndefined();
        expect(questionWithProject.reply).toContain('no work ticket was created');

        const compoundNonWork = await coordinator.processTurn({
            actor: ana,
            text: 'update hours on Westside where there is no one',
            messageSid: 'SM-chat-3',
            now: '2026-11-25T16:02:00.000Z',
        });
        expect(compoundNonWork.handled).toBe(true);
        expect(compoundNonWork.ticketId).toBeUndefined();

        const logistics = await coordinator.processTurn({
            actor: ana,
            text: 'heading to Westside now',
            messageSid: 'SM-chat-4',
            now: '2026-11-25T16:03:00.000Z',
        });
        expect(logistics.handled).toBe(true);
        expect(logistics.ticketId).toBeUndefined();

        expect(await domain.listMemberTickets(1, 20)).toHaveLength(0);

        // When Jev System 1 verifies bare text IS a field work report, CrewCoordinator opens a draft.
        const jevVerified = await coordinator.processTurn({
            actor: ana,
            text: 'finished framing the hallway on Westside',
            messageSid: 'SM-chat-5',
            workLogVerified: true,
            now: '2026-11-25T16:04:00.000Z',
        });
        expect(jevVerified.handled).toBe(true);
        expect(jevVerified.ticketId).toBe(80);
        expect(jevVerified.lifecycleState).toBe('PENDING_HOURS');
    });

    it('reuses the worker’s MRU project for 3 hours, updates MRU when a ticket project is changed, and expires after 3 hours', async () => {
        const worker: CrewMemberProfile = {
            id: 30,
            nodeId: 1,
            name: 'Luis',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101', '102'], // Assigned to both Westside & City Hall
        };
        const { coordinator } = setupHarness({ nextTicketId: 90, members: [worker] });

        // 1. First turn without project name -> asks which project
        const first = await coordinator.processTurn({
            actor: worker,
            text: 'electrical work for 3 hours',
            messageSid: 'SM-mru-1',
            now: '2026-11-25T15:00:00.000Z',
        });
        expect(first.lifecycleState).toBe('PENDING_PROJECT');
        expect(first.reply).toContain('Select the project');

        // 2. Worker picks "1" (Westside) -> commits #90 and caches Westside as MRU
        const picked = await coordinator.processTurn({
            actor: worker,
            text: '1',
            messageSid: 'SM-mru-2',
            now: '2026-11-25T15:01:00.000Z',
        });
        expect(picked.lifecycleState).toBe('ACTIVE_TODAY');
        expect((await coordinator.getTicket(1, 90))?.projectName).toBe('Westside');

        // 3. 1 hour later, worker logs work without naming a project -> reuses Westside without asking!
        const reused = await coordinator.processTurn({
            actor: worker,
            text: '2 hours conduit pull',
            messageSid: 'SM-mru-3',
            now: '2026-11-25T16:01:00.000Z',
        });
        expect(reused.lifecycleState).toBe('ACTIVE_TODAY');
        expect(reused.ticketId).toBe(91);
        expect((await coordinator.getTicket(1, 91))?.projectName).toBe('Westside');

        // 4. Worker changes ticket #91's project to City Hall -> moves ticket AND updates MRU to City Hall!
        const moved = await coordinator.processTurn({
            actor: worker,
            text: '#91 City Hall',
            messageSid: 'SM-mru-4',
            now: '2026-11-25T16:10:00.000Z',
        });
        expect(moved.lifecycleState).toBe('ACTIVE_TODAY');
        expect(moved.reply).toContain('City Hall');
        expect((await coordinator.getTicket(1, 91))?.projectName).toBe('City Hall');

        // 5. 2 hours after moving (< 3h), worker logs work without project -> reuses City Hall!
        const reusedNew = await coordinator.processTurn({
            actor: worker,
            text: '1.5 hours panel check',
            messageSid: 'SM-mru-5',
            now: '2026-11-25T18:10:00.000Z',
        });
        expect(reusedNew.lifecycleState).toBe('ACTIVE_TODAY');
        expect((await coordinator.getTicket(1, 92))?.projectName).toBe('City Hall');

        // 6. 3 hours + 1 minute later (> 3h MRU window) -> asks for project again!
        const expired = await coordinator.processTurn({
            actor: worker,
            text: '1 hour cleanup',
            messageSid: 'SM-mru-6',
            now: '2026-11-25T21:11:00.000Z',
        });
        expect(expired.lifecycleState).toBe('PENDING_PROJECT');
        expect(expired.reply).toContain('Select the project');
    });

    it('groups 3 photos sent in 1 shot with caption + hours into ONE ACTIVE_TODAY ticket', async () => {
        const { coordinator, domain } = setupHarness({ nextTicketId: 10 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };
        const t0 = new Date('2026-11-25T15:27:00.000Z');

        // Photo 1 arrives with the album caption ("additional work for 5 hours")
        const p1 = await coordinator.processTurn({
            actor: ana,
            text: 'additional work for 5 hours',
            mediaRefs: ['https://media.example/shot-1.jpg'],
            messageSid: 'SM-album-1',
            now: t0,
        });
        expect(p1.handled).toBe(true);
        expect(p1.ticketId).toBe(10);
        expect(p1.lifecycleState).toBe('ACTIVE_TODAY');

        // Photo 2 arrives 1s later with empty caption -> attaches to ticket #10 (NOT a new draft #11)
        const p2 = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/shot-2.jpg'],
            messageSid: 'SM-album-2',
            now: new Date(t0.getTime() + 1_000),
        });
        expect(p2.handled).toBe(true);
        expect(p2.ticketId).toBe(10);
        expect(p2.lifecycleState).toBe('ACTIVE_TODAY');
        expect(p2.reply).toContain('#10');
        expect(p2.reply).toContain('2 photos');

        // Photo 3 arrives 2s later with empty caption -> attaches to ticket #10 (NOT a new draft #12)
        const p3 = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/shot-3.jpg'],
            messageSid: 'SM-album-3',
            now: new Date(t0.getTime() + 2_000),
        });
        expect(p3.handled).toBe(true);
        expect(p3.ticketId).toBe(10);
        expect(p3.reply).toContain('3 photos');

        const allTickets = await domain.listMemberTickets(1, ana.id);
        expect(allTickets).toHaveLength(1);
        expect(allTickets[0].hours).toBe(5);
        expect(allTickets[0].mediaRefs).toEqual([
            'https://media.example/shot-1.jpg',
            'https://media.example/shot-2.jpg',
            'https://media.example/shot-3.jpg',
        ]);

        const ts = await coordinator.getTimesheet(1, ana.id, '2026-11-25');
        expect(ts.totalHours).toBe(5);
        expect(ts.entries).toHaveLength(1);
        expect(ts.entries[0].mediaRefs).toHaveLength(3);
    });

    it('merges out-of-order multi-photo album (bare photo first, captioned photo second, bare third) into ONE ticket', async () => {
        const { coordinator, domain } = setupHarness({ nextTicketId: 20 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };
        const t0 = new Date('2026-11-25T15:30:00.000Z');

        // Bare photo 2 arrives first -> DRAFTING #20
        const bareFirst = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/oo-2.jpg'],
            messageSid: 'SM-oo-1',
            now: t0,
        });
        expect(bareFirst.ticketId).toBe(20);
        expect(bareFirst.lifecycleState).toBe('DRAFTING');

        // Captioned photo 1 arrives 500ms later -> merges into #20 and commits ACTIVE_TODAY
        const captionedSecond = await coordinator.processTurn({
            actor: ana,
            text: 'additional work for 5 hours',
            mediaRefs: ['https://media.example/oo-1.jpg'],
            messageSid: 'SM-oo-2',
            now: new Date(t0.getTime() + 500),
        });
        expect(captionedSecond.ticketId).toBe(20);
        expect(captionedSecond.lifecycleState).toBe('ACTIVE_TODAY');

        // Bare photo 3 arrives 1s later -> attaches to #20
        const bareThird = await coordinator.processTurn({
            actor: ana,
            text: '',
            mediaRefs: ['https://media.example/oo-3.jpg'],
            messageSid: 'SM-oo-3',
            now: new Date(t0.getTime() + 1_000),
        });
        expect(bareThird.ticketId).toBe(20);

        const allTickets = await domain.listMemberTickets(1, ana.id);
        expect(allTickets).toHaveLength(1);
        expect(allTickets[0].hours).toBe(5);
        expect(allTickets[0].mediaRefs).toHaveLength(3);
    });

    it('groups 3 photos sent in 1 shot into ONE PENDING_PROJECT draft before project selection', async () => {
        const worker: CrewMemberProfile = {
            id: 31,
            nodeId: 1,
            name: 'Mateo',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101', '102'],
        };
        const { coordinator, domain } = setupHarness({ nextTicketId: 30, members: [worker] });
        const t0 = new Date('2026-11-25T15:40:00.000Z');

        const p1 = await coordinator.processTurn({
            actor: worker,
            text: 'masonry repair 4 hours',
            mediaRefs: ['https://media.example/pp-1.jpg'],
            messageSid: 'SM-pp-1',
            now: t0,
        });
        expect(p1.ticketId).toBe(30);
        expect(p1.lifecycleState).toBe('PENDING_PROJECT');

        const p2 = await coordinator.processTurn({
            actor: worker,
            text: '',
            mediaRefs: ['https://media.example/pp-2.jpg'],
            messageSid: 'SM-pp-2',
            now: new Date(t0.getTime() + 1_000),
        });
        expect(p2.ticketId).toBe(30);
        expect(p2.lifecycleState).toBe('PENDING_PROJECT');

        const p3 = await coordinator.processTurn({
            actor: worker,
            text: '',
            mediaRefs: ['https://media.example/pp-3.jpg'],
            messageSid: 'SM-pp-3',
            now: new Date(t0.getTime() + 2_000),
        });
        expect(p3.ticketId).toBe(30);

        const picked = await coordinator.processTurn({
            actor: worker,
            text: '1',
            messageSid: 'SM-pp-4',
            now: new Date(t0.getTime() + 10_000),
        });
        expect(picked.ticketId).toBe(30);
        expect(picked.lifecycleState).toBe('ACTIVE_TODAY');

        const allTickets = await domain.listMemberTickets(1, worker.id);
        expect(allTickets).toHaveLength(1);
        expect(allTickets[0].mediaRefs).toHaveLength(3);
        expect(allTickets[0].hours).toBe(4);
    });

    it('appends new detail text + photo on #ticket update, supports UNDO, and emits foremanSummary', async () => {
        const { coordinator } = setupHarness({ nextTicketId: 2 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };
        const t0 = new Date('2026-11-25T15:00:00.000Z');

        const created = await coordinator.processTurn({
            actor: ana,
            text: 'electrical work for 3 hours',
            messageSid: 'SM-det-1',
            now: t0,
        });
        expect(created.ticketId).toBe(2);

        const updated = await coordinator.processTurn({
            actor: ana,
            text: 'details on #2 , added rebars',
            mediaRefs: ['https://media.example/rebar.jpg'],
            messageSid: 'SM-det-2',
            now: new Date(t0.getTime() + 60_000),
        });
        expect(updated.handled).toBe(true);
        expect(updated.reply).toContain('photo and details');
        expect(updated.explicitTicketUpdate?.detailNote).toBe('added rebars');
        expect(updated.explicitTicketUpdate?.addedMediaCount).toBe(1);
        expect(updated.explicitTicketUpdate?.foremanSummary).toContain('added rebars');
        expect(updated.explicitTicketUpdate?.foremanSummary).toContain('+1 photo');

        const ticketAfter = await coordinator.getTicket(1, 2);
        expect(ticketAfter?.rawText).toContain('added rebars');
        expect(ticketAfter?.summary).toContain('added rebars');
        expect(ticketAfter?.mediaRefs).toEqual(['https://media.example/rebar.jpg']);
        expect(ticketAfter?.hours).toBe(3);

        const undone = await coordinator.processTurn({
            actor: ana,
            text: 'UNDO',
            messageSid: 'SM-det-3',
            now: new Date(t0.getTime() + 90_000),
        });
        expect(undone.handled).toBe(true);
        const ticketRestored = await coordinator.getTicket(1, 2);
        expect(ticketRestored?.rawText).not.toContain('added rebars');
        expect(ticketRestored?.summary).not.toContain('added rebars');
        expect(ticketRestored?.mediaRefs).toEqual([]);
    });

    it('locks hours on past-day or reviewed tickets and attaches a foreman-override note instead of changing hours', async () => {
        const { coordinator, domain } = setupHarness({ nextTicketId: 5 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };
        const yesterday = new Date('2026-11-25T16:00:00.000Z');
        const today = new Date('2026-11-26T15:35:00.000Z');

        // Created yesterday with 3h
        const created = await coordinator.processTurn({
            actor: ana,
            text: 'framing work for 3 hours',
            messageSid: 'SM-lock-1',
            now: yesterday,
        });
        expect(created.ticketId).toBe(5);
        expect((await coordinator.getTicket(1, 5))?.hours).toBe(3);

        // Next day, worker sends photo + details + attempts to change hours to 6h
        const nextDayEdit = await coordinator.processTurn({
            actor: ana,
            text: 'details on #5, added rebars, 6 hours',
            mediaRefs: ['https://media.example/rebar-2.jpg'],
            messageSid: 'SM-lock-2',
            now: today,
        });
        expect(nextDayEdit.handled).toBe(true);
        expect(nextDayEdit.reply).toContain('locked at 3h');
        expect(nextDayEdit.reply).toContain('requesting 6h');
        expect(nextDayEdit.explicitTicketUpdate?.hoursLockedNote).toEqual({ requestedHours: 6, currentHours: 3 });
        expect(nextDayEdit.explicitTicketUpdate?.foremanSummary).toContain('requested 6h (locked at 3h');

        // Hours MUST remain 3h, while details, photo, note, and flag are recorded for foreman override!
        const ticket = await domain.getTicket(1, 5);
        expect(ticket?.hours).toBe(3);
        expect(ticket?.rawText).toContain('added rebars');
        expect(ticket?.rawText).toContain('requested 6h');
        expect(ticket?.mediaRefs).toEqual(['https://media.example/rebar-2.jpg']);
        expect(ticket?.isFlagged).toBe(true);
        expect(ticket?.flagType).toBe('hours_adjustment_note');
        expect((await coordinator.getTimesheet(1, 20, '2026-11-25')).totalHours).toBe(3);
    });

    it('correlates a worker photo+caption reply to an active foreman #ticket relay without repeating #ticket', async () => {
        const { coordinator, domain } = setupHarness({ nextTicketId: 4 });
        const ana: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'Ana',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101'],
        };
        const t0 = new Date('2026-11-25T15:00:00.000Z');
        await coordinator.processTurn({
            actor: ana,
            text: 'brick wall 3 hours',
            messageSid: 'SM-relctx-1',
            now: t0,
        });

        // Foreman asked "add details to #4"; worker replies naturally with photo + "rebar, masonry"
        const reply = await coordinator.processTurn({
            actor: ana,
            text: 'rebar, masonry',
            mediaRefs: ['https://media.example/masonry.jpg'],
            messageSid: 'SM-relctx-2',
            now: new Date(t0.getTime() + 60_000),
            resolveActiveTicketRelay: async () => ({ ticketId: 4, question: 'add details to #4' }),
        });
        expect(reply.handled).toBe(true);
        expect(reply.ticketId).toBe(4);
        expect(reply.explicitTicketUpdate?.ticketId).toBe(4);
        expect(reply.explicitTicketUpdate?.detailNote).toBe('rebar, masonry');
        expect(await domain.listMemberTickets(1, ana.id)).toHaveLength(1);
        const ticket4 = await domain.getTicket(1, 4);
        expect(ticket4?.mediaRefs).toEqual(['https://media.example/masonry.jpg']);
        expect(ticket4?.summary).toContain('rebar, masonry');
    });

    it('merges a just-created draft into #4 on "change that to #4 those details are #4" and transitions "4 hours #14" -> "1" cleanly', async () => {
        const worker: CrewMemberProfile = {
            id: 32,
            nodeId: 1,
            name: 'rv',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['101', '102'],
        };
        const { coordinator, domain } = setupHarness({ nextTicketId: 4, members: [worker] });
        const t0 = new Date('2026-11-25T15:00:00.000Z');

        // Existing ticket #4 on Westside
        await coordinator.processTurn({
            actor: worker,
            text: 'tiling work 3 hours on Westside',
            messageSid: 'SM-merge-1',
            now: t0,
        });

        // Accidental draft #5 created with photo + "rebar, masonry" (past MRU so no scopeRef yet)
        const tDraft = new Date('2026-11-25T19:00:00.000Z');
        const draft = await coordinator.processTurn({
            actor: worker,
            text: 'rebar, masonry',
            mediaRefs: ['https://media.example/brick.jpg'],
            messageSid: 'SM-merge-2',
            now: tDraft,
        });
        expect(draft.ticketId).toBe(5);
        expect(draft.lifecycleState).toBe('DRAFTING');

        // Worker says "change that to #4 those details are #4" -> merges #5 into #4 and discards #5
        const merged = await coordinator.processTurn({
            actor: worker,
            text: 'change that to #4 those details are #4',
            messageSid: 'SM-merge-3',
            now: new Date(tDraft.getTime() + 60_000),
        });
        expect(merged.ticketId).toBe(4);
        expect(merged.reply).toContain('draft #5');
        expect(merged.reply).toContain('ticket #4');
        const t4 = await domain.getTicket(1, 4);
        expect(t4?.mediaRefs).toEqual(['https://media.example/brick.jpg']);
        expect(t4?.summary).toContain('rebar, masonry');
        const t5 = await domain.getTicket(1, 5);
        expect(t5?.status).toBe('rejected');

        // Separate scenario: project-less draft #6 updated via "4 hours #6" -> transitions to PENDING_PROJECT -> "1" commits!
        const tLater = new Date('2026-11-25T23:00:00.000Z');
        const draft6 = await coordinator.processTurn({
            actor: worker,
            text: 'rebar, masonry',
            mediaRefs: ['https://media.example/brick2.jpg'],
            messageSid: 'SM-proj-1',
            now: tLater,
        });
        expect(draft6.ticketId).toBe(6);
        expect(draft6.lifecycleState).toBe('DRAFTING');

        const addHours = await coordinator.processTurn({
            actor: worker,
            text: '4 hours #6',
            messageSid: 'SM-proj-2',
            now: new Date(tLater.getTime() + 30_000),
        });
        expect(addHours.ticketId).toBe(6);
        expect(addHours.lifecycleState).toBe('PENDING_PROJECT');
        expect(addHours.reply).toContain('Select the project');

        const pickProject = await coordinator.processTurn({
            actor: worker,
            text: '1',
            messageSid: 'SM-proj-3',
            now: new Date(tLater.getTime() + 60_000),
        });
        expect(pickProject.ticketId).toBe(6);
        expect(pickProject.lifecycleState).toBe('ACTIVE_TODAY');
        expect((await domain.getTicket(1, 6))?.hours).toBe(4);
        expect((await domain.getTicket(1, 6))?.projectName).toBe('Westside');
    });

    it('attaches a split-delivery HD photo to the newly created text ticket (#26) instead of an older photo ticket (#25)', async () => {
        const worker: CrewMemberProfile = {
            id: 40,
            nodeId: 1,
            name: 'rv',
            role: 'crew',
            language: 'en',
            phone: '+15550004040',
            assignedScopeRefs: [WESTSIDE.scopeRef],
        };
        const { coordinator, domain } = setupHarness({ nextTicketId: 25, members: [worker], projects: [WESTSIDE] });

        // 7:21 AM: ticket #25 created with photo + "Wiring 5 hrs"
        const t1 = new Date('2026-12-14T15:21:00.000Z');
        const res1 = await coordinator.processTurn({
            actor: worker,
            text: 'Wiring 5 hrs',
            mediaRefs: ['https://media.example/photo1.jpg'],
            messageSid: 'SM-split-1',
            now: t1,
        });
        expect(res1.ticketId).toBe(25);

        // Simulate manager resolving flag on #25 at 7:25:30 AM (bumps updatedAt!)
        const oldTicket = await domain.getTicket(1, 25);
        oldTicket!.updatedAt = '2026-12-14T15:25:30.000Z';
        await domain.saveTicket(oldTicket!);

        // 7:26:17 AM: WhatsApp splits HD photo+caption -> text arrives first, creating ticket #26 with 0 photos
        const t2 = new Date('2026-12-14T15:26:17.000Z');
        const res2 = await coordinator.processTurn({
            actor: worker,
            text: 'electrical work, 4 hours',
            mediaRefs: [],
            messageSid: 'SM-split-2',
            now: t2,
        });
        expect(res2.ticketId).toBe(26);
        expect((await domain.getTicket(1, 26))?.mediaRefs).toEqual([]);

        // 7:26:20 AM (3 seconds later): bare photo webhook arrives -> MUST attach to #26, NOT #25!
        const t3 = new Date('2026-12-14T15:26:20.000Z');
        const res3 = await coordinator.processTurn({
            actor: worker,
            text: '',
            mediaRefs: ['https://media.example/photo2.jpg'],
            messageSid: 'SM-split-3',
            now: t3,
        });
        expect(res3.ticketId).toBe(26);
        expect(res3.reply).toContain('#26');
        expect((await domain.getTicket(1, 25))?.mediaRefs).toEqual(['https://media.example/photo1.jpg']);
        expect((await domain.getTicket(1, 26))?.mediaRefs).toEqual(['https://media.example/photo2.jpg']);
    });

    it('honors ticket status for burst appends (blocks reviewed/flagged tickets and falls back to new draft on CAS race)', async () => {
        const worker: CrewMemberProfile = {
            id: 41,
            nodeId: 1,
            name: 'rv',
            role: 'crew',
            language: 'en',
            phone: '+15550004041',
            assignedScopeRefs: [WESTSIDE.scopeRef],
        };
        const { coordinator, domain } = setupHarness({ nextTicketId: 30, members: [worker], projects: [WESTSIDE] });
        const t0 = new Date('2026-12-14T16:00:00.000Z');

        // 1. Create ticket #30, then mark it manager-approved (reviewedAt set)
        const r1 = await coordinator.processTurn({
            actor: worker,
            text: 'drywall 3 hours',
            mediaRefs: ['https://media.example/p30.jpg'],
            messageSid: 'SM-cas-1',
            now: t0,
        });
        expect(r1.ticketId).toBe(30);
        const t30 = (await domain.getTicket(1, 30))!;
        t30.reviewedAt = '2026-12-14T16:00:05.000Z';
        await domain.saveTicket(t30);

        // Bare photo 10s later MUST NOT append to approved #30 -> opens fresh draft #31
        const r2 = await coordinator.processTurn({
            actor: worker,
            text: '',
            mediaRefs: ['https://media.example/p31.jpg'],
            messageSid: 'SM-cas-2',
            now: new Date(t0.getTime() + 10_000),
        });
        expect(r2.ticketId).toBe(31);
        expect(r2.lifecycleState).toBe('DRAFTING');
        expect((await domain.getTicket(1, 30))?.mediaRefs).toEqual(['https://media.example/p30.jpg']);

        // 2. Flag #31 (media_mismatch) -> bare photo 10s later MUST NOT append to flagged #31 -> opens #32
        const t31 = (await domain.getTicket(1, 31))!;
        t31.isFlagged = true;
        t31.flagType = 'media_mismatch';
        await domain.saveTicket(t31);

        const r3 = await coordinator.processTurn({
            actor: worker,
            text: '',
            mediaRefs: ['https://media.example/p32.jpg'],
            messageSid: 'SM-cas-3',
            now: new Date(t0.getTime() + 20_000),
        });
        expect(r3.ticketId).toBe(32);
        expect(r3.lifecycleState).toBe('DRAFTING');
        expect((await domain.getTicket(1, 31))?.mediaRefs).toEqual(['https://media.example/p31.jpg']);

        // 3. Simulate true concurrent CAS race: manager approves #32 BETWEEN listMemberTickets and appendBurstMediaAtomic
        const origAppend = domain.appendBurstMediaAtomic.bind(domain);
        domain.appendBurstMediaAtomic = async (ticket, localDate) => {
            const live = (await domain.getTicket(1, ticket.id))!;
            live.reviewedAt = '2026-12-14T16:00:25.000Z';
            await domain.saveTicket(live);
            return origAppend(ticket, localDate);
        };

        const r4 = await coordinator.processTurn({
            actor: worker,
            text: '',
            mediaRefs: ['https://media.example/p33.jpg'],
            messageSid: 'SM-cas-4',
            now: new Date(t0.getTime() + 26_000),
        });
        expect(r4.ticketId).toBe(33);
        expect(r4.lifecycleState).toBe('DRAFTING');
        expect((await domain.getTicket(1, 32))?.mediaRefs).toEqual(['https://media.example/p32.jpg']);
        expect((await domain.getTicket(1, 33))?.mediaRefs).toEqual(['https://media.example/p33.jpg']);
    });

    it('matches partial & fuzzy project names unambiguously ("change #21 to Westside project", "add to wetside project", "add to RV Home") without guessing ties or trade words', async () => {
        const westsideMall: CrewProjectInfo = { scopeRef: '5', projectId: 5, name: 'Westside Mall Expansion', coordinatorId: 10 };
        const rvHome: CrewProjectInfo = { scopeRef: '6', projectId: 6, name: 'RV Home project', coordinatorId: 10 };
        const elecWarehouse: CrewProjectInfo = { scopeRef: '7', projectId: 7, name: 'Electrical Warehouse', coordinatorId: 10 };

        // Direct partial & 1-edit fuzzy matches
        expect(matchProjectInText('change #21 to Westside project', [westsideMall, rvHome])?.name).toBe('Westside Mall Expansion');
        expect(matchProjectInText('add to wetside project', [westsideMall, rvHome])?.name).toBe('Westside Mall Expansion');
        expect(matchProjectInText('move to RV Home', [westsideMall, rvHome])?.name).toBe('RV Home project');
        // Trade word alone must NOT false-match "Electrical Warehouse"
        expect(matchProjectInText('4 hours electrical', [westsideMall, rvHome, elecWarehouse])).toBeNull();
        // Ambiguous tie between two Westside projects must NOT guess
        const westsideDeck: CrewProjectInfo = { scopeRef: '8', projectId: 8, name: 'Westside Parking Deck', coordinatorId: 10 };
        expect(matchProjectInText('add to westside project', [westsideMall, westsideDeck])).toBeNull();
        expect(matchProjectInText('add to westside mall', [westsideMall, westsideDeck])?.name).toBe('Westside Mall Expansion');

        // End-to-end turn: "change #21 to Westside project" moves #21 without polluting summary,
        // and "add to RV Home" implicitly moves latest ticket #21 back to RV Home project.
        const worker: CrewMemberProfile = {
            id: 42,
            nodeId: 1,
            name: 'rv',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['5', '6'],
        };
        const { coordinator, domain } = setupHarness({ nextTicketId: 21, members: [worker], projects: [westsideMall, rvHome] });
        const t0 = new Date('2026-12-14T16:56:00.000Z');

        await coordinator.processTurn({
            actor: worker,
            text: '3 hours framing at RV Home project',
            messageSid: 'SM-fuz-1',
            now: t0,
        });
        expect((await domain.getTicket(1, 21))?.projectName).toBe('RV Home project');

        const move1 = await coordinator.processTurn({
            actor: worker,
            text: 'change #21 to Westside project',
            messageSid: 'SM-fuz-2',
            now: new Date(t0.getTime() + 30_000),
        });
        expect(move1.reply).toBe('Moved ticket #21 to Westside Mall Expansion.');
        const afterMove1 = await domain.getTicket(1, 21);
        expect(afterMove1?.projectName).toBe('Westside Mall Expansion');
        expect(afterMove1?.summary).not.toContain('Westside');

        const move2 = await coordinator.processTurn({
            actor: worker,
            text: 'add to RV Home',
            messageSid: 'SM-fuz-3',
            now: new Date(t0.getTime() + 60_000),
        });
        expect(move2.reply).toBe('Moved ticket #21 to RV Home project.');
        expect((await domain.getTicket(1, 21))?.projectName).toBe('RV Home project');
    });

    it('uses System 0 first ($0) and falls back to Jev bounded-choice matcher for nicknames/cities/translations', async () => {
        const westsideMall: CrewProjectInfo = {
            scopeRef: '5',
            projectId: 5,
            name: 'Westside Mall Expansion',
            address: '9592 N Dominion Dr, Fresno, CA',
            coordinatorId: 10,
        };
        const rvHome: CrewProjectInfo = {
            scopeRef: '6',
            projectId: 6,
            name: 'RV Home project',
            address: '3318 Caxton Ct, San Mateo, CA',
            coordinatorId: 10,
        };
        const worker: CrewMemberProfile = {
            id: 43,
            nodeId: 1,
            name: 'rv',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['5', '6'],
        };
        let jevCalls = 0;
        const fakeJevMatcher = async ({ text, projects }: { nodeId: number; text: string; language: 'en' | 'es'; projects: readonly CrewProjectInfo[] }) => {
            jevCalls += 1;
            if (/fresno|centro comercial/i.test(text)) {
                return projects.find((p) => p.scopeRef === '5') ?? null;
            }
            if (/san mateo/i.test(text)) {
                return projects.find((p) => p.scopeRef === '6') ?? null;
            }
            return null;
        };

        const storage = new FakeHarnessStorage();
        const domain = new InMemoryCrewDomainStore({
            nextTicketId: 21,
            timeZone: 'America/Los_Angeles',
            members: [worker],
            projects: [westsideMall, rvHome],
        });
        const coordinator = new CrewCoordinator({
            storage,
            domain,
            resolveProjectWithJev: fakeJevMatcher,
        });
        const t0 = new Date('2026-12-14T17:00:00.000Z');

        // 1. System 0 exact/token match ("Westside") does NOT call Jev (jevCalls stays 0)
        const r1 = await coordinator.processTurn({
            actor: worker,
            text: '3 hours framing at Westside',
            messageSid: 'SM-jevproj-1',
            now: t0,
        });
        expect(r1.ticketId).toBe(21);
        expect((await domain.getTicket(1, 21))?.projectName).toBe('Westside Mall Expansion');
        expect(jevCalls).toBe(0);

        // 2. City nickname ("change #21 to the San Mateo house") misses System 0 -> Jev resolves cleanly
        const r2 = await coordinator.processTurn({
            actor: worker,
            text: 'change #21 to the San Mateo house',
            messageSid: 'SM-jevproj-2',
            now: new Date(t0.getTime() + 30_000),
        });
        expect(jevCalls).toBe(1);
        expect(r2.reply).toBe('Moved ticket #21 to RV Home project.');
        const t21 = await domain.getTicket(1, 21);
        expect(t21?.projectName).toBe('RV Home project');
        expect(t21?.summary).not.toContain('San Mateo');

        // 3. Implicit move in Spanish ("agrega al centro comercial") -> Jev resolves back to Westside Mall Expansion
        const r3 = await coordinator.processTurn({
            actor: worker,
            text: 'agrega al centro comercial',
            messageSid: 'SM-jevproj-3',
            now: new Date(t0.getTime() + 60_000),
        });
        expect(jevCalls).toBe(2);
        expect(r3.reply).toBe('Moved ticket #21 to Westside Mall Expansion.');
        expect((await domain.getTicket(1, 21))?.projectName).toBe('Westside Mall Expansion');
    });

    it('treats "submit #35" / "submit" / "redo" right after UNDO as a context-aware resubmit restoring hours & timesheet', async () => {
        const westsideMall: CrewProjectInfo = { scopeRef: '5', projectId: 5, name: 'Westside Mall Expansion', coordinatorId: 10 };
        const worker: CrewMemberProfile = {
            id: 44,
            nodeId: 1,
            name: 'rv',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['5'],
        };
        const { coordinator, domain } = setupHarness({ nextTicketId: 35, members: [worker], projects: [westsideMall] });
        const t0 = new Date('2026-12-14T23:44:00.000Z');

        // 1. Log 4h on #35
        const created = await coordinator.processTurn({
            actor: worker,
            text: '4 hours electrical work at Westside',
            messageSid: 'SM-redo-1',
            now: t0,
        });
        expect(created.ticketId).toBe(35);
        expect(created.lifecycleState).toBe('ACTIVE_TODAY');

        // 2. Worker sends UNDO -> ticket reverts to PENDING_HOURS (hours=null, timesheet cleared)
        const undone = await coordinator.processTurn({
            actor: worker,
            text: 'UNDO',
            messageSid: 'SM-redo-2',
            now: new Date(t0.getTime() + 120_000),
        });
        expect(undone.reply).toBe('Undone. Ticket #35 is back to what it was.');
        expect((await domain.getTicket(1, 35))?.hours).toBeNull();
        expect((await domain.getTimesheet(1, worker.id, '2026-12-14')).totalHours).toBe(0);

        // Sending UNDO a second time still says Nothing to undo (redo snapshot does not double-undo)
        const undo2 = await coordinator.processTurn({
            actor: worker,
            text: 'UNDO',
            messageSid: 'SM-redo-2b',
            now: new Date(t0.getTime() + 130_000),
        });
        expect(undo2.reply).toBe('Nothing to undo.');

        // 3. Worker sends "submit #35" -> restores the undone 4h and resubmits #35 cleanly!
        const resubmitted = await coordinator.processTurn({
            actor: worker,
            text: 'submit #35',
            messageSid: 'SM-redo-3',
            now: new Date(t0.getTime() + 180_000),
        });
        expect(resubmitted.ticketId).toBe(35);
        expect(resubmitted.lifecycleState).toBe('ACTIVE_TODAY');
        expect(resubmitted.reply).toContain('Resubmitted.');
        expect(resubmitted.reply).toContain('4h');
        expect(resubmitted.reply).toContain('#35');
        expect((await domain.getTicket(1, 35))?.hours).toBe(4);
        expect((await domain.getTimesheet(1, worker.id, '2026-12-14')).totalHours).toBe(4);

        // 4. Sending "submit #35" again when already submitted gives a clean status confirmation
        const alreadySub = await coordinator.processTurn({
            actor: worker,
            text: 'submit #35',
            messageSid: 'SM-redo-4',
            now: new Date(t0.getTime() + 200_000),
        });
        expect(alreadySub.reply).toContain('already submitted');

        // 5. UNDO again -> bare "submit" (no #35) also resubmits #35!
        await coordinator.processTurn({
            actor: worker,
            text: 'UNDO',
            messageSid: 'SM-redo-5',
            now: new Date(t0.getTime() + 210_000),
        });
        const bareResubmit = await coordinator.processTurn({
            actor: worker,
            text: 'submit',
            messageSid: 'SM-redo-6',
            now: new Date(t0.getTime() + 220_000),
        });
        expect(bareResubmit.lifecycleState).toBe('ACTIVE_TODAY');
        expect(bareResubmit.reply).toContain('Resubmitted.');
        expect((await domain.getTicket(1, 35))?.hours).toBe(4);
    });

    it('moves ticket project cleanly for "change project on ticket #41 to project RV" / "R.V." and prompts picker instead of appending details when target site is clipped', async () => {
        const projects: CrewProjectInfo[] = [
            { scopeRef: '5', projectId: 5, name: 'Hillsdale Mall Expansion', aliases: [] },
            { scopeRef: '6', projectId: 6, name: 'RV Home project', aliases: [] },
        ];
        const { coordinator, domain } = setupHarness({ nextTicketId: 41, projects });
        const worker: CrewMemberProfile = {
            id: 20,
            nodeId: 1,
            name: 'RV Worker',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['5', '6'],
        };
        const t0 = new Date('2026-12-15T17:50:00.000Z');

        // 1. Create active ticket #41 on Hillsdale Mall Expansion
        const created = await coordinator.processTurn({
            actor: worker,
            text: '1 hour masonry at Hillsdale',
            messageSid: 'SM-rv-1',
            now: t0,
        });
        expect(created.ticketId).toBe(41);
        expect((await domain.getTicket(1, 41))?.projectName).toBe('Hillsdale Mall Expansion');

        // 2. Clipped voice transcript ("Change the project on ticket 41 to.") must NOT append details;
        //    it prompts a 1-tap numbered project picker instead!
        const clipped = await coordinator.processTurn({
            actor: worker,
            text: 'Change the project on ticket 41 to.',
            audioRefs: ['https://media.example/voice-clipped.ogg'],
            messageSid: 'SM-rv-2',
            now: new Date(t0.getTime() + 20_000),
        });
        expect(clipped.handled).toBe(true);
        expect(clipped.reply).toContain('Which project should I move ticket #41 to?');
        expect(clipped.reply).toContain('1. Hillsdale Mall Expansion');
        expect(clipped.reply).toContain('2. RV Home project');
        expect((await domain.getTicket(1, 41))?.summary).not.toContain('Change the project');

        // 3. Replying "2" immediately moves #41 to RV Home project
        const picked = await coordinator.processTurn({
            actor: worker,
            text: '2',
            messageSid: 'SM-rv-3',
            now: new Date(t0.getTime() + 40_000),
        });
        expect(picked.handled).toBe(true);
        expect(picked.reply).toBe('Moved ticket #41 to RV Home project.');
        expect((await domain.getTicket(1, 41))?.projectName).toBe('RV Home project');

        // 4. Direct phrasing with acronym ("Change the project on ticket 41 to Hillsdale" then "to project RV" and "to R.V.")
        const moveBack = await coordinator.processTurn({
            actor: worker,
            text: 'Change the project on ticket 41 to Hillsdale',
            messageSid: 'SM-rv-4',
            now: new Date(t0.getTime() + 60_000),
        });
        expect(moveBack.reply).toBe('Moved ticket #41 to Hillsdale Mall Expansion.');
        expect((await domain.getTicket(1, 41))?.summary).not.toContain('the on to');

        const moveRv = await coordinator.processTurn({
            actor: worker,
            text: 'Change the project on ticket 41 to project RV',
            messageSid: 'SM-rv-5',
            now: new Date(t0.getTime() + 80_000),
        });
        expect(moveRv.reply).toBe('Moved ticket #41 to RV Home project.');
        expect((await domain.getTicket(1, 41))?.projectName).toBe('RV Home project');
        expect((await domain.getTicket(1, 41))?.summary).not.toContain('the on to');

        // 5. Dotted acronym ("R.V.") also resolves cleanly
        expect(matchProjectInText('change project on ticket 41 to R.V.', projects)?.name).toBe('RV Home project');
    });

    it('rejects garbled standalone voice notes without creating junk PENDING_HOURS drafts', async () => {
        const projects: CrewProjectInfo[] = [
            { scopeRef: '1', projectId: 1, name: 'Hillsdale Mall Expansion', aliases: [] },
        ];
        const { coordinator, domain } = setupHarness({ projects });
        const worker: CrewMemberProfile = {
            id: 21,
            nodeId: 1,
            name: 'rv',
            role: 'crew',
            language: 'en',
            assignedScopeRefs: ['1'],
        };
        const t0 = new Date('2026-12-16T17:27:00.000Z');

        const garbled = await coordinator.processTurn({
            actor: worker,
            text: 'Entity math, then you go in.',
            audioRefs: ['https://media.example/garbled.ogg'],
            messageSid: 'SM-garbled-1',
            now: t0,
        });
        expect(garbled.handled).toBe(true);
        expect(garbled.nonWorkChatter).toBe(true);
        expect(garbled.ticketId).toBeUndefined();
        expect(garbled.reply).toContain('I heard: "Entity math, then you go in."');
        expect(await domain.listMemberTickets(1, 21)).toHaveLength(0);

        // Valid trade voice note without hours still opens a draft and asks for hours
        const validVoice = await coordinator.processTurn({
            actor: worker,
            text: 'Pulling electrical conduit upstairs',
            audioRefs: ['https://media.example/work.ogg'],
            messageSid: 'SM-work-voice-2',
            now: new Date(t0.getTime() + 10_000),
        });
        expect(validVoice.handled).toBe(true);
        expect(validVoice.nonWorkChatter).toBeUndefined();
        expect(validVoice.lifecycleState).toBe('PENDING_HOURS');
        expect(validVoice.reply).toContain('How many hours');
    });
});
