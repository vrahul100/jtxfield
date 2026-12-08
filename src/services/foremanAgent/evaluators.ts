import type { CoordinationGoal, JsonValue } from '../../harness/storage.js';
import type { BlockerSignal, EvidenceEvent, RecordRef } from '../../harness/types.js';
import { constructionConfig, resolveWorkflow } from '../../harness/workflows.js';
import type { z } from 'zod';

export type ConstructionConfig = z.infer<typeof constructionConfig>;

export interface CollapsedEvidence {
    /** Highest record.revision per (record.kind, record.id), ordered chronologically then by arrival. */
    latest: EvidenceEvent[];
    /** Non-retracted latest revisions. */
    active: EvidenceEvent[];
    /** Record keys ("kind:id") whose latest revision is retracted. */
    retractedKeys: Set<string>;
}

function recordKey(ref: Pick<RecordRef, 'kind' | 'id'>): string {
    return `${ref.kind}:${ref.id}`;
}

/**
 * Collapse scoped EvidenceEvents so only the highest `record.revision` per `(record.kind, record.id)`
 * is authoritative. Retracted latest revisions are excluded from `active`.
 */
export function collapseAuthoritativeEvidence(events: readonly EvidenceEvent[]): CollapsedEvidence {
    const byRecord = new Map<string, { event: EvidenceEvent; index: number }>();
    events.forEach((event, index) => {
        const key = recordKey(event.record);
        const current = byRecord.get(key);
        if (!current || event.record.revision > current.event.record.revision) {
            byRecord.set(key, { event, index });
        }
    });

    const latestEntries = [...byRecord.values()].sort((a, b) => {
        const tA = Date.parse(a.event.occurredAt);
        const tB = Date.parse(b.event.occurredAt);
        if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) return tA - tB;
        return a.index - b.index;
    });

    const latest = latestEntries.map(entry => entry.event);
    const active: EvidenceEvent[] = [];
    const retractedKeys = new Set<string>();
    for (const event of latest) {
        if (event.retracted) {
            retractedKeys.add(recordKey(event.record));
        } else {
            active.push(event);
        }
    }
    return { latest, active, retractedKeys };
}

function ruleObject(rule: JsonValue): Record<string, JsonValue> | null {
    if (rule && typeof rule === 'object' && !Array.isArray(rule)) {
        return rule as Record<string, JsonValue>;
    }
    return null;
}

export function resolveExpectedCrewIds(goal: CoordinationGoal, overrideIds?: readonly number[]): number[] {
    if (overrideIds) return [...new Set(overrideIds)];
    const crew = goal.participants
        .filter(p => p.role === 'crew' || p.role === 'worker')
        .map(p => p.memberId);
    if (crew.length > 0) return [...new Set(crew)];
    const nonLead = goal.participants
        .filter(p => p.memberId !== goal.coordinatorId)
        .map(p => p.memberId);
    return [...new Set(nonLead)];
}

export function resolveAuthorizedLeadIds(goal: CoordinationGoal, overrideLeadIds?: readonly number[]): number[] {
    if (overrideLeadIds) return [...new Set(overrideLeadIds)];
    const leadParticipants = goal.participants
        .filter(p => p.role === 'lead')
        .map(p => p.memberId);
    if (goal.ownerId !== null && goal.ownerId !== goal.coordinatorId) {
        if (leadParticipants.includes(goal.ownerId)) return [...new Set(leadParticipants)];
        return [goal.ownerId];
    }
    if (leadParticipants.length > 0) return [...new Set(leadParticipants)];
    if (goal.ownerId !== null) return [goal.ownerId];
    return [];
}

export function extractGoalMilestone(goal: CoordinationGoal): string | null {
    const obj = ruleObject(goal.completionRule);
    if (obj && typeof obj.milestone === 'string' && obj.milestone.trim()) {
        return obj.milestone.trim();
    }
    return null;
}

export function matchesMilestone(targetMilestone: string | null, reportedMilestone: string): boolean {
    if (!targetMilestone) return true;
    const normTarget = targetMilestone.trim().toLowerCase().replace(/\s+/g, ' ');
    const normReported = reportedMilestone.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!normReported) return false;
    return normTarget === normReported || normTarget.includes(normReported) || normReported.includes(normTarget);
}

