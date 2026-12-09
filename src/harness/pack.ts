import {
    runConciergeSignal,
    type ConciergeProcess,
} from './concierge.js';
import type { DispatchDependencies } from './delivery.js';
import {
    createConstructionDispatchPolicy,
    type ConstructionDispatchPolicyOptions,
} from './policy.js';
import { DEFAULT_CONSTRUCTION_PROCESSES } from './processes/construction.js';
import {
    reconcileDueGoals,
    type DueGoalReconcileScope,
    type EvidenceReconcileTarget,
    type EvidenceProject,
} from './reconcile.js';
import type { HarnessStorage } from './storage.js';
import type { EvidenceEvent, PackId } from './types.js';
import type { ReconcileOptions } from '../services/foremanAgent/coordinator.js';

export interface PackPolicyOptions extends ConstructionDispatchPolicyOptions {}

export interface EvidenceReconcileContext {
    storage: HarnessStorage;
    evidence: EvidenceEvent;
    projects: readonly EvidenceProject[];
    nowIso: string;
    options?: ReconcileOptions;
}

export interface DueReconcileContext {
    storage: HarnessStorage;
    scopes: readonly DueGoalReconcileScope[];
    now: Date;
    options?: ReconcileOptions;
}

/**
 * Extensible DomainPack seam: dispatch policy, pluggable ConciergeProcess business processes
 * (live signals, periodic scrubbing, 2-way mediation, digest sections), and reconcile helpers.
 */
export interface DomainPack {
    id: PackId;
    processes: ConciergeProcess[];
    createDispatchPolicy(opts: PackPolicyOptions): DispatchDependencies['policy'];
    onEvidence?(ctx: EvidenceReconcileContext): Promise<void>;
    reconcileDue?(ctx: DueReconcileContext): Promise<void>;
}

function createFieldOpsPack(id: PackId, initialProcesses: ConciergeProcess[] = []): DomainPack {
    const pack: DomainPack = {
        id,
        processes: [...initialProcesses],
        createDispatchPolicy: createConstructionDispatchPolicy,
        async onEvidence(ctx) {
            await runConciergeSignal(
                pack.processes,
                { kind: 'evidence', evidence: ctx.evidence, projects: ctx.projects },
                { storage: ctx.storage, nowIso: ctx.nowIso, options: ctx.options },
            );
        },
        async reconcileDue(ctx) {
            await reconcileDueGoals(ctx.storage, ctx.scopes, ctx.now, ctx.options);
        },
    };
    return pack;
}

const constructionPack = createFieldOpsPack('construction', DEFAULT_CONSTRUCTION_PROCESSES);
const restorationPack = createFieldOpsPack('restoration');
const propertyMaintenancePack = createFieldOpsPack('property_maintenance');

const PACKS: Record<PackId, DomainPack> = {
    construction: constructionPack,
    restoration: restorationPack,
    property_maintenance: propertyMaintenancePack,
};

export function getDomainPack(packId: PackId): DomainPack {
    return PACKS[packId] ?? constructionPack;
}

export function listDomainPacks(): DomainPack[] {
    return Object.values(PACKS);
}

export function listPackProcesses(packId: PackId): readonly ConciergeProcess[] {
    return getDomainPack(packId).processes;
}

/** Register (or replace by id) a pluggable ConciergeProcess on a vertical pack. */
export function registerPackProcess(packId: PackId, process: ConciergeProcess): void {
    const pack = getDomainPack(packId);
    const idx = pack.processes.findIndex(p => p.id === process.id);
    if (idx >= 0) {
        pack.processes[idx] = process;
    } else {
        pack.processes.push(process);
    }
}

export function unregisterPackProcess(packId: PackId, processId: string): boolean {
    const pack = getDomainPack(packId);
    const idx = pack.processes.findIndex(p => p.id === processId);
    if (idx < 0) return false;
    pack.processes.splice(idx, 1);
    return true;
}

export type { EvidenceReconcileTarget };
