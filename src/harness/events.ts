import { z } from 'zod';
import type { ActorSession, CoordinationGoal, HarnessStorage, JsonValue } from './storage.js';
import type {
    BlockerSignal,
    CoordinationScope,
    EvidenceEvent,
    GoalAssessment,
    GoalStatus,
    OutboundIntent,
    RecordRef,
    Scope,
    SourceRef,
    Tenant,
    WorkflowPin,
} from './types.js';
import { zonedDayBounds } from '../services/foremanAgent/time.js';

const revision = z.number().int().positive();
const zoneName = z.string().trim().min(1);
const memberIds = z.array(z.number().int().positive());

const eventsWorkflowSchema = z.discriminatedUnion('template', [
    z.strictObject({
        template: z.literal('vendor_checkin'),
        revision,
        required_fields: z.array(z.enum(['zone', 'arrival', 'photo'])).default(['zone']),
        completion: z.literal('check_in_recorded').default('check_in_recorded'),
    }),
    z.strictObject({
        template: z.literal('incident_report'),
        revision,
        completion: z.literal('incident_recorded').default('incident_recorded'),
        resolution_template: z.literal('incident_resolution').optional(),
    }),
    z.strictObject({
        template: z.literal('incident_resolution'),
        revision,
        completion: z.literal('incident_resolved').default('incident_resolved'),
    }),
    z.strictObject({
        template: z.literal('zone_readiness'),
        revision,
        zones: z.array(zoneName).min(1),
        eligible_leads: z.record(z.string(), memberIds).default({}),
        completion: z.literal('all_zones_ready').default('all_zones_ready'),
        aggregation: z.literal('quorum').default('quorum'),
        sla_minutes: z.number().int().positive().default(15),
        on_timeout: z.enum(['silent', 'notify_coordinator', 'escalate']).default('notify_coordinator'),
    }),
    z.strictObject({
        template: z.literal('cue_change'),
        revision,
        confirmation: z.literal('explicit').default('explicit'),
    }),
]);

export type EventsWorkflow = z.infer<typeof eventsWorkflowSchema>;

// One validated per-node Events document. Retain published revisions so an open run can
// resolve exactly the settings pinned when it started.
export const eventsConfig = z.strictObject({
    workflows: z.array(eventsWorkflowSchema),
}).superRefine(({ workflows }, ctx) => {
    const keys = new Set<string>();
    workflows.forEach((workflow, index) => {
        const key = `${workflow.template}/${workflow.revision}`;
        if (keys.has(key)) {
            ctx.addIssue({ code: 'custom', path: ['workflows', index], message: 'Duplicate workflow revision' });
        }
        keys.add(key);
    });
});

export type EventsConfig = z.infer<typeof eventsConfig>;

export function resolveEventsWorkflow(
    config: EventsConfig,
    template: string,
    pinned?: WorkflowPin,
): EventsWorkflow {
    if (pinned && pinned.template !== template) throw new Error('Pinned template mismatch');
    const candidates = config.workflows.filter(workflow => workflow.template === template);
    const selected = pinned
        ? candidates.find(workflow => workflow.revision === pinned.revision)
        : candidates.sort((a, b) => b.revision - a.revision)[0];
    if (!selected) throw new Error('Events workflow revision unavailable: ' + template);
    return selected;
}

export function pinEventsWorkflow(config: EventsConfig, template: string): WorkflowPin {
    const { revision: pinnedRevision } = resolveEventsWorkflow(config, template);
    return { template, revision: pinnedRevision };
}

export function validateEventsConfigUpdate(previous: EventsConfig, input: unknown): EventsConfig {
    const next = eventsConfig.parse(input);
    for (const workflow of previous.workflows) {
        const retained = resolveEventsWorkflow(next, workflow.template, workflow);
        if (JSON.stringify(retained) !== JSON.stringify(workflow)) {
            throw new Error(`Published Events workflow revision is immutable: ${workflow.template}/${workflow.revision}`);
        }
    }
    for (const workflow of next.workflows) {
        const published = previous.workflows.filter(item => item.template === workflow.template);
        if (!published.some(item => item.revision === workflow.revision)
            && published.some(item => item.revision > workflow.revision)) {
            throw new Error(`New Events workflow revision must advance: ${workflow.template}/${workflow.revision}`);
        }
    }
    return next;
}

