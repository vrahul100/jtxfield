import { describe, expect, it } from 'vitest';
import { planInstructions, planTools } from '../src/services/foremanAgent/tellPlan.js';

const note = 'Tell Carlos to finish the electrical rough-in at Hillsdale today, tell Ana to fix the back gate at Westside, and let the team know inspection is at 2';
describe('Tell and Track planner', () => {
    it('keeps recipient boundaries with and without punctuation', () => {
        for (const text of [note, note.replaceAll(',', '')]) {
            const actions = planInstructions(text)!.actions;
            expect(actions.map(a => a.kind)).toEqual(['save', 'direct', 'save', 'direct', 'broadcast']);
            expect(actions[0]).toMatchObject({ title: 'Finish the electrical rough-in', site: 'Hillsdale', weekly: false });
            expect(actions[1]).toMatchObject({ body: 'finish the electrical rough-in at Hillsdale today' });
            expect(actions[4]).toMatchObject({ body: 'inspection is at 2' });
        }
    });
    it('scopes Spanish times and handles mixed speech', () => {
        const text = 'Dile a Carlos que termine el rough-in en Hillsdale hoy y dile a Ana que arregle la puerta en Westside esta semana';
        expect(planInstructions(text)!.actions.filter(a => a.kind === 'save').map(a => [a.site, a.weekly]))
            .toEqual([['Hillsdale', false], ['Westside', true]]);
        expect(planInstructions(text.replace('dile a Ana que arregle', 'tell Ana to fix'))!.actions).toHaveLength(4);
    });
    it('distinguishes multiple verbs, nouns, questions and own work', () => {
        expect(planInstructions('Tell Carlos to finish the rough-in and fix the gate at Hillsdale')!.actions.map(a => a.kind)).toEqual(['save', 'save', 'direct']);
        expect(planInstructions('Tell Carlos to install trim and baseboards at Westside')!.actions).toHaveLength(2);
        expect(planInstructions('Ask Carlos if the rough-in is done')).toBeNull();
        expect(planInstructions('At Hillsdale, get the rough-in done')!.actions[0]).toMatchObject({ kind: 'save', site: 'Hillsdale' });
        expect(planInstructions('I did 2 hours site walk and I worked 3 hours')).toBeNull();
        const t = 'Tell Ana to check #12, change Mike’s hours to 3, and I did 2 hours site walk at Hillsdale';
        expect(planInstructions(t)!.actions.map(a => a.kind)).toEqual(['direct', 'refuse', 'labor']);
        expect(planInstructions(t + ' and I worked 4 hours')!.actions.some(a => a.kind === 'labor')).toBe(false);
    });
    it('admits only complete clauses', () => {
        const seven = Array(7).fill('Ask Carlos if ready').join(', ');
        expect(planInstructions(seven + ', tell Ana to fix gate at Westside, tell Carlos to call')).toMatchObject({ omitted: 2, actions: { length: 7 } });
        expect(planInstructions(seven + ', tell Carlos to call')!.actions).toHaveLength(8);
    });
    it('keeps quotes intact and withholds uncertain spans', () => {
        expect(planInstructions('Tell Carlos "tell Ana to call" and tell Jose to wait')!.actions).toHaveLength(2);
        expect(planInstructions('Tell Carlos to finish and Ana to check #9')!.actions[0].kind).toBe('clarify');
    });
    it('validates tool proposals and deduplicates before execution', () => {
        const call = { id: '1', name: 'relay_to_worker', arguments: { worker_name: 'Carlos', question: 'finish the electrical rough-in' } };
        const plan = planTools(note, [call, call, { ...call, arguments: { ...call.arguments, worker_name: 'Ana' } }]);
        expect(plan.actions.map(a => a.kind)).toEqual(['direct', 'invalid']);
    });
    it('leaves negated requests and notification-only commands out of the assignment path', () => {
        expect(planInstructions("Don't tell Carlos to fix the door at Westside")).toBeNull();
        expect(planInstructions('Did you tell Ana to finish at Westside?')).toBeNull();
        expect(planInstructions('Tell everyone to log hours before 5pm')).toBeNull();
        expect(planInstructions('Tell Carlos to wait and Ana fix the gate')!.actions[0].kind).toBe('clarify');
        expect(planInstructions('Ask Ana to repair the gate at Westside')!.actions.map(a => a.kind)).toEqual(['save', 'direct']);
    });
    it('rejects model-supplied hours, targets, and status changes without a grounded command', () => {
        const plan = planTools('Ask Carlos if framing is done', [
            { id: '1', name: 'handoff_to_work_log', arguments: { reason: 'I worked 5 hours' } },
            { id: '2', name: 'relay_to_project_crew', arguments: { project_name: 'all', question: 'framing' } },
            { id: '4', name: 'update_goal_status', arguments: { goal_query: 'framing', status: 'completed' } },
            { id: '3', name: 'create_goal', arguments: { objective: 'framing', timeframe: 'today' } },
        ]);
        expect(plan.actions.every(a => a.kind === 'invalid')).toBe(true);
    });
    it('accepts natural phrasing and LLM-paraphrased relay bodies when the recipient is grounded', () => {
        const plan = planTools('touch base with Tomas about getting concrete work done', [
            {
                id: '1',
                name: 'relay_to_worker',
                arguments: { worker_name: 'Tomas', question: 'How is the concrete work coming along?' },
            },
        ]);
        expect(plan.actions).toEqual([
            {
                id: 0,
                clause: 0,
                span: 'touch base with Tomas about getting concrete work done',
                kind: 'direct',
                target: 'Tomas',
                body: 'How is the concrete work coming along?',
            },
        ]);
    });
});