export interface CrewHoursEvaluation {
    kind: 'collect_crew_hours';
    satisfied: boolean;
    expectedWorkerIds: number[];
    reportedWorkerIds: number[];
    missingWorkerIds: number[];
    totalHours: number;
    qualifyingEvidence: RecordRef[];
    supportingEvidence: RecordRef[];
    outstanding: string[];
}

export function evaluateCrewHoursGoal(
    goal: CoordinationGoal,
    events: readonly EvidenceEvent[],
    options?: { assignedParticipantIds?: readonly number[]; memberNames?: Readonly<Record<number, string>> },
): CrewHoursEvaluation {
    const { active } = collapseAuthoritativeEvidence(events);
    const expectedWorkerIds = resolveExpectedCrewIds(goal, options?.assignedParticipantIds);
    const expectedSet = new Set(expectedWorkerIds);
    const rule = ruleObject(goal.completionRule);
    const pinnedWorkDate = rule && typeof rule.workDate === 'string' ? rule.workDate : null;

    const inPeriod = active.filter(event => {
        if (pinnedWorkDate) return event.effectiveDate === pinnedWorkDate;
        return event.effectiveDate >= goal.period.startsOn && event.effectiveDate <= goal.period.endsOn;
    });

    // Only worker-stated positive hours count; progress-only updates (hours === null) do not satisfy hours logs.
    const qualifyingEvents = inPeriod.filter(event =>
        expectedSet.has(event.actorId)
        && event.hours !== null
        && typeof event.hours === 'number'
        && Number.isFinite(event.hours)
        && event.hours > 0,
    );

    const reportedSet = new Set(qualifyingEvents.map(event => event.actorId));
    const reportedWorkerIds = expectedWorkerIds.filter(id => reportedSet.has(id));
    const missingWorkerIds = expectedWorkerIds.filter(id => !reportedSet.has(id));
    const rawHours = qualifyingEvents.reduce((sum, event) => sum + (event.hours ?? 0), 0);
    const totalHours = Math.round(rawHours * 100) / 100;

    const outstanding = expectedWorkerIds.length === 0
        ? ['unassigned_crew']
        : missingWorkerIds.map(id => {
            const name = options?.memberNames?.[id];
            return name ? `missing_hours:${id}:${name}` : `missing_hours:${id}`;
        });

    return {
        kind: 'collect_crew_hours',
        satisfied: expectedWorkerIds.length > 0 && missingWorkerIds.length === 0,
        expectedWorkerIds,
        reportedWorkerIds,
        missingWorkerIds,
        totalHours,
        qualifyingEvidence: qualifyingEvents.map(event => event.record),
        supportingEvidence: inPeriod.map(event => event.record),
        outstanding,
    };
}

export interface ActiveBlocker {
    key: string;
    signal: BlockerSignal;
    event: EvidenceEvent;
}

export interface InspectionReadinessEvaluation {
    kind: 'inspection_readiness';
    satisfied: boolean;
    milestone: string | null;
    authorizedLeadIds: number[];
    leadConfirmation: EvidenceEvent | null;
    activeBlockers: ActiveBlocker[];
    qualifyingEvidence: RecordRef[];
    supportingEvidence: RecordRef[];
    outstanding: string[];
}

function normalizeBlockerKey(quote: string): string {
    return quote.trim().toLowerCase().replace(/\s+/g, ' ') || 'blocker';
}