export type EventRole = 'producer' | 'stage_lead' | 'staff' | 'vendor' | string;

export interface EventActor {
    id: number;
    nodeId: number;
    role: EventRole;
    name?: string | null;
    zones?: readonly string[];
    language?: string | null;
}

export interface EventScopeRef {
    scopeKind: 'event' | 'zone';
    scopeRef: string;
}

export interface ZoneReadinessRule {
    kind: 'all_zones_ready';
    zones: string[];
    eligibleLeads: Record<string, number[]>;
    slaMinutes?: number;
    onTimeout?: 'silent' | 'notify_coordinator' | 'escalate';
}

export function isProducerRole(role: EventRole): boolean {
    return role === 'producer' || role === 'stage_lead' || role === 'stage-lead';
}

export function isVendorRole(role: EventRole): boolean {
    return role === 'vendor' || role === 'staff';
}

export function canShiftCue(actor: Pick<EventActor, 'role'>): boolean {
    return isProducerRole(actor.role);
}

export function canReportZoneReadiness(actorId: number, zone: string, rule: ZoneReadinessRule): boolean {
    const leads = rule.eligibleLeads[zone];
    return !leads || leads.length === 0 || leads.includes(actorId);
}

export type ReadinessState = 'ready' | 'not_ready' | 'blocked';

export interface ParsedReadinessReply {
    state: ReadinessState;
    quote: string;
}

const NOT_READY_PATTERN = /\b(?:not\s+ready|isn'?t\s+ready|no\s+listo|no\s+est[aá]\s+listo|todav[ií]a\s+no)\b/i;
const READY_PATTERN = /\b(?:ready|listo|list[aá]|green|cleared|go)\b/i;
const BLOCKER_PATTERN = /\b(?:blocked|blocker|waiting\s+(?:on|for)|held\s+up|stuck|faltan?|esperando)\b/i;

export function parseReadinessReply(text: string): ParsedReadinessReply | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    if (NOT_READY_PATTERN.test(trimmed)) {
        return { state: 'not_ready', quote: trimmed };
    }
    if (BLOCKER_PATTERN.test(trimmed)) {
        return { state: 'blocked', quote: trimmed };
    }
    if (READY_PATTERN.test(trimmed)) {
        return { state: 'ready', quote: trimmed };
    }
    return null;
}

export type EventReportKind = 'incident' | 'readiness' | 'checkin' | 'cue_change' | 'ignored';

export function classifyEventReport(text: string): EventReportKind {
    const trimmed = text.trim();
    if (!trimmed) return 'ignored';
    if (/\b(?:incident|hazard|injury|spill|damage|broken|not\s+working|out\s+of\s+service)\b/i.test(trimmed)) {
        return 'incident';
    }
    if (/\b(?:cue|segment|slot|run\s+of\s+show)\b/i.test(trimmed)
        && /\b(?:shift|move|delay|push|change)\b/i.test(trimmed)) {
        return 'cue_change';
    }
    if (parseReadinessReply(trimmed)) return 'readiness';
    if (/\b(?:arrived|on\s+site|check(?:ed)?\s*in|load(?:ed)?\s*in)\b/i.test(trimmed)) {
        return 'checkin';
    }
    return 'ignored';
}

export function extractEventBlocker(text: string): BlockerSignal | null {
    const trimmed = text.trim();
    const match = trimmed.match(
        /\b(?:blocked(?:\s+by)?|waiting\s+(?:on|for)|held\s+up|stuck(?:\s+on)?|faltan?|esperando(?:\s+por)?)\s+([^,.;!?]+)/i,
    );
    if (match) {
        return { quote: match[0].trim(), state: 'reported' };
    }
    if (/\b(?:resolved|fixed|arrived|unblocked|cleared|resuelto)\b/i.test(trimmed)) {
        return { quote: trimmed, state: 'resolved' };
    }
    return null;
}

