import { describe, expect, it } from 'vitest';
import { reducePlan, startProjectPlan, type PlanInstruction } from '../src/services/foremanAgent/plan.js';

const stamp = { authorId: 1, sourceMessageId: 'msg1', effectiveAt: '2026-11-28T09:00:00Z' };
const wall: PlanInstruction = {
    ...stamp, deltaId: 'msg1/1', goalId: 'panels', kind: 'add',
    terms: { ownerId: 5, objective: 'Install east wall panels', deadlineAt: 'today', completionRule: 'Lead confirms installation' },
};
const frame: PlanInstruction = { ...wall, deltaId: 'msg1/2', goalId: 'frame', terms: { ...wall.terms, objective: 'Frame check', completionRule: 'Lead confirms check' } };
const move: PlanInstruction = {
    ...stamp, authorId: 2, sourceMessageId: 'msg2', deltaId: 'msg2/1', goalId: 'panels',
    kind: 'amend', change: { field: 'deadlineAt', value: 'tomorrow' }, explicitlyReplaces: false,
};
const resolve: PlanInstruction = {
    ...stamp, sourceMessageId: 'msg3', deltaId: 'msg3/1', goalId: 'panels', kind: 'resolve',
    pendingId: move.deltaId, accept: true,
};

function fixture() {
    const initial = reducePlan(startProjectPlan(1), wall);
    const added = reducePlan(initial.plan, frame);
    expect(initial.managerQuestion).toBeUndefined();
    expect(added.managerQuestion).toBeUndefined();
    return reducePlan(added.plan, move);
}

describe('project plan deltas', () => {
    it('keeps accepted expectations until the responsible manager resolves the disputed field', () => {
        const pending = fixture();
        expect(pending.managerQuestion).toMatchObject({ recipientId: 1, currentValue: 'today', proposedValue: 'tomorrow' });
        expect(pending.plan.goals.panels.deadlineAt).toBe('today');
        expect(pending.plan.pending.map(p => p.goalId)).toEqual(['panels']);
        expect(reducePlan(pending.plan, move)).toEqual({ plan: pending.plan });
        expect(() => reducePlan(pending.plan, { ...resolve, authorId: 2 })).toThrow('Clarification');
        const fixed = reducePlan(pending.plan, resolve);
        expect(fixed.managerQuestion).toBeUndefined();
        expect(fixed.plan.pending).toEqual([]);
        expect(fixed.plan.goals.panels).toEqual({ ...wall.terms, revision: 2, cancelled: false, deadlineAt: 'tomorrow' });
        expect(fixed.plan.goals.frame).toBe(pending.plan.goals.frame);
        expect(pending.plan.goals.panels.revision).toBe(1);
        expect(reducePlan(fixed.plan, resolve).plan).toBe(fixed.plan);
    });

    it('keeps the current deadline on rejection, and invalidates stale responses on cancellation', () => {
        const { plan } = fixture();
        const denied = reducePlan(plan, { ...resolve, accept: false });
        expect(denied.plan.goals.panels.deadlineAt).toBe('today');
        expect(denied.plan.pending).toEqual([]);
        const cancelled = reducePlan(plan, { ...stamp, goalId: 'panels', kind: 'cancel', deltaId: 'cancel' });
        expect(cancelled.plan.goals.panels.cancelled).toBe(true);
        expect(cancelled.plan.pending).toEqual([]);
        expect(() => reducePlan(cancelled.plan, resolve)).toThrow();
    });

    it('applies explicit replacement and deduplicates equivalent pending proposals', () => {
        const { plan } = fixture();
        expect(reducePlan(plan, { ...move, deltaId: 'same' }).managerQuestion).toBeUndefined();
        const replaced = reducePlan(plan, { ...move, deltaId: 'explicit', explicitlyReplaces: true });
        expect(replaced.plan.goals.panels.deadlineAt).toBe('tomorrow');
        expect(replaced.plan.pending).toEqual([]);
        expect(() => reducePlan(replaced.plan, resolve)).toThrow('Clarification');
    });

    it('preserves independent changes while a deadline is pending', () => {
        const { plan } = fixture();
        const reassigned = reducePlan(plan, {
            ...stamp, deltaId: 'reassign', goalId: 'panels', kind: 'amend',
            change: { field: 'ownerId', value: 6 }, explicitlyReplaces: true,
        });
        expect(reassigned.managerQuestion).toBeUndefined();
        expect(reassigned.plan.pending).toEqual(plan.pending);
        const fixed = reducePlan(reassigned.plan, resolve);
        expect(fixed.plan.goals.panels).toEqual({ ...wall.terms, ownerId: 6, deadlineAt: 'tomorrow', revision: 3, cancelled: false });
        expect(fixed.plan.goals.frame).toBe(plan.goals.frame);
    });

    it('clears a dispute when the accepted deadline is explicitly reaffirmed', () => {
        const { plan } = fixture();
        const reaffirmed = reducePlan(plan, {
            ...move, ...stamp, deltaId: 'reaffirm',
            change: { field: 'deadlineAt', value: 'today' }, explicitlyReplaces: true,
        });
        expect(reaffirmed.managerQuestion).toBeUndefined();
        expect(reaffirmed.plan.pending).toEqual([]);
        expect(reaffirmed.plan.goals.panels).toBe(plan.goals.panels);
    });
});
