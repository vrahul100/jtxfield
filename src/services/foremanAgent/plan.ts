// The caller scopes, authorizes and validates manager input before reducing one project's history.
// deltaId is stable per source message and instruction within that message.
export interface GoalTerms {
    objective: string;
    ownerId: number;
    deadlineAt: string;
    completionRule: string;
}

export type Term = keyof GoalTerms;
export type Change = { [K in Term]: { field: K; value: GoalTerms[K] } }[Term];

export type PlanInstruction = {
    deltaId: string;
    sourceMessageId: string;
    authorId: number;
    effectiveAt: string;
    goalId: string;
} & (
    | { kind: 'add'; terms: GoalTerms }
    | { kind: 'amend'; change: Change; explicitlyReplaces: boolean }
    | { kind: 'resolve'; pendingId: string; accept: boolean }
    | { kind: 'cancel' }
);

export interface PlanGoal extends GoalTerms {
    revision: number;
    cancelled: boolean;
}

export interface PendingChange {
    id: string;
    goalId: string;
    change: Change;
}

export interface ProjectPlan {
    managerId: number;
    goals: Readonly<Record<string, PlanGoal>>;
    pending: readonly PendingChange[];
    history: readonly PlanInstruction[];
}

export function startProjectPlan(managerId: number): ProjectPlan {
    return { managerId, goals: {}, pending: [], history: [] };
}

export interface ManagerQuestion {
    recipientId: number;
    pendingId: string;
    goalId: string;
    field: Term;
    currentValue: string | number;
    proposedValue: string | number;
}

export interface PlanResult {
    plan: ProjectPlan;
    // A renderer can localize this question; ordinary changes have no outbound effect.
    managerQuestion?: ManagerQuestion;
}

export function reducePlan(plan: ProjectPlan, instruction: PlanInstruction): PlanResult {
    if (plan.history.some(entry => entry.deltaId === instruction.deltaId)) return { plan };

    const { goalId } = instruction;
    const goal = Object.hasOwn(plan.goals, goalId) ? plan.goals[goalId] : undefined;
    const next: ProjectPlan = { ...plan, history: [...plan.history, instruction] };

    if (instruction.kind === 'add') {
        if (goal) throw new Error('Goal ID already belongs to a plan item');
        next.goals = { ...plan.goals, [goalId]: { ...instruction.terms, revision: 1, cancelled: false } };
        return { plan: next };
    }
    if (!goal || goal.cancelled) throw new Error('Goal is unavailable');

    if (instruction.kind === 'cancel') {
        next.goals = { ...plan.goals, [goalId]: { ...goal, revision: goal.revision + 1, cancelled: true } };
        next.pending = plan.pending.filter(item => item.goalId !== goalId);
        return { plan: next };
    }

    let change: Change;
    if (instruction.kind === 'resolve') {
        const pending = plan.pending.find(item => item.id === instruction.pendingId && item.goalId === goalId);
        if (!pending || instruction.authorId !== plan.managerId) throw new Error('Clarification is unavailable');
        if (!instruction.accept) {
            next.pending = plan.pending.filter(item => item.id !== pending.id);
            return { plan: next };
        }
        change = pending.change;
    } else {
        change = instruction.change;
        const currentValue = goal[change.field];
        if (!instruction.explicitlyReplaces) {
            if (currentValue === change.value || plan.pending.some(item => item.goalId === goalId &&
                item.change.field === change.field && item.change.value === change.value)) {
                return { plan: next };
            }
            next.pending = [...plan.pending, { id: instruction.deltaId, goalId, change }];
            return {
                plan: next,
                managerQuestion: {
                    recipientId: plan.managerId, pendingId: instruction.deltaId, goalId,
                    field: change.field, currentValue, proposedValue: change.value,
                },
            };
        }
    }

    if (goal[change.field] !== change.value) {
        next.goals = { ...plan.goals, [goalId]: { ...goal, [change.field]: change.value, revision: goal.revision + 1 } };
    }
    next.pending = plan.pending.filter(item => item.goalId !== goalId || item.change.field !== change.field);
    return { plan: next };
}

export type InferredWorkflow =
    | { kind: 'collect_crew_hours' }
    | { kind: 'inspection_readiness'; milestone?: string }
    | { kind: 'unsupported'; reason: string };

const VAGUE_OBJECTIVE_RE = /^(?:keep\s+(?:things|it|everything|work)\s+moving|stay\s+on\s+top(?:\s+of\s+[\w\s]+)?|make\s+(?:some\s+|good\s+)?progress|do\s+good\s+work|help\s+out|work\s+hard|keep\s+going|general\s+(?:work|progress)|push\s+forward|just\s+check\s+in|watch\s+the\s+(?:site|job|project))[.!?]*$/i;

export function inferConstructionWorkflow(
    objective: string,
    completionRuleText?: string,
    explicitMilestone?: string,
): InferredWorkflow {
    const obj = objective.trim();
    const rule = (completionRuleText ?? '').trim();
    const combined = `${obj} ${rule}`.trim();

    if (!obj) {
        return { kind: 'unsupported', reason: 'Missing objective' };
    }
    if (VAGUE_OBJECTIVE_RE.test(obj) && !rule) {
        return { kind: 'unsupported', reason: 'Objective lacks an observable milestone or completion condition' };
    }
    if (/\b(?:all_assigned_workers_reported|crew'?s?\s+hours|collect\b[\s\S]*\bhours|get\b[\s\S]*\bhours|hours\s+in\b|timesheets?|horas)\b/i.test(combined)) {
        return { kind: 'collect_crew_hours' };
    }
    if (
        explicitMilestone
        || /\b(?:assigned_lead_confirmed|lead\s+confirms?|ready|readiness|inspection|inspecci[oó]n|frame|framing|panels?|wall|drywall|trench|pour|rough-in|check(?:ed)?|install(?:ed|ation)?|complete(?:d)?|done|finish(?:ed)?)\b/i.test(combined)
    ) {
        return {
            kind: 'inspection_readiness',
            ...(explicitMilestone ? { milestone: explicitMilestone } : {}),
        };
    }
    return { kind: 'unsupported', reason: 'Objective lacks an observable milestone or completion condition' };
}

export function formatConflictQuestion(
    question: ManagerQuestion,
    plan: ProjectPlan,
    lang: 'en' | 'es' = 'en',
): string {
    const targetGoal = plan.goals[question.goalId];
    const label = targetGoal?.objective || question.goalId;
    const unaffectedSameDeadline = Object.entries(plan.goals)
        .filter(([key, g]) => key !== question.goalId && !g.cancelled && question.field === 'deadlineAt' && g.deadlineAt === question.currentValue)
        .map(([, g]) => g.objective);

    if (lang === 'es') {
        const suffix = unaffectedSameDeadline.length > 0
            ? `, dejando "${unaffectedSameDeadline.join(', ')}" para ${question.currentValue}`
            : '';
        return `¿"${question.proposedValue}" reemplaza "${question.currentValue}" para "${label}" (${question.field})${suffix}?`;
    }
    if (question.field === 'deadlineAt' && unaffectedSameDeadline.length > 0) {
        return `Does ${question.proposedValue} replace ${question.currentValue}'s deadline for "${label}", with "${unaffectedSameDeadline.join(', ')}" still due ${question.currentValue}?`;
    }
    return `Does "${question.proposedValue}" replace "${question.currentValue}" for "${label}" (${question.field})?`;
}
