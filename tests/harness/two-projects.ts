import type { CoordinationGoal } from '../../src/harness/storage.js';
import type { CoordinationScope, EvidenceEvent, InboundReceipt, OutboundIntent } from '../../src/harness/types.js';
import { constructionConfig, pinWorkflow } from '../../src/harness/workflows.js';

export function twoProjects() {
    const westside: CoordinationScope = {
        nodeId: 1, packId: 'construction', coordinatorId: 10, scopeKind: 'project', scopeRef: '101',
    };
    const cityHall: CoordinationScope = { ...westside, scopeRef: '102' };
    const config = constructionConfig.parse({ workflows: [
        { template: 'work_log', revision: 1 },
        { template: 'collect_crew_hours', revision: 1 },
        { template: 'inspection_readiness', revision: 1 },
    ] });
    const now = '2026-11-25T23:00:00.000Z';
    const expiresAt = '2026-11-26T01:00:00.000Z';
    const receipt: InboundReceipt = {
        nodeId: 1, packId: 'construction', version: 1,
        source: { provider: 'twilio', accountId: 'construction-fixture', eventId: 'city-hall-report' },
        actorId: 20, receivedAt: now, text: '3.5 hours framing, waiting on brackets', mediaRefs: [],
    };
    const report: EvidenceEvent = {
        ...cityHall, version: 1, source: receipt.source, actorId: receipt.actorId,
        record: { kind: 'bucket', id: 11, revision: 1 }, occurredAt: now, effectiveDate: '2026-11-25',
        summary: 'Framing', hours: 3.5, blocker: { quote: 'waiting on brackets', state: 'reported' },
        readiness: null, retracted: false,
    };
    const hoursGoal: CoordinationGoal = {
        ...cityHall, id: 2, revision: 1, workflow: pinWorkflow(config, 'collect_crew_hours'),
        objective: 'Collect City Hall crew hours', ownerId: 10,
        participants: [{ memberId: 20, role: 'crew', assignedAt: now }, { memberId: 21, role: 'crew', assignedAt: now }],
        period: { startsOn: '2026-11-23', endsOn: '2026-11-27' }, deadlineAt: '2026-11-28T01:00:00.000Z',
        nextCheckpointAt: now, completionRule: { kind: 'all_assigned_workers_reported' }, status: 'active', linkedEvidence: [],
    };
    const readinessGoal: CoordinationGoal = {
        ...hoursGoal, ...westside, id: 1, workflow: pinWorkflow(config, 'inspection_readiness'),
        objective: 'Confirm Westside inspection readiness', ownerId: 22,
        participants: [{ memberId: 22, role: 'lead', assignedAt: now }],
        completionRule: { kind: 'assigned_lead_confirmed' },
    };
    const reminder: OutboundIntent = {
        ...cityHall, version: 1, effectKey: 'goal:2:1:member:21:checkpoint:2026-11-25',
        goal: { id: hoursGoal.id, revision: hoursGoal.revision },
        source: { provider: 'harness', accountId: 'construction-fixture', eventId: 'wednesday-checkpoint' },
        recipientId: 21, purpose: 'missing_fact', channel: 'whatsapp',
        body: 'How many hours on City Hall today?', releaseAt: now, expiresAt,
    };
    return { config, westside, cityHall, now, receipt, report, hoursGoal, readinessGoal, reminder };
}