export interface EventsReportInput {
    tenant: Tenant;
    event: EventScopeRef;
    actor: EventActor;
    text: string;
    zone?: string;
    mediaRefs?: string[];
    messageSid?: string | null;
    kind?: EventReportKind;
    occurredAt?: Date;
    effectiveDate?: string;
    recordId?: number;
}

export interface EventsReportResult {
    handled: boolean;
    kind: EventReportKind;
    reply: string;
    evidence?: EvidenceEvent;
}

export interface EventsCoordinatorOptions {
    storage: HarnessStorage;
    config: EventsConfig;
    clock?: () => Date;
    timeZone?: string;
    coordinatorId?: number;
    channel?: OutboundIntent['channel'];
}

const READY_REPLY: Record<'en' | 'es', (zone: string) => string> = {
    en: zone => `${zone} marked READY.`,
    es: zone => `${zone} marcada LISTA.`,
};

const INCIDENT_REPLY: Record<'en' | 'es', (id: number) => string> = {
    en: id => `Incident #${id} recorded. The producer has been notified.`,
    es: id => `Incidente #${id} registrado. El productor ha sido notificado.`,
};

const CHECKIN_REPLY: Record<'en' | 'es', (zone: string) => string> = {
    en: zone => `Check-in recorded for ${zone}.`,
    es: zone => `Registro confirmado para ${zone}.`,
};

function languageOf(value: string | null | undefined): 'en' | 'es' {
    return value === 'es' ? 'es' : 'en';
}

function hashRecordId(value: string): number {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) || 1;
}

function sourceFor(tenant: Tenant, actor: EventActor, messageSid?: string | null, eventId?: string): SourceRef {
    return {
        provider: 'twilio',
        accountId: `node-${tenant.nodeId}`,
        eventId: messageSid || eventId || `${tenant.packId}-${actor.id}-${Date.now()}`,
    };
}

function asRule(value: JsonValue): ZoneReadinessRule | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, JsonValue>;
    if (record.kind !== 'all_zones_ready') return null;
    const zones = Array.isArray(record.zones)
        ? record.zones.filter((zone): zone is string => typeof zone === 'string')
        : [];
    const eligibleLeads: Record<string, number[]> = {};
    if (record.eligibleLeads && typeof record.eligibleLeads === 'object' && !Array.isArray(record.eligibleLeads)) {
        for (const [zone, ids] of Object.entries(record.eligibleLeads as Record<string, JsonValue>)) {
            if (Array.isArray(ids)) {
                eligibleLeads[zone] = ids.filter((id): id is number => typeof id === 'number');
            }
        }
    }
    return {
        kind: 'all_zones_ready',
        zones,
        eligibleLeads,
        slaMinutes: typeof record.slaMinutes === 'number' ? record.slaMinutes : undefined,
        onTimeout: record.onTimeout === 'silent' || record.onTimeout === 'escalate' || record.onTimeout === 'notify_coordinator'
            ? record.onTimeout
            : undefined,
    };
}

function latestByRecord(events: readonly EvidenceEvent[]): EvidenceEvent[] {
    const latest = new Map<string, EvidenceEvent>();
    for (const event of events) {
        const key = `${event.record.kind}:${event.record.id}`;
        const existing = latest.get(key);
        if (!existing || event.record.revision >= existing.record.revision) {
            latest.set(key, event);
        }
    }
    return [...latest.values()].filter(event => !event.retracted);
}

function compareEvidence(a: EvidenceEvent, b: EvidenceEvent): number {
    const time = Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
    if (time !== 0) return time;
    if (a.record.kind !== b.record.kind) return a.record.kind.localeCompare(b.record.kind);
    if (a.record.id !== b.record.id) return a.record.id - b.record.id;
    return a.record.revision - b.record.revision;
}

export interface ZoneReadinessEvaluation {
    zones: string[];
    readyZones: string[];
    outstandingZones: string[];
    blockers: { zone: string; quote: string; actorId: number; record: RecordRef }[];
    completed: boolean;
    evidence: RecordRef[];
}

