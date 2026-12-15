import { describe, expect, it, vi } from 'vitest';
import type { Sql } from 'postgres';
import { FakeHarnessStorage } from './harness/fakes.js';
import { classifyForemanMessage } from '../src/services/foremanAgent/classify.js';
import { parseGoalCommand } from '../src/services/foremanAgent/goals.js';
import { handleForemanTurn, maybeForwardWorkerRelay } from '../src/services/foremanAgent/handle.js';
import { isEligibleForForemanQA, type ForemanQACompletionFn } from '../src/services/foremanAgent/qa.js';
import { isQuietHours, zonedDayBounds } from '../src/services/foremanAgent/time.js';

const PT = 'America/Los_Angeles';
const midday = new Date('2026-09-26T20:00:00.000Z'); // 1:00 PM PDT

function fakeSql(state: {
    members: any[];
    txns?: any[];
    drafts?: any[];
    projects?: any[];
    timezone?: string;
}) {
    const tag = async (strings: TemplateStringsArray) => {
        const query = strings.join(' ');
        if (query.includes('FROM nodes')) return [{ timezone: state.timezone ?? PT }];
        if (query.includes('FROM projects')) return state.projects ?? [];
        if (query.includes('JOIN worker_site_activity')) {
            return state.members.filter(m => m.site_foreman_id === foreman.id);
        }
        if (query.includes('FROM members')) return state.members;
        if (query.includes('FROM txns')) return state.txns ?? [];
        if (query.includes('draft_hours_pending')) return state.drafts ?? [];
        return [];
    };
    return { sql: tag as unknown as Sql, storage: new FakeHarnessStorage() };
}

const foreman = {
    id: 1,
    company_id: 10,
    full_name: 'Sam Reyes',
    phone_number: '+15550001',
    language_preference: 'en',
};

describe('classifyForemanMessage', () => {
    it('keeps the foreman\'s own labor on the worker logger', () => {
        expect(classifyForemanMessage('4 hours drywall downtown', false).kind).toBe('fall_through');
        expect(classifyForemanMessage('change ticket 11 to 6 hours', false).kind).toBe('fall_through');
        expect(classifyForemanMessage('photo of the panel', true).kind).toBe('fall_through');
    });

    it('catches crew commands', () => {
        expect(classifyForemanMessage("who's missing hours", false).kind).toBe('crew_status');
        expect(classifyForemanMessage('wrap up', false).kind).toBe('end_of_day');
        const ask = classifyForemanMessage('ask Carlos if the trench was included', false);
        expect(ask).toEqual({
            kind: 'ask_worker',
            workerName: 'Carlos',
            question: 'if the trench was included',
        });
        expect(classifyForemanMessage("change Mike's hours to 3", false).kind).toBe('refuse_payroll_edit');

        // Project-specific queries
        expect(classifyForemanMessage('status on Downtown', false)).toEqual({
            kind: 'crew_status',
            projectName: 'Downtown',
        });
        expect(classifyForemanMessage("how's Downtown", false)).toEqual({
            kind: 'crew_status',
            projectName: 'Downtown',
        });
        expect(classifyForemanMessage('ask the Downtown crew if inspection passed', false)).toEqual({
            kind: 'collect_project_status',
            projectName: 'Downtown',
            question: 'if inspection passed',
        });

        // Worker relays mentioning a ticket ID, @mentions, and team broadcasts
        expect(classifyForemanMessage('tell rv to update #12 & add more details', false)).toEqual({
            kind: 'ask_worker',
            workerName: 'rv',
            question: 'update #12 & add more details',
        });
        expect(classifyForemanMessage('@rv add more details to #12', false)).toEqual({
            kind: 'ask_worker',
            workerName: 'rv',
            question: 'add more details to #12',
        });
        expect(classifyForemanMessage('rv: add more details to #12', false)).toEqual({
            kind: 'ask_worker',
            workerName: 'rv',
            question: 'add more details to #12',
        });
        expect(classifyForemanMessage('let the team know inspection is at 2pm', false)).toEqual({
            kind: 'collect_project_status',
            projectName: 'all',
            question: 'inspection is at 2pm',
        });
        expect(classifyForemanMessage('tell everyone to log hours before 5pm', false)).toEqual({
            kind: 'collect_project_status',
            projectName: 'all',
            question: 'log hours before 5pm',
        });
        expect(classifyForemanMessage('tell me who is missing hours', false).kind).toBe('crew_status');
        expect(classifyForemanMessage('ask status on rv', false).kind).toBe('fall_through');
        expect(classifyForemanMessage('ask for an update from rv', false).kind).toBe('fall_through');
    });
});