export function evaluateInspectionReadinessGoal(
    goal: CoordinationGoal,
    events: readonly EvidenceEvent[],
    options?: { authorizedLeadIds?: readonly number[]; memberNames?: Readonly<Record<number, string>> },
): InspectionReadinessEvaluation {
    const { active } = collapseAuthoritativeEvidence(events);
    const authorizedLeadIds = resolveAuthorizedLeadIds(goal, options?.authorizedLeadIds);
    const leadSet = new Set(authorizedLeadIds);
    const milestone = extractGoalMilestone(goal);

    const activeBlockerMap = new Map<string, ActiveBlocker>();
    let leadConfirmation: EvidenceEvent | null = null;
    const supportingEvidence: RecordRef[] = [];

    for (const event of active) {
        supportingEvidence.push(event.record);

        if (event.blocker) {
            const key = normalizeBlockerKey(event.blocker.quote);
            if (event.blocker.state === 'reported') {
                activeBlockerMap.set(key, { key, signal: event.blocker, event });
                leadConfirmation = null;
            } else if (event.blocker.state === 'resolved') {
                if (!event.blocker.quote.trim()) {
                    activeBlockerMap.clear();
                } else if (activeBlockerMap.has(key)) {
                    activeBlockerMap.delete(key);
                } else {
                    for (const existingKey of [...activeBlockerMap.keys()]) {
                        if (existingKey.includes(key) || key.includes(existingKey)) {
                            activeBlockerMap.delete(existingKey);
                        }
                    }
                }
            }
        }

        if (event.readiness && matchesMilestone(milestone, event.readiness.milestone)) {
            if (leadSet.has(event.actorId)) {
                if (event.readiness.ready && event.blocker?.state !== 'reported') {
                    leadConfirmation = event;
                    activeBlockerMap.clear();
                } else if (!event.readiness.ready) {
                    leadConfirmation = null;
                }
            }
        }
    }

    const activeBlockers = [...activeBlockerMap.values()];
    const outstanding: string[] = [];
    if (authorizedLeadIds.length === 0) {
        outstanding.push('unassigned_lead');
    } else if (!leadConfirmation) {
        for (const blocker of activeBlockers) {
            outstanding.push(`blocker:${blocker.signal.quote}`);
        }
        const leadLabels = authorizedLeadIds.map(id => options?.memberNames?.[id] ? `${id}:${options.memberNames[id]}` : String(id));
        const milestonePart = milestone ? `:${milestone}` : '';
        outstanding.push(`awaiting_lead_readiness:${leadLabels.join(',')}${milestonePart}`);
    }

    return {
        kind: 'inspection_readiness',
        satisfied: authorizedLeadIds.length > 0 && leadConfirmation !== null,
        milestone,
        authorizedLeadIds,
        leadConfirmation,
        activeBlockers,
        qualifyingEvidence: leadConfirmation ? [leadConfirmation.record] : [],
        supportingEvidence,
        outstanding,
    };
}

export type ConstructionGoalEvaluation =
    | CrewHoursEvaluation
    | InspectionReadinessEvaluation
    | {
        kind: 'unsupported';
        satisfied: false;
        qualifyingEvidence: RecordRef[];
        supportingEvidence: RecordRef[];
        activeBlockers: ActiveBlocker[];
        outstanding: string[];
    };

export function evaluateConstructionGoal(
    goal: CoordinationGoal,
    events: readonly EvidenceEvent[],
    options?: {
        config?: ConstructionConfig;
        assignedParticipantIds?: readonly number[];
        authorizedLeadIds?: readonly number[];
        memberNames?: Readonly<Record<number, string>>;
    },
): ConstructionGoalEvaluation {
    if (options?.config && (goal.workflow.template === 'collect_crew_hours' || goal.workflow.template === 'inspection_readiness')) {
        resolveWorkflow(options.config, goal.workflow.template, goal.workflow);
    }
    if (goal.workflow.template === 'collect_crew_hours') {
        return evaluateCrewHoursGoal(goal, events, {
            assignedParticipantIds: options?.assignedParticipantIds,
            memberNames: options?.memberNames,
        });
    }
    if (goal.workflow.template === 'inspection_readiness') {
        return evaluateInspectionReadinessGoal(goal, events, {
            authorizedLeadIds: options?.authorizedLeadIds,
            memberNames: options?.memberNames,
        });
    }
    const { active } = collapseAuthoritativeEvidence(events);
    return {
        kind: 'unsupported',
        satisfied: false,
        qualifyingEvidence: [],
        supportingEvidence: active.map(e => e.record),
        activeBlockers: [],
        outstanding: ['clarification_required'],
    };
}