export function evaluateZoneReadinessGoal(
    goal: Pick<CoordinationGoal, 'completionRule'>,
    events: readonly EvidenceEvent[],
): ZoneReadinessEvaluation {
    const rule = asRule(goal.completionRule);
    const zones = rule?.zones ?? [];
    const active = latestByRecord(events).sort(compareEvidence);

    const readyZones: string[] = [];
    const blockers: ZoneReadinessEvaluation['blockers'] = [];
    const evidence: RecordRef[] = [];

    for (const zone of zones) {
        const zoneEvents = active.filter(event =>
            event.readiness?.milestone === zone
            && canReportZoneReadiness(event.actorId, zone, rule!),
        );
        if (zoneEvents.length === 0) continue;
        const latest = zoneEvents[zoneEvents.length - 1];
        if (latest.readiness?.ready) {
            readyZones.push(zone);
            evidence.push(latest.record);
        } else {
            const reportedBlocker = [...zoneEvents].reverse().find(event =>
                event.blocker?.state === 'reported');
            if (reportedBlocker?.blocker) {
                blockers.push({
                    zone,
                    quote: reportedBlocker.blocker.quote,
                    actorId: reportedBlocker.actorId,
                    record: reportedBlocker.record,
                });
            }
        }
    }

    const outstandingZones = zones.filter(zone => !readyZones.includes(zone));
    return {
        zones,
        readyZones,
        outstandingZones,
        blockers,
        completed: zones.length > 0 && outstandingZones.length === 0,
        evidence,
    };
}

export interface IncidentEvaluation {
    completed: boolean;
    evidence: RecordRef[];
    outstanding: string[];
}

export function evaluateIncidentReportGoal(events: readonly EvidenceEvent[]): IncidentEvaluation {
    const active = latestByRecord(events);
    const incident = active.find(event => event.record.kind === 'incident');
    return {
        completed: Boolean(incident),
        evidence: incident ? [incident.record] : [],
        outstanding: incident ? [] : ['incident_report'],
    };
}

export function evaluateIncidentResolutionGoal(events: readonly EvidenceEvent[]): IncidentEvaluation {
    const active = latestByRecord(events);
    const resolved = active.find(event =>
        event.record.kind === 'incident' && event.blocker?.state === 'resolved');
    return {
        completed: Boolean(resolved),
        evidence: resolved ? [resolved.record] : [],
        outstanding: resolved ? [] : ['incident_resolution'],
    };
}

export interface EventsGoalEvaluation {
    status: GoalStatus;
    completed: boolean;
    evidence: RecordRef[];
    outstanding: string[];
    blockers: { zone: string; quote: string; actorId: number; record: RecordRef }[];
    readiness?: ZoneReadinessEvaluation;
}

export function evaluateEventsGoal(
    goal: CoordinationGoal,
    events: readonly EvidenceEvent[],
    nowIso?: string,
): EventsGoalEvaluation {
    if (goal.workflow.template === 'zone_readiness') {
        const readiness = evaluateZoneReadinessGoal(goal, events);
        return {
            status: readiness.completed ? 'completed' : readiness.blockers.length > 0 ? 'blocked' : 'active',
            completed: readiness.completed,
            evidence: readiness.evidence,
            outstanding: readiness.outstandingZones,
            blockers: readiness.blockers,
            readiness,
        };
    }
    if (goal.workflow.template === 'incident_report') {
        const incident = evaluateIncidentReportGoal(events);
        return {
            status: incident.completed ? 'completed' : 'active',
            completed: incident.completed,
            evidence: incident.evidence,
            outstanding: incident.outstanding,
            blockers: [],
        };
    }
    if (goal.workflow.template === 'incident_resolution') {
        const resolution = evaluateIncidentResolutionGoal(events);
        return {
            status: resolution.completed ? 'completed' : 'active',
            completed: resolution.completed,
            evidence: resolution.evidence,
            outstanding: resolution.outstanding,
            blockers: [],
        };
    }
    if (goal.workflow.template === 'vendor_checkin') {
        const checkin = latestByRecord(events).find(event => event.record.kind === 'checkin');
        return {
            status: checkin ? 'completed' : 'active',
            completed: Boolean(checkin),
            evidence: checkin ? [checkin.record] : [],
            outstanding: checkin ? [] : ['vendor_checkin'],
            blockers: [],
        };
    }
    const completed = goal.status === 'completed';
    return {
        status: completed ? 'completed' : 'active',
        completed,
        evidence: goal.linkedEvidence,
        outstanding: completed ? [] : ['confirmation_required'],
        blockers: [],
    };
}