describe('work day clock', () => {
    it('bounds a Pacific work day in UTC', () => {
        const bounds = zonedDayBounds(PT, midday);
        expect(bounds.label).toBe('2026-09-26');
        expect(bounds.start.toISOString()).toBe('2026-09-26T07:00:00.000Z');
        expect(bounds.end.toISOString()).toBe('2026-09-27T07:00:00.000Z');
    });

    it('treats 6:00 PM through 6:29 AM as quiet', () => {
        expect(isQuietHours(PT, new Date('2026-09-27T02:00:00.000Z'))).toBe(true); // 7:00 PM
        expect(isQuietHours(PT, new Date('2026-09-26T13:00:00.000Z'))).toBe(true); // 6:00 AM
        expect(isQuietHours(PT, new Date('2026-09-26T13:30:00.000Z'))).toBe(false); // 6:30 AM
        expect(isQuietHours(PT, midday)).toBe(false);
    });
});

describe('handleForemanTurn', () => {
    const carlos = {
        id: 2,
        full_name: 'Carlos Diaz',
        phone_number: '+15550002',
        language_preference: 'en',
        last_inbound_at: new Date('2026-09-26T16:00:00.000Z'),
        member_kind: 'worker',
        site_foreman_id: 1,
    };
    const mike = {
        id: 3,
        full_name: 'Mike Chen',
        phone_number: '+15550003',
        language_preference: 'es',
        last_inbound_at: new Date('2026-09-26T15:00:00.000Z'),
        member_kind: 'worker',
        site_foreman_id: 1,
    };

    it('reports logged hours and open drafts without inventing time', async () => {
        const unassignedWorker = {
            id: 4,
            full_name: 'rv',
            phone_number: '+15550004',
            language_preference: 'en',
            last_inbound_at: new Date('2026-09-26T17:00:00.000Z'),
            member_kind: 'worker',
            site_foreman_id: 1,
        };
        const otherForemanWorker = {
            id: 5,
            full_name: 'Other Crew',
            phone_number: '+15550005',
            language_preference: 'en',
            last_inbound_at: new Date('2026-09-26T17:00:00.000Z'),
            member_kind: 'worker',
            site_foreman_id: 99,
        };
        const { sql } = fakeSql({
            members: [carlos, mike, unassignedWorker, otherForemanWorker],
            txns: [{ user_id: 2, time: '6.0', project_name: 'Downtown' }],
            drafts: [{ member_id: 3, summary: 'Framing', project_name: 'Downtown' }],
        });
        const result = await handleForemanTurn({
            sql,
            foreman,
            text: "who's missing hours",
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
        });
        expect(result.handled).toBe(true);
        if (result.handled) {
            expect(result.reply).toContain('Carlos Diaz');
            expect(result.reply).toContain('rv');
            expect(result.reply).not.toContain('Other Crew');
        }
    });

    it('reports logged hours and open drafts (original fixture)', async () => {
        const { sql } = fakeSql({
            members: [carlos, mike],
            txns: [{ user_id: 2, time: '6.0', project_name: 'Downtown' }],
            drafts: [{ member_id: 3, summary: 'Framing', project_name: 'Downtown' }],
        });
        const result = await handleForemanTurn({
            sql,
            foreman,
            text: "who's missing hours",
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
        });
        expect(result.handled).toBe(true);
        if (!result.handled) return;
        expect(result.reply).toContain('Carlos Diaz — 6h · Downtown');
        expect(result.reply).toContain('Mike Chen — hours missing · Framing');
        expect(result.reply).not.toContain('8h');
    });

    it('refuses to rewrite hours', async () => {
        const result = await handleForemanTurn({
            sql: fakeSql({ members: [] }).sql,
            foreman,
            text: "change Mike's hours to 8",
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
        });
        expect(result.handled).toBe(true);
        if (result.handled) expect(result.reply).toContain("won't change hours");
    });

    it('filters crew snapshot by project name', async () => {
        const { sql } = fakeSql({
            members: [carlos, mike],
            txns: [{ user_id: 2, time: '6', project_name: 'Downtown' }],
            drafts: [{ member_id: 3, summary: 'Framing', project_name: 'Westside' }],
        });
        const turn = await handleForemanTurn({
            sql,
            foreman,
            text: 'status on Downtown',
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
        });
        expect(turn.handled).toBe(true);
        if (turn.handled) {
            expect(turn.reply).toContain('Carlos Diaz');
            expect(turn.reply).not.toContain('Mike Chen');
        }
    });

    it('answers open-ended crew questions via System 2 read-only tools', async () => {
        const { sql } = fakeSql({
            members: [carlos, mike],
            txns: [{ user_id: 2, time: '6', project_name: 'Westside' }],
        });
        let seenToolResult = '';
        const mockComplete: ForemanQACompletionFn = vi.fn(async ({ messages }) => {
            const toolMsg = messages.find((m) => m.role === 'tool');
            if (!toolMsg) {
                return {
                    content: null,
                    toolCalls: [{ id: 'call_1', name: 'list_crew', arguments: {} }],
                };
            }
            seenToolResult = typeof toolMsg.content === 'string' ? toolMsg.content : '';
            return {
                content: 'Your crew:\n• Carlos Diaz (6h · Westside)\n• Mike Chen (0h)',
                toolCalls: [],
            };
        });

        const turn = await handleForemanTurn({
            sql,
            foreman,
            text: 'who is all my crew ?',
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
            qaOptions: { complete: mockComplete },
        });

        expect(turn.handled).toBe(true);
        if (turn.handled) {
            expect(turn.reply).toContain('Carlos Diaz');
            expect(turn.reply).toContain('Mike Chen');
        }
        expect(seenToolResult).toContain('Carlos Diaz');
        expect(seenToolResult).toContain('Mike Chen');
        expect(mockComplete).toHaveBeenCalledTimes(2);
    });

    it('hands off foreman own work logs to CrewCoordinator when System 2 calls handoff_to_work_log', async () => {
        const { sql } = fakeSql({ members: [carlos] });
        const mockComplete: ForemanQACompletionFn = vi.fn(async () => ({
            content: null,
            toolCalls: [{ id: 'call_1', name: 'handoff_to_work_log', arguments: { reason: 'foreman logging own work' } }],
        }));

        const turn = await handleForemanTurn({
            sql,
            foreman,
            text: 'finished framing the second floor hallway',
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
            qaOptions: { complete: mockComplete },
        });

        expect(turn.handled).toBe(false);
    });

    it('skips System 2 Q&A when the foreman has an active pendingTurn expectation', async () => {
        const { sql } = fakeSql({ members: [carlos] });
        const storage = new FakeHarnessStorage();
        await storage.saveSession({
            nodeId: foreman.company_id,
            packId: 'construction',
            memberId: foreman.id,
            sessionDate: '2026-09-26',
            activeTicketId: 42,
            pendingTurn: {
                kind: 'expectation',
                expecting: 'PROJECT',
                targetTicketId: 42,
                targetRevision: 0,
                scopeKind: 'project',
                scopeRef: '',
                expiresAt: new Date(midday.getTime() + 60_000).toISOString(),
            },
            undoAction: null,
            recentTurns: [],
            revision: 1,
            updatedAt: midday.toISOString(),
        }, null);
        const mockComplete: ForemanQACompletionFn = vi.fn();

        const turn = await handleForemanTurn({
            sql,
            foreman,
            text: 'Westside',
            hasMedia: false,
            now: midday,
            harnessStorage: storage,
            qaOptions: { complete: mockComplete },
        });

        expect(turn.handled).toBe(false);
        expect(mockComplete).not.toHaveBeenCalled();
    });

    it('does not fall through to work-log creation if System 2 fails on a question', async () => {
        const { sql } = fakeSql({ members: [carlos] });
        const mockComplete: ForemanQACompletionFn = vi.fn(async () => {
            throw new Error('Groq timeout');
        });

        const turn = await handleForemanTurn({
            sql,
            foreman,
            text: 'who is all my crew ?',
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
            qaOptions: { complete: mockComplete },
        });

        expect(turn.handled).toBe(true);
        if (turn.handled) {
            expect(turn.reply).toContain('crew');
        }
    });

    it('persists recent turns in ActorSession and passes them as context to follow-up System 2 turns', async () => {
        const { sql } = fakeSql({
            members: [carlos, mike],
            txns: [{ user_id: 2, time: '6', project_name: 'Downtown' }],
            drafts: [{ member_id: 3, summary: 'Framing', project_name: 'Westside' }],
        });
        const storage = new FakeHarnessStorage();

        // Turn 1: handled deterministically ("status on Downtown")
        const turn1 = await handleForemanTurn({
            sql,
            foreman,
            text: 'status on Downtown',
            hasMedia: false,
            now: midday,
            harnessStorage: storage,
        });
        expect(turn1.handled).toBe(true);

        // Turn 2: natural follow-up ("what about Westside?") hits System 2 with Turn 1 in history
        let capturedMessages: any[] = [];
        const mockComplete: ForemanQACompletionFn = vi.fn(async ({ messages }) => {
            capturedMessages = messages;
            return {
                content: 'On Westside, Mike Chen has missing hours for Framing.',
                toolCalls: [],
            };
        });

        const turn2 = await handleForemanTurn({
            sql,
            foreman,
            text: 'what about Westside?',
            hasMedia: false,
            now: midday,
            harnessStorage: storage,
            qaOptions: { complete: mockComplete },
        });

        expect(turn2.handled).toBe(true);
        expect(capturedMessages.some((m) => m.role === 'user' && m.content === 'status on Downtown')).toBe(true);
        expect(capturedMessages.some((m) => m.role === 'assistant' && String(m.content).includes('Carlos Diaz'))).toBe(true);
        expect(capturedMessages[capturedMessages.length - 1]).toEqual({ role: 'user', content: 'what about Westside?' });

        // Session should now have 4 messages (2 turns)
        const session = await storage.getSession({
            nodeId: foreman.company_id,
            packId: 'construction',
            memberId: foreman.id,
            sessionDate: '2026-09-26',
        });
        expect(session?.recentTurns.length).toBe(4);
    });

    it('executes relay_to_worker through the deterministic policy-gated askWorker handler', async () => {
        const { sql } = fakeSql({
            members: [carlos, mike],
        });
        const mockComplete: ForemanQACompletionFn = vi.fn(async () => ({
            content: null,
            toolCalls: [{
                id: 'call_relay',
                name: 'relay_to_worker',
                arguments: { worker_name: 'UnknownWorker', question: 'is framing done?' },
            }],
        }));

        const turn = await handleForemanTurn({
            sql,
            foreman,
            text: 'can you check with UnknownWorker if framing is done?',
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
            qaOptions: { complete: mockComplete },
        });

        expect(turn.handled).toBe(true);
        if (turn.handled) {
            // Deterministic askWorker reply — LLM never gets to fabricate a send confirmation
            expect(turn.reply).toContain('I can\'t find "UnknownWorker" on the crew');
            expect(turn.reply).toContain('Carlos Diaz');
        }
        expect(mockComplete).toHaveBeenCalledTimes(1);
    });

    it('executes create_goal through the deterministic goalTurn planner', async () => {
        const { sql } = fakeSql({
            members: [carlos, mike],
            projects: [{ id: 101, name: 'Westside' }],
        });
        const mockComplete: ForemanQACompletionFn = vi.fn(async () => ({
            content: null,
            toolCalls: [{
                id: 'call_goal',
                name: 'create_goal',
                arguments: { timeframe: 'today', objective: 'Westside framing ready for inspection' },
            }],
        }));

        const turn = await handleForemanTurn({
            sql,
            foreman,
            text: 'make sure Westside framing is ready for inspection today',
            hasMedia: false,
            now: midday,
            harnessStorage: new FakeHarnessStorage(),
            qaOptions: { complete: mockComplete },
        });

        expect(turn.handled).toBe(true);
        if (turn.handled) {
            expect(turn.reply).toContain('Tracking goal #1');
        }
        expect(mockComplete).toHaveBeenCalledTimes(1);
    });

});

