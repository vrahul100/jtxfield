import {
    reconcileProjectGoals,
    type ReconcileOptions,
} from '../services/foremanAgent/coordinator.js';
import type { CoordinationGoal, HarnessStorage } from './storage.js';
import type { EvidenceEvent, OutboundIntent, PackId, Scope, Tenant } from './types.js';

export interface EvidenceReconcileTarget {
    nodeId: number;
    packId: PackId;
    coordinatorId: number;
    scopeKind: Scope['scopeKind'];
    scopeRef: string;
    projectName?: string;
}

export interface ReconcileScopesResult {
    intents: OutboundIntent[];
    goals: CoordinationGoal[];
}

/**
 * Reconcile goals for scopes that just received evidence (or are due on a clock tick).
 * Empty plan instructions — evidence and time drive status / outbound intents.
 * Effect-key dedupe inside reconcileProjectGoals prevents duplicate nudges across overlapping callers.
 */
export async function reconcileScopesAfterEvidence(
    storage: HarnessStorage,
    targets: readonly EvidenceReconcileTarget[],
    nowIso: string,
    options?: ReconcileOptions,
): Promise<ReconcileScopesResult> {
    const intents: OutboundIntent[] = [];
    const goals: CoordinationGoal[] = [];
    const emitted = options?.emittedEffectKeys ?? new Set<string>();
    const seen = new Set<string>();

    for (const target of targets) {
        const key = [
            target.nodeId,
            target.packId,
            target.coordinatorId,
            target.scopeKind,
            target.scopeRef,
        ].join(':');
        if (seen.has(key)) continue;
        seen.add(key);

        const tenant: Tenant = { nodeId: target.nodeId, packId: target.packId };
        const result = await reconcileProjectGoals(
            storage,
            tenant,
            target.coordinatorId,
            {
                scopeKind: target.scopeKind,
                scopeRef: target.scopeRef,
                projectName: target.projectName ?? target.scopeRef,
            },
            [],
            nowIso,
            { ...options, emittedEffectKeys: emitted },
        );
        intents.push(...result.newIntents);
        goals.push(...result.goals);
    }

    return { intents, goals };
}

export interface EvidenceProject {
    scopeRef: string;
    name?: string;
    coordinatorId?: number;
    coordinatorIds?: readonly number[];
}

/** Build reconcile targets from an evidence event plus known project coordinators. */
export function targetsForEvidence(
    event: EvidenceEvent,
    projects: readonly EvidenceProject[],
): EvidenceReconcileTarget[] {
    const project = projects.find(p => p.scopeRef === event.scopeRef);
    if (!project) return [];
    const ids = project.coordinatorIds ?? (project.coordinatorId === undefined ? [] : [project.coordinatorId]);
    return ids.map(coordinatorId => ({
        nodeId: event.nodeId,
        packId: event.packId,
        coordinatorId,
        scopeKind: event.scopeKind,
        scopeRef: event.scopeRef,
        projectName: project.name ?? event.scopeRef,
    }));
}

export interface DueGoalReconcileScope {
    nodeId: number;
    packId: PackId;
    coordinatorId: number;
    scopeKind: Scope['scopeKind'];
    scopeRef: string;
    projectName?: string;
}

/**
 * Clock-tick reconciliation: re-evaluate open goals so due checkpoints and deadlines
 * enqueue work even when no new crew evidence arrived.
 */
export async function reconcileDueGoals(
    storage: HarnessStorage,
    scopes: readonly DueGoalReconcileScope[],
    now: Date,
    options?: ReconcileOptions,
): Promise<ReconcileScopesResult> {
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const dueTargets: EvidenceReconcileTarget[] = [];

    for (const scope of scopes) {
        const goals = await storage.listGoals(scope);
        const needsReconcile = goals.some(goal => {
            if (goal.status === 'cancelled' || goal.status === 'completed' || goal.status === 'draft') {
                return false;
            }
            if (goal.status === 'blocked' || goal.status === 'overdue') return true;
            if (Date.parse(goal.deadlineAt) <= nowMs) return true;
            if (goal.nextCheckpointAt !== null && Date.parse(goal.nextCheckpointAt) <= nowMs) return true;
            return false;
        });
        if (needsReconcile) {
            dueTargets.push({
                nodeId: scope.nodeId,
                packId: scope.packId,
                coordinatorId: scope.coordinatorId,
                scopeKind: scope.scopeKind,
                scopeRef: scope.scopeRef,
                projectName: scope.projectName ?? scope.scopeRef,
            });
        }
    }

    return reconcileScopesAfterEvidence(storage, dueTargets, nowIso, options);
}