export interface EventsReconcileResult {
    goal: CoordinationGoal;
    assessment: GoalAssessment;
    newIntents: OutboundIntent[];
}

function eventIntent(
    goal: CoordinationGoal,
    effectKey: string,
    purpose: OutboundIntent['purpose'],
    recipientId: number,
    body: string,
    nowIso: string,
    expiresAt: string,
    sourceEventId: string,
    coordinatorId = goal.coordinatorId,
): OutboundIntent {
    return {
        nodeId: goal.nodeId,
        packId: goal.packId,
        scopeKind: goal.scopeKind,
        scopeRef: goal.scopeRef,
        version: 1,
        effectKey,
        goal: { id: goal.id, revision: goal.revision },
        source: {
            provider: 'harness',
            accountId: `node-${goal.nodeId}`,
            eventId: sourceEventId,
        },
        coordinatorId,
        recipientId,
        purpose,
        channel: 'whatsapp',
        body,
        releaseAt: nowIso,
        expiresAt,
    };
}

export async function reconcileEventGoal(
    storage: Pick<HarnessStorage, 'listEvidence' | 'saveGoal' | 'enqueue'>,
    goal: CoordinationGoal,
    nowIso: string,
    options?: {
        memberNames?: Readonly<Record<number, string>>;
        language?: 'en' | 'es';
        emittedEffectKeys?: Set<string>;
    },
): Promise<EventsReconcileResult> {
    const events = await storage.listEvidence(goal);
    const evaluation = evaluateEventsGoal(goal, events, nowIso);
    const nowMs = Date.parse(nowIso);
    const deadlineMs = Date.parse(goal.deadlineAt);
    const isPastDeadline = Number.isFinite(nowMs) && Number.isFinite(deadlineMs) && nowMs >= deadlineMs;

    let status: GoalStatus = evaluation.status;
    if (status !== 'completed' && isPastDeadline) status = 'overdue';

    const nextGoal: CoordinationGoal = status === goal.status
        ? goal
        : {
            ...goal,
            revision: goal.revision + 1,
            status,
            linkedEvidence: evaluation.evidence,
        };

    const emitted = options?.emittedEffectKeys ?? new Set<string>();
    const newIntents: OutboundIntent[] = [];
    const enqueueOnce = async (intent: OutboundIntent) => {
        if (emitted.has(intent.effectKey)) return;
        emitted.add(intent.effectKey);
        newIntents.push(intent);
        await storage.enqueue(intent);
    };

    const lang = options?.language ?? 'en';
    const expiresAt = new Date(nowMs + 60 * 60 * 1000).toISOString();
    const rule = asRule(goal.completionRule);

    if (status === 'completed' && goal.status !== 'completed') {
        await enqueueOnce(eventIntent(
            nextGoal,
            `events:result:goal:${goal.id}:revision:${nextGoal.revision}`,
            'digest',
            goal.coordinatorId,
            lang === 'es'
                ? `Meta "${goal.objective}" completada.`
                : `Goal "${goal.objective}" completed.`,
            nowIso,
            expiresAt,
            `events-result-${goal.id}-${nextGoal.revision}`,
        ));
    }

    if (status === 'overdue' && goal.status !== 'overdue') {
        await enqueueOnce(eventIntent(
            nextGoal,
            `events:overdue:goal:${goal.id}:revision:${nextGoal.revision}`,
            'digest',
            goal.coordinatorId,
            lang === 'es'
                ? `Meta "${goal.objective}" vencida. Pendiente: ${evaluation.outstanding.join(', ')}.`
                : `Goal "${goal.objective}" is overdue. Outstanding: ${evaluation.outstanding.join(', ')}.`,
            nowIso,
            expiresAt,
            `events-overdue-${goal.id}-${nextGoal.revision}`,
        ));
    }

    for (const blocker of evaluation.blockers) {
        const name = options?.memberNames?.[blocker.actorId];
        const who = name ? `${name} (#${blocker.actorId})` : `member #${blocker.actorId}`;
        await enqueueOnce(eventIntent(
            nextGoal,
            `events:blocker:goal:${goal.id}:zone:${blocker.zone}:quote:${hashRecordId(blocker.quote)}`,
            'blocker',
            goal.coordinatorId,
            lang === 'es'
                ? `${blocker.zone} bloqueada: "${blocker.quote}" (${who}).`
                : `${blocker.zone} blocked: "${blocker.quote}" (${who}).`,
            nowIso,
            expiresAt,
            `events-blocker-${goal.id}-${blocker.zone}`,
        ));
    }

    const slaAt = goal.nextCheckpointAt ? Date.parse(goal.nextCheckpointAt) : deadlineMs;
    const slaDue = Number.isFinite(slaAt) && nowMs >= slaAt;
    if (
        slaDue
        && (status === 'active' || status === 'blocked')
        && evaluation.outstanding.length > 0
        && (rule?.onTimeout ?? 'notify_coordinator') !== 'silent'
    ) {
        await enqueueOnce(eventIntent(
            nextGoal,
            `events:sla:goal:${goal.id}:checkpoint:${goal.nextCheckpointAt ?? goal.deadlineAt}`,
            'digest',
            goal.coordinatorId,
            lang === 'es'
                ? `SLA de ${goal.objective}: esperando ${evaluation.outstanding.join(', ')}.`
                : `SLA on ${goal.objective}: waiting on ${evaluation.outstanding.join(', ')}.`,
            nowIso,
            expiresAt,
            `events-sla-${goal.id}`,
        ));
    }

    if (status === 'active' || status === 'blocked') {
        for (const zone of evaluation.outstanding) {
            const leads = rule?.eligibleLeads[zone] ?? [];
            for (const leadId of leads) {
                await enqueueOnce(eventIntent(
                    nextGoal,
                    `events:missing:goal:${goal.id}:revision:${nextGoal.revision}:zone:${zone}:member:${leadId}`,
                    'missing_fact',
                    leadId,
                    lang === 'es'
                        ? `¿Está ${zone} lista para el evento?`
                        : `Is ${zone} ready for the event?`,
                    nowIso,
                    expiresAt,
                    `events-missing-${goal.id}-${zone}-${leadId}`,
                ));
            }
        }
    }

    if (nextGoal !== goal) {
        await storage.saveGoal(nextGoal, goal.revision);
    }

    const assessment: GoalAssessment = {
        nodeId: goal.nodeId,
        packId: goal.packId,
        coordinatorId: goal.coordinatorId,
        scopeKind: goal.scopeKind,
        scopeRef: goal.scopeRef,
        version: 1,
        goalId: goal.id,
        expectedRevision: goal.revision,
        status: nextGoal.status,
        evidence: nextGoal.linkedEvidence,
        blockers: evaluation.blockers.length > 0
            ? evaluation.blockers.map(blocker => ({ quote: blocker.quote, state: 'reported' }))
            : undefined,
        outstanding: evaluation.outstanding,
        nextCheckpointAt: nextGoal.nextCheckpointAt,
    };

    return { goal: nextGoal, assessment, newIntents };
}