describe('isEligibleForForemanQA', () => {
    it('excludes media, ticket edits, bare controls, and explicit own-hours statements', () => {
        expect(isEligibleForForemanQA('who is all my crew ?', false)).toBe(true);
        expect(isEligibleForForemanQA('what projects do we have', false)).toBe(true);
        expect(isEligibleForForemanQA('did Carlos log 4 hours?', false)).toBe(true);
        expect(isEligibleForForemanQA('rv add more details to #12', false)).toBe(true);
        expect(isEligibleForForemanQA('what is ticket #12?', false)).toBe(true);
        expect(isEligibleForForemanQA('4 hours drywall', false)).toBe(false);
        expect(isEligibleForForemanQA('#11 change to 5 hours', false)).toBe(false);
        expect(isEligibleForForemanQA('change ticket 11 to 6 hours', false)).toBe(false);
        expect(isEligibleForForemanQA('1', false)).toBe(false);
        expect(isEligibleForForemanQA('UNDO', false)).toBe(false);
        expect(isEligibleForForemanQA('who is all my crew?', true)).toBe(false);
    });
});

describe('maybeForwardWorkerRelay', () => {
    it('leaves photos on the work logger', async () => {
        const reply = await maybeForwardWorkerRelay({
            sql: (async () => {
                throw new Error('should not query');
            }) as unknown as Sql,
            worker: {
                id: 2,
                company_id: 10,
                full_name: 'Carlos Diaz',
                language_preference: 'en',
            },
            text: '',
            hasMedia: true,
            now: midday,
        });
        expect(reply).toBeNull();
    });
});

describe('parseGoalCommand (typed & spoken voice transcripts)', () => {
    it('accepts both typed colons and spoken Whisper comma/space transcripts without catching questions or own hours', () => {
        expect(parseGoalCommand('Today: finish electrical work at Westside')).toEqual({
            kind: 'plan',
            weekly: false,
            objective: 'finish electrical work at Westside',
        });
        expect(parseGoalCommand('Today, finish electrical work at Westside.')).toEqual({
            kind: 'plan',
            weekly: false,
            objective: 'finish electrical work at Westside',
        });
        expect(parseGoalCommand('This week finish Westside framing.')).toEqual({
            kind: 'plan',
            weekly: true,
            objective: 'finish Westside framing',
        });
        expect(parseGoalCommand('Goal done 1.')).toEqual({ kind: 'done', id: '1' });
        expect(parseGoalCommand('Cancel goal number 2.')).toEqual({ kind: 'cancel', id: '2' });

        // Must NOT hijack questions or foreman's own work log
        expect(parseGoalCommand('Today, who is missing hours?')).toBeNull();
        expect(parseGoalCommand('Today 4 hours drywall')).toBeNull();
        expect(parseGoalCommand('Today I worked 5 hours at Westside')).toBeNull();
    });
});
