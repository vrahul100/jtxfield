import { describe, expect, it } from 'vitest';
import {
    classifyClauseSignal,
    decorateReplyWithGoalMatch,
    hasMeaningfulWorkContext,
    matchGoalsHeuristically,
} from '../src/services/goalLinker.js';
import { splitCompoundObjectives, type SiteGoalRow } from '../src/services/siteGoals.js';

function makeGoal(id: number, title: string, status: SiteGoalRow['status'] = 'open'): SiteGoalRow {
    return {
        id,
        node_id: 2,
        project_id: 10,
        title,
        status,
        horizon: 'today',
        due_date: '2026-12-15',
        blocker_note: null,
        blocker_bucket_id: null,
        completed_at: null,
        completed_by_bucket_id: null,
        created_by_member_id: 1,
        created_by_user_id: null,
        source: 'whatsapp',
        source_message_id: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
    };
}

describe('Fluid Goal Linking — Office Manager Glue', () => {
    it('splits compound Boss directives into distinct deliverables while keeping noun pairs intact', () => {
        expect(splitCompoundObjectives('get the north trench dug and fix the back gate')).toEqual([
            'Get the north trench dug',
            'Fix the back gate',
        ]);

        expect(splitCompoundObjectives('paint trim and baseboards; clean up debris and trash')).toEqual([
            'Paint trim and baseboards',
            'Clean up debris and trash',
        ]);
    });

    it('rejects context-free logs ("4 hours") so payroll saves without fake goal matching', () => {
        expect(hasMeaningfulWorkContext('4 hours', 'Westside Mall')).toBe(false);
        expect(hasMeaningfulWorkContext('worked 6h today at Westside', 'Westside Mall')).toBe(false);
        expect(hasMeaningfulWorkContext('4h digging north trench', 'Westside Mall')).toBe(true);
    });

    it('matches progress in English and Spanish without requiring task codes', () => {
        const goals = [
            makeGoal(1, 'Dig north trench'),
            makeGoal(2, 'Fix the back gate'),
        ];

        const esMatch = matchGoalsHeuristically('4 horas excavando zanja lado norte', 'Westside Mall', goals);
        expect(esMatch.length).toBe(1);
        expect(esMatch[0].goalId).toBe(1);
        expect(esMatch[0].signal).toBe('progress');
    });

    it('marks a goal completed when crew reports finishing it (EN & ES)', () => {
        const goals = [
            makeGoal(1, 'Dig north trench'),
            makeGoal(2, 'Fix the back gate'),
        ];

        const doneMatch = matchGoalsHeuristically('2h finished fixing the back gate, latches fine now', 'Westside Mall', goals);
        expect(doneMatch[0].goalId).toBe(2);
        expect(doneMatch[0].signal).toBe('completed');

        const esDone = matchGoalsHeuristically('terminamos de arreglar la puerta trasera, ya quedó', 'Westside Mall', goals);
        expect(esDone[0].goalId).toBe(2);
        expect(esDone[0].signal).toBe('completed');
    });

    it('never marks a goal completed on "almost done" or "casi listo"', () => {
        expect(classifyClauseSignal('4h almost done digging the north trench').signal).toBe('progress');
        expect(classifyClauseSignal('casi listo con la zanja norte').signal).toBe('progress');

        const goals = [makeGoal(1, 'Dig north trench')];
        const m = matchGoalsHeuristically('4h almost done with the north trench', 'Westside Mall', goals);
        expect(m[0].signal).toBe('progress');
    });

    it('extracts blocker signals when crew hits an obstacle', () => {
        const goals = [makeGoal(1, 'Dig north trench')];
        const m = matchGoalsHeuristically('2h digging north trench, stopped — hit unmarked water pipe', 'Westside Mall', goals);
        expect(m[0].goalId).toBe(1);
        expect(m[0].signal).toBe('blocked');
        expect(m[0].blockerQuote).toContain('hit unmarked water pipe');
    });

    it('leaves unrelated general site work unlinked (Other / Unplanned Work)', () => {
        const goals = [
            makeGoal(1, 'Dig north trench'),
            makeGoal(2, 'Fix the back gate'),
        ];
        const m = matchGoalsHeuristically('3h unloading lumber by loading dock', 'Westside Mall', goals);
        expect(m).toEqual([]);
    });

    it('decorates the existing single-line crew receipt cleanly without extra messages', () => {
        const receipt = 'Got it. 2h on ticket #43 · Westside Mall Expansion. Reply UNDO to revert.';
        const decorated = decorateReplyWithGoalMatch(receipt, {
            goalId: 2,
            goalTitle: 'Fix the back gate',
            signal: 'completed',
            confidence: 0.91,
            matchSource: 'ai',
        });
        expect(decorated).toBe('Got it. 2h on ticket #43 · Westside Mall Expansion (✅ Fix the back gate). Reply UNDO to revert.');
    });

    it('matches a single-clause update to at most ONE active goal and never attaches blocked tickets to already-completed goals', () => {
        const goals = [
            makeGoal(1, 'Finish rough-in electrical conduit & panel terminations', 'completed'),
            makeGoal(2, 'Get the rough and electrical done', 'open'),
            makeGoal(3, 'Finish the electrical rough-in', 'in_progress'),
        ];

        const blocked = matchGoalsHeuristically(
            'Tres horas de roughing eléctrico esperando el panel en Hillsdale Mall Expansion',
            'Hillsdale Mall Expansion',
            goals,
        );
        expect(blocked).toHaveLength(1);
        expect(blocked[0].goalId).not.toBe(1);
        expect(blocked[0].signal).toBe('blocked');
    });
});