export class EventsCoordinator {
    private nextRecordId = 1;
    private readonly clock: () => Date;
    private readonly timeZone: string;
    private readonly coordinatorId: number;

    constructor(private readonly options: EventsCoordinatorOptions) {
        this.clock = options.clock ?? (() => new Date());
        this.timeZone = options.timeZone ?? 'UTC';
        this.coordinatorId = options.coordinatorId ?? 1;
    }

    private recordId(input: EventsReportInput): number {
        if (input.recordId !== undefined) return input.recordId;
        if (input.messageSid) return hashRecordId(input.messageSid);
        return this.nextRecordId++;
    }

    async handleReport(input: EventsReportInput): Promise<EventsReportResult> {
        const kind = input.kind ?? classifyEventReport(input.text);
        if (kind === 'ignored' || kind === 'cue_change') {
            return { handled: false, kind, reply: '' };
        }

        const now = input.occurredAt ?? this.clock();
        const effectiveDate = input.effectiveDate ?? zonedDayBounds(this.timeZone, now).label;
        const source = sourceFor(input.tenant, input.actor, input.messageSid);
        const recordId = this.recordId(input);
        const lang = languageOf(input.actor.language);
        const zone = input.zone ?? input.actor.zones?.[0] ?? 'general';
        const tenantScope: CoordinationScope = {
            ...input.tenant,
            coordinatorId: this.coordinatorId,
            scopeKind: input.event.scopeKind,
            scopeRef: input.event.scopeRef,
        };

        if (kind === 'incident') {
            const evidence: EvidenceEvent = {
                ...tenantScope,
                version: 1,
                source,
                actorId: input.actor.id,
                record: { kind: 'incident', id: recordId, revision: 1 },
                occurredAt: now.toISOString(),
                effectiveDate,
                summary: input.text.trim(),
                hours: null,
                blocker: extractEventBlocker(input.text),
                readiness: null,
                retracted: false,
            };
            await this.options.storage.appendEvidence(evidence);
            return {
                handled: true,
                kind,
                reply: INCIDENT_REPLY[lang](recordId),
                evidence,
            };
        }

        if (kind === 'readiness') {
            const parsed = parseReadinessReply(input.text);
            if (!parsed) return { handled: false, kind: 'ignored', reply: '' };
            const evidence: EvidenceEvent = {
                ...tenantScope,
                version: 1,
                source,
                actorId: input.actor.id,
                record: { kind: 'reply', id: recordId, revision: 1 },
                occurredAt: now.toISOString(),
                effectiveDate,
                summary: input.text.trim(),
                hours: null,
                blocker: parsed.state === 'blocked' ? { quote: parsed.quote, state: 'reported' } : null,
                readiness: { milestone: zone, ready: parsed.state === 'ready' },
                retracted: false,
            };
            await this.options.storage.appendEvidence(evidence);
            return {
                handled: true,
                kind,
                reply: READY_REPLY[lang](zone),
                evidence,
            };
        }

        const evidence: EvidenceEvent = {
            ...tenantScope,
            version: 1,
            source,
            actorId: input.actor.id,
            record: { kind: 'checkin', id: recordId, revision: 1 },
            occurredAt: now.toISOString(),
            effectiveDate,
            summary: input.text.trim(),
            hours: null,
            blocker: null,
            readiness: null,
            retracted: false,
        };
        await this.options.storage.appendEvidence(evidence);
        return { handled: true, kind, reply: CHECKIN_REPLY[lang](zone), evidence };
    }

    async handleCueShiftTurn(input: {
        tenant: Tenant;
        actor: EventActor;
        event: EventScopeRef;
        text: string;
        fromCue?: string;
        toCue?: string;
    }): Promise<{ handled: boolean; requiresConfirmation: boolean; applied: boolean; reply: string }> {
        const lang = languageOf(input.actor.language);
        if (!canShiftCue(input.actor)) {
            return {
                handled: true,
                requiresConfirmation: false,
                applied: false,
                reply: lang === 'es' ? 'No tienes permiso para mover el cue.' : 'You are not authorized to shift the cue.',
            };
        }

        const now = this.clock();
        const sessionDate = zonedDayBounds(this.timeZone, now).label;
        const key = {
            ...input.tenant,
            memberId: input.actor.id,
            sessionDate,
        };
        const current = await this.options.storage.getSession(key);
        const pending = current?.pendingTurn as Record<string, JsonValue> | null | undefined;
        const isConfirmation = /^(?:yes|y|s[ií]|confirm|confirmo|go\s+ahead|adelante)[.!?\s]*$/i.test(input.text.trim());
        const proposed = this.parseCueShift(input.text) ?? {
            fromCue: input.fromCue ?? 'current',
            toCue: input.toCue ?? 'next',
        };

        if (!isConfirmation) {
            const nextSession: ActorSession = current
                ? {
                    ...current,
                    revision: current.revision + 1,
                    pendingTurn: {
                        kind: 'cue_change',
                        fromCue: proposed.fromCue,
                        toCue: proposed.toCue,
                        eventRef: input.event.scopeRef,
                        expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
                    },
                }
                : {
                    ...input.tenant,
                    memberId: input.actor.id,
                    sessionDate,
                    revision: 1,
                    context: null,
                    pendingTurn: {
                        kind: 'cue_change',
                        fromCue: proposed.fromCue,
                        toCue: proposed.toCue,
                        eventRef: input.event.scopeRef,
                        expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
                    },
                    lastUndoableAction: null,
                    recentTurns: [],
                    recentTargets: [],
                    nudgeCount: 0,
                    lastNudgeAt: null,
                    snoozeNudgesUntil: null,
                    shiftReconciled: false,
                };
            await this.options.storage.saveSession(nextSession, current?.revision ?? null);
            return {
                handled: true,
                requiresConfirmation: true,
                applied: false,
                reply: lang === 'es'
                    ? `¿Mover el cue de ${proposed.fromCue} a ${proposed.toCue}? Responde SÍ para confirmar.`
                    : `Shift the ${proposed.fromCue} cue to ${proposed.toCue}? Reply YES to confirm.`,
            };
        }

        const activePending = pending && pending.kind === 'cue_change' ? pending : null;
        if (!activePending) {
            return {
                handled: true,
                requiresConfirmation: false,
                applied: false,
                reply: lang === 'es' ? 'No hay un cambio de cue pendiente.' : 'There is no pending cue change.',
            };
        }
        const expiresAt = typeof activePending.expiresAt === 'string' ? activePending.expiresAt : null;
        if (expiresAt && Date.parse(expiresAt) <= now.getTime()) {
            return {
                handled: true,
                requiresConfirmation: false,
                applied: false,
                reply: lang === 'es' ? 'El cambio de cue expiró. Propón uno nuevo.' : 'That cue change expired. Propose a new one.',
            };
        }

        const fromCue = String(activePending.fromCue ?? 'current');
        const toCue = String(activePending.toCue ?? 'next');
        const source = sourceFor(input.tenant, input.actor, undefined, `cue-${fromCue}-${toCue}`);
        const evidence: EvidenceEvent = {
            nodeId: input.tenant.nodeId,
            packId: input.tenant.packId,
            scopeKind: input.event.scopeKind,
            scopeRef: input.event.scopeRef,
            version: 1,
            source,
            actorId: input.actor.id,
            record: { kind: 'reply', id: this.nextRecordId++, revision: 1 },
            occurredAt: now.toISOString(),
            effectiveDate: sessionDate,
            summary: `Cue ${fromCue} -> ${toCue} confirmed`,
            hours: null,
            blocker: null,
            readiness: null,
            retracted: false,
        };
        await this.options.storage.appendEvidence(evidence);
        if (current) {
            await this.options.storage.saveSession(
                { ...current, revision: current.revision + 1, pendingTurn: null },
                current.revision,
            );
        }
        return {
            handled: true,
            requiresConfirmation: false,
            applied: true,
            reply: lang === 'es'
                ? `Cue movido de ${fromCue} a ${toCue}.`
                : `Cue shifted from ${fromCue} to ${toCue}.`,
        };
    }

    private parseCueShift(text: string): { fromCue: string; toCue: string } | null {
        const match = text.match(
            /(?:shift|move|delay|push|change)\s+(?:the\s+)?([a-z0-9 ]+?)\s+(?:cue|segment|slot)\s+(?:to|until|by)\s+([a-z0-9: ]+)/i,
        );
        if (!match) return null;
        return { fromCue: match[1].trim(), toCue: match[2].trim() };
    }

    async reconcile(goal: CoordinationGoal, nowIso?: string): Promise<EventsReconcileResult> {
        return reconcileEventGoal(this.options.storage, goal, nowIso ?? this.clock().toISOString());
    }
}

export function eventsScope(
    tenant: Tenant,
    coordinatorId: number,
    eventRef: string,
    scopeKind: Scope['scopeKind'] = 'event',
): CoordinationScope {
    return { ...tenant, coordinatorId, scopeKind, scopeRef: eventRef };
}
