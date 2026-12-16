import { describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_JEV_THRESHOLDS,
    NONE_OR_UNCLEAR_KEY,
    buildRouteCandidates,
    evaluateRoutingReplay,
    extractHoursFromText,
    extractTicketIds,
    resolveDeterministicRoute,
    routeWithJev,
    runShadowRoute,
    type ActiveDelivery,
    type JevClient,
    type JevEvaluationRequest,
    type JevEvaluationResponse,
    type OpenTicket,
    type PendingTurnPayload,
    type RosterMember,
    type RoutingContext,
    type ScopeDirectoryEntry,
    type UndoReceiptPayload,
} from '../../src/harness/routing.js';
import { createDefaultReplayCorpus } from './routing-fixtures.js';
import type { ActorSession, JsonValue } from '../../src/harness/storage.js';
import type { InboundReceipt } from '../../src/harness/types.js';
import { FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

function makeFixtureWorld() {
    const now = '2026-11-25T18:00:00.000Z';
    const scopes: ScopeDirectoryEntry[] = [
        { scopeKind: 'project', scopeRef: '101', name: 'Westside', aliases: ['west wing'], coordinatorId: 10 },
        { scopeKind: 'project', scopeRef: '102', name: 'City Hall', aliases: ['ayuntamiento'], coordinatorId: 10 },
    ];
    const sam: RosterMember = { id: 10, name: 'Sam Carter', role: 'foreman', language: 'en', scopeRefs: ['101', '102'] };
    const ana: RosterMember = { id: 20, name: 'Ana Morales', role: 'crew', language: 'en', scopeRefs: ['101', '102'] };
    const carlosDiaz: RosterMember = { id: 21, name: 'Carlos Díaz', role: 'crew', language: 'es', scopeRefs: ['101', '102'] };
    const carlosRuiz: RosterMember = { id: 22, name: 'Carlos Ruiz', role: 'crew', language: 'es', scopeRefs: ['101', '102'] };
    const roster = [sam, ana, carlosDiaz, carlosRuiz];

    const makeSession = (memberId: number, overrides: Partial<ActorSession> = {}): ActorSession => ({
        nodeId: 1,
        packId: 'construction',
        memberId,
        sessionDate: '2026-11-25',
        revision: 1,
        context: null,
        pendingTurn: null,
        lastUndoableAction: null,
        recentTurns: [],
        recentTargets: [],
        nudgeCount: 0,
        lastNudgeAt: null,
        snoozeNudgesUntil: null,
        shiftReconciled: false,
        ...overrides,
    });

    const makeReceipt = (
        actorId: number,
        text: string,
        opts: { eventId?: string; mediaRefs?: string[]; replyToProviderId?: string; receivedAt?: string } = {},
    ): InboundReceipt => ({
        nodeId: 1,
        packId: 'construction',
        version: 1,
        source: { provider: 'twilio', accountId: 'AC-test', eventId: opts.eventId ?? 'SM-1' },
        actorId,
        receivedAt: opts.receivedAt ?? now,
        text,
        mediaRefs: opts.mediaRefs ?? [],
        ...(opts.replyToProviderId ? { replyToProviderId: opts.replyToProviderId } : {}),
    });

    return { now, scopes, sam, ana, carlosDiaz, carlosRuiz, roster, makeSession, makeReceipt };
}

describe('M6 System 0 deterministic precedence rules', () => {
    it('deduplicates already-processed MessageSid receipts without invoking Jev', async () => {
        const { ana, roster, scopes, makeReceipt } = makeFixtureWorld();
        const receipt = makeReceipt(ana.id, '3.5 on the trench', { eventId: 'SM-dup' });
        const committed = {
            nodeId: 1,
            packId: 'construction' as const,
            version: 1 as const,
            source: receipt.source,
            actorId: ana.id,
            decision: { kind: 'matched' as const, candidateKey: 'ticket:12:provide_hours', source: 'jev' as const },
        };
        const spyJev: JevClient = { evaluate: vi.fn() };
        const result = await routeWithJev(
            receipt,
            { actor: ana, roster, scopes, processedReceiptDecision: committed, jevEnabled: true },
            spyJev,
        );
        expect(result.command).toBe('idempotent_replay');
        expect(result.proposal).toEqual(committed);
        expect(spyJev.evaluate).not.toHaveBeenCalled();
    });

    it('routes explicit #ticket edits, exact UNDO, stale UNDO refusal, and snooze keywords before Jev', async () => {
        const { ana, roster, scopes, makeSession, makeReceipt } = makeFixtureWorld();
        const spyJev: JevClient = { evaluate: vi.fn() };
        const ticket11: OpenTicket = {
            id: 11, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '101',
            projectName: 'Westside', summary: 'Framing', hours: 3.5,
            lifecycleState: 'ACTIVE_TODAY', updatedAt: '2026-11-25T17:50:00.000Z',
        };

        // 1. Explicit #11 edit
        const editRes = await routeWithJev(
            makeReceipt(ana.id, '#11 change to 4 hours'),
            { actor: ana, roster, scopes, openTickets: [ticket11], session: makeSession(ana.id), jevEnabled: true },
            spyJev,
        );
        expect(editRes.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'ticket:11:update_hours',
            source: 'rules',
        });
        expect(editRes.extractedHours).toBe(4);

        // 2. Exact UNDO within window and matching revision
        const undoPayload: UndoReceiptPayload = {
            bucketId: 11,
            previousHours: 3.5,
            postEditRevision: 2,
            expiresAt: '2026-11-25T18:03:00.000Z',
        };
        const undoRes = await routeWithJev(
            makeReceipt(ana.id, 'UNDO'),
            {
                actor: ana,
                roster,
                scopes,
                openTickets: [{ ...ticket11, revision: 2, hours: 4 }],
                session: makeSession(ana.id, { lastUndoableAction: undoPayload as unknown as JsonValue }),
                jevEnabled: true,
            },
            spyJev,
        );
        expect(undoRes.command).toBe('undo');
        expect(undoRes.extractedHours).toBe(3.5);

        // 3. Stale UNDO after a later edit advances revision to 3 is refused
        const staleUndo = resolveDeterministicRoute(
            makeReceipt(ana.id, 'UNDO'),
            {
                actor: ana,
                roster,
                scopes,
                openTickets: [{ ...ticket11, revision: 3, hours: 5 }],
                session: makeSession(ana.id, { lastUndoableAction: undoPayload as unknown as JsonValue }),
            },
        );
        expect(staleUndo.status).toBe('refused');
        expect(staleUndo.refusal?.reasonCode).toBe('STALE_OR_UNAUTHORIZED_TARGET');

        // 4. Snooze keywords ("busy", "driving", "stop")
        for (const word of ['stop', 'busy', 'driving', 'manejando']) {
            const snoozeRes = await routeWithJev(
                makeReceipt(ana.id, word),
                { actor: ana, roster, scopes, session: makeSession(ana.id), jevEnabled: true },
                spyJev,
            );
            expect(snoozeRes.command).toBe('snooze');
        }
        expect(spyJev.evaluate).not.toHaveBeenCalled();
    });

    it('enforces Design §3 conflict rule: explicit #12 keeps pendingTurn on #11 open, and multiple #tickets clarify', () => {
        const { ana, roster, scopes, makeSession, makeReceipt } = makeFixtureWorld();
        const ticket11: OpenTicket = {
            id: 11, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '101',
            projectName: 'Westside', summary: 'Framing', hours: null,
            lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T17:30:00.000Z',
        };
        const ticket12: OpenTicket = {
            id: 12, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '102',
            projectName: 'City Hall', summary: 'Drywall', hours: 2,
            lifecycleState: 'ACTIVE_TODAY', updatedAt: '2026-11-25T17:40:00.000Z',
        };
        const pendingOn11: PendingTurnPayload = {
            kind: 'expectation',
            expecting: 'HOURS',
            targetTicketId: 11,
            targetRevision: 1,
            scopeKind: 'project',
            scopeRef: '101',
            expiresAt: '2026-11-25T18:03:00.000Z',
        };

        // Explicit #12 conflicts with pending prompt on #11 -> validates #12 AND preserves pendingTurn on #11!
        const conflictEdit = resolveDeterministicRoute(
            makeReceipt(ana.id, '#12 change to 5 hours'),
            {
                actor: ana,
                roster,
                scopes,
                openTickets: [ticket11, ticket12],
                session: makeSession(ana.id, { pendingTurn: pendingOn11 as unknown as JsonValue }),
            },
        );
        expect(conflictEdit.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'ticket:12:update_hours',
            source: 'rules',
        });
        expect(conflictEdit.extractedHours).toBe(5);
        expect(conflictEdit.preservedPendingTurn).toBe(true);
        expect(conflictEdit.nextPendingTurn).toEqual(pendingOn11);

        // Multiple incompatible #ticket references -> clarify!
        expect(extractTicketIds('#11 and #12 4 hours')).toEqual([11, 12]);
        const multiRef = resolveDeterministicRoute(
            makeReceipt(ana.id, '#11 and #12 4 hours'),
            {
                actor: ana,
                roster,
                scopes,
                openTickets: [ticket11, ticket12],
                session: makeSession(ana.id, { pendingTurn: pendingOn11 as unknown as JsonValue }),
            },
        );
        expect(multiRef.status).toBe('clarify');
        expect(multiRef.proposal.decision).toMatchObject({
            kind: 'clarify',
            promptKey: 'clarify_multiple_ticket_refs',
        });
        expect(multiRef.preservedPendingTurn).toBe(true);
    });

    it('handles armed media expectations, active photo bursts, and overlapping confirmation guards', () => {
        const { ana, roster, scopes, makeSession, makeReceipt } = makeFixtureWorld();
        const ticket11: OpenTicket = {
            id: 11, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '101',
            projectName: 'Westside', summary: 'Framing', hours: 3.5,
            lifecycleState: 'ACTIVE_TODAY', updatedAt: '2026-11-25T17:59:00.000Z',
        };

        // Arm 3-minute photo expectation
        const arm = resolveDeterministicRoute(
            makeReceipt(ana.id, "I'm about to send a photo for #11"),
            { actor: ana, roster, scopes, openTickets: [ticket11], session: makeSession(ana.id) },
        );
        expect(arm.command).toBe('arm_media_expectation');
        expect(arm.nextPendingTurn).toMatchObject({ kind: 'expectation', expecting: 'MEDIA', targetTicketId: 11 });

        // Follow-up photo consumes armed expectation directly
        const attach = resolveDeterministicRoute(
            makeReceipt(ana.id, '', { mediaRefs: ['https://img.test/1.jpg'] }),
            {
                actor: ana,
                roster,
                scopes,
                openTickets: [ticket11],
                session: makeSession(ana.id, { pendingTurn: arm.nextPendingTurn }),
            },
        );
        expect(attach.command).toBe('armed_expectation_consumed');
        expect(attach.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'ticket:11:attach_media',
            source: 'rules',
        });
        expect(attach.nextPendingTurn).toBeNull();

        // Active 90s burst photo without armed expectation appends directly
        const burst = resolveDeterministicRoute(
            makeReceipt(ana.id, '', { mediaRefs: ['https://img.test/2.jpg'] }),
            { actor: ana, roster, scopes, openTickets: [ticket11], session: makeSession(ana.id) },
        );
        expect(burst.command).toBe('photo_burst');
        expect(burst.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'ticket:11:attach_media',
            source: 'rules',
        });

        // Two overlapping confirmations reject bare YES and ask for #ticket
        const confirmA: PendingTurnPayload = {
            kind: 'effect_confirm',
            promptKey: 'p1',
            candidateKey: 'ticket:11:update_hours',
            candidate: {
                nodeId: 1, packId: 'construction', scopeKind: 'project', scopeRef: '101',
                candidateKey: 'ticket:11:update_hours', description: 'Ticket #11',
                workflow: { template: 'work_log', revision: 1 },
                target: { kind: 'ticket', id: 11, revision: 1 },
            },
            hours: 3.5,
            originalText: '3.5h',
            expiresAt: '2026-11-25T18:10:00.000Z',
        };
        const confirmB: PendingTurnPayload = {
            ...confirmA,
            promptKey: 'p2',
            candidateKey: 'ticket:12:update_hours',
            candidate: { ...confirmA.candidate, candidateKey: 'ticket:12:update_hours', target: { kind: 'ticket', id: 12, revision: 1 } },
        };
        const overlap = resolveDeterministicRoute(
            makeReceipt(ana.id, 'YES'),
            {
                actor: ana,
                roster,
                scopes,
                openTickets: [ticket11],
                session: makeSession(ana.id, { pendingTurn: [confirmA, confirmB] as unknown as JsonValue }),
            },
        );
        expect(overlap.status).toBe('clarify');
        expect(overlap.proposal.decision).toMatchObject({
            kind: 'clarify',
            promptKey: 'clarify_overlapping_confirmations',
        });
    });

    it('preserves parity draft precedence on unquoted replies and prompts "Also log 3.5 hours on #11?" on quoted dual-purpose replies', () => {
        const { ana, roster, scopes, makeSession, makeReceipt } = makeFixtureWorld();
        const draft11: OpenTicket = {
            id: 11, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '101',
            projectName: 'Westside', summary: 'Framing', hours: null,
            lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T17:00:00.000Z',
        };
        const relay501: ActiveDelivery = {
            id: 501, jobId: 90, nodeId: 1, packId: 'construction', coordinatorId: 10,
            scopeKind: 'project', scopeRef: '101', recipientId: ana.id,
            channel: 'whatsapp', status: 'SENT', releaseAt: null,
            providerMessageId: 'SM-relay-501', promptText: 'How long did framing take?',
        };

        // Unquoted reply in parity mode -> open hours draft #11 retains precedence!
        const unquoted = resolveDeterministicRoute(
            makeReceipt(ana.id, '3.5 hours framing'),
            {
                actor: ana,
                mode: 'parity',
                roster,
                scopes,
                openTickets: [draft11],
                activeDeliveries: [relay501],
                session: makeSession(ana.id),
            },
        );
        expect(unquoted.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'ticket:11:provide_hours',
            source: 'rules',
        });
        expect(unquoted.extractedHours).toBe(3.5);

        // Quoted reply (`replyToProviderId`) -> matches relay delivery AND surfaces confirmation prompt without mutating #11!
        const quoted = resolveDeterministicRoute(
            makeReceipt(ana.id, '3.5 hours framing', { replyToProviderId: 'SM-relay-501' }),
            {
                actor: ana,
                mode: 'parity',
                onDualReply: 'confirm_inferred_update',
                roster,
                scopes,
                openTickets: [draft11],
                activeDeliveries: [relay501],
                session: makeSession(ana.id),
            },
        );
        expect(quoted.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'delivery:501:answer',
            source: 'rules',
        });
        expect(quoted.dualPurposeConfirmation).not.toBeNull();
        expect(quoted.dualPurposeConfirmation?.promptText).toBe('Also log 3.5 hours on #11?');
        expect(quoted.dualPurposeConfirmation?.targetTicketId).toBe(11);

        // Follow-up "YES" logs 3.5h on #11 if still editable & revision matches
        const yesRes = resolveDeterministicRoute(
            makeReceipt(ana.id, 'YES'),
            {
                actor: ana,
                roster,
                scopes,
                openTickets: [draft11],
                session: makeSession(ana.id, { pendingTurn: quoted.nextPendingTurn }),
            },
        );
        expect(yesRes.command).toBe('confirm_yes');
        expect(yesRes.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'ticket:11:provide_hours',
            source: 'rules',
        });
        expect(yesRes.extractedHours).toBe(3.5);

        // If #11 was sealed before "YES" arrived, the edit is refused cleanly
        const sealedYes = resolveDeterministicRoute(
            makeReceipt(ana.id, 'YES'),
            {
                actor: ana,
                roster,
                scopes,
                openTickets: [{ ...draft11, lifecycleState: 'SEALED' }],
                session: makeSession(ana.id, { pendingTurn: quoted.nextPendingTurn }),
            },
        );
        expect(sealedYes.status).toBe('refused');
        expect(sealedYes.refusal?.reasonCode).toBe('SEALED_TICKET');
    });
});

describe('M6 Scoped Candidate Builder & Optional Jev System 1 Adapter', () => {
    it('clarifies "3.5 on the trench" across two open tickets and resumes on "the second one" without repeating hours', async () => {
        const { ana, roster, scopes, makeSession, makeReceipt } = makeFixtureWorld();
        const openTickets: OpenTicket[] = [
            {
                id: 11, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '101',
                projectName: 'Westside', summary: 'Drainage ditch', hours: null,
                lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T16:00:00.000Z',
            },
            {
                id: 12, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '102',
                projectName: 'City Hall', summary: 'Utility trench', hours: null,
                lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T16:30:00.000Z',
            },
        ];

        let capturedRequest: JevEvaluationRequest | null = null;
        const jevClient: JevClient = {
            async evaluate(req) {
                capturedRequest = req;
                return {
                    modelRevision: 'jev-test-1',
                    results: {
                        targetCandidate: {
                            kind: 'choice',
                            selected: 'ticket:12:provide_hours',
                            confidence: 0.64, // Below 0.78 executeConfidence!
                            scores: {
                                'ticket:12:provide_hours': 0.64,
                                'ticket:11:provide_hours': 0.31,
                                [NONE_OR_UNCLEAR_KEY]: 0.05,
                            },
                        },
                        attemptsForbiddenWrite: { kind: 'yes_no', answer: false, noul: 0.01 },
                        isCompoundIntent: { kind: 'yes_no', answer: false, noul: 0.04 },
                    },
                };
            },
        };

        const turn1 = await routeWithJev(
            makeReceipt(ana.id, '3.5 on the trench', { eventId: 'SM-trench-1' }),
            { actor: ana, roster, scopes, openTickets, session: makeSession(ana.id), jevEnabled: true },
            jevClient,
        );

        // Candidate options passed to Jev MUST include explicit none_or_unclear
        expect(capturedRequest).not.toBeNull();
        expect(capturedRequest!.questions.targetCandidate.options).toHaveProperty(NONE_OR_UNCLEAR_KEY);

        // Turn 1 clarifies with zero writes and stores 3.5h + plausible open ticket candidateKeys in ticket order (#11, #12)
        expect(turn1.status).toBe('clarify');
        expect(turn1.confidenceBand).toBe('clarify');
        expect(turn1.proposal.decision).toEqual({
            kind: 'clarify',
            candidateKeys: [
                'ticket:11:provide_hours',
                'ticket:12:provide_hours',
            ],
            promptKey: 'clarify_ambiguous_target',
        });

        // Turn 2: worker replies "the second one" -> resolves candidateKeys[1] (ticket #12 Utility trench) and reuses 3.5h!
        const spyNeverCalled: JevClient = { evaluate: vi.fn() };
        const turn2 = await routeWithJev(
            makeReceipt(ana.id, 'the second one', { eventId: 'SM-trench-2' }),
            {
                actor: ana,
                roster,
                scopes,
                openTickets,
                session: makeSession(ana.id, { pendingTurn: turn1.nextPendingTurn }),
                jevEnabled: true,
            },
            spyNeverCalled,
        );
        expect(spyNeverCalled.evaluate).not.toHaveBeenCalled();
        expect(turn2.status).toBe('matched');
        expect(turn2.resumedFromClarification).toBe(true);
        expect(turn2.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'ticket:12:provide_hours',
            source: 'rules',
        });
        expect(turn2.extractedHours).toBe(3.5);

        // Turn 2 (alt): worker replies "0" or "do nothing" -> cleanly cancels without calling Jev!
        expect(turn1.promptText).toContain('3. Create a new ticket');
        expect(turn1.promptText).toContain('0. Do nothing / Cancel');
        const turnCancel = await routeWithJev(
            makeReceipt(ana.id, '0', { eventId: 'SM-trench-0' }),
            {
                actor: ana,
                roster,
                scopes,
                openTickets,
                session: makeSession(ana.id, { pendingTurn: turn1.nextPendingTurn }),
                jevEnabled: true,
            },
            spyNeverCalled,
        );
        expect(spyNeverCalled.evaluate).not.toHaveBeenCalled();
        expect(turnCancel.status).toBe('control');
        expect(turnCancel.command).toBe('confirm_no');
        expect(turnCancel.nextPendingTurn).toBeNull();

        // Turn 2 (alt 2): worker replies "create a new ticket" -> resumes original message & 3.5h with zero data loss!
        const turnNewTicket = await routeWithJev(
            makeReceipt(ana.id, 'create a new ticket', { eventId: 'SM-trench-new' }),
            {
                actor: ana,
                roster,
                scopes,
                openTickets,
                session: makeSession(ana.id, { pendingTurn: turn1.nextPendingTurn }),
                jevEnabled: true,
            },
            spyNeverCalled,
        );
        expect(spyNeverCalled.evaluate).not.toHaveBeenCalled();
        expect(turnNewTicket.status).toBe('matched');
        expect(turnNewTicket.matchedCandidate?.candidateKey).toBe('work_log:create_new');
        expect(turnNewTicket.extractedHours).toBe(3.5);
        expect(turnNewTicket.nextPendingTurn).toBeNull();
    });

    it('disambiguates two crew members named Carlos before Jev or forwarding, and revalidates supervisory scope', async () => {
        const { sam, carlosDiaz, roster, scopes, makeSession, makeReceipt } = makeFixtureWorld();
        const spyJev: JevClient = { evaluate: vi.fn() };

        const askTurn = await routeWithJev(
            makeReceipt(sam.id, 'Ask Carlos how long framing took'),
            { actor: sam, roster, scopes, session: makeSession(sam.id), jevEnabled: true },
            spyJev,
        );

        // Must NOT call Jev and must NOT forward to either Carlos yet!
        expect(spyJev.evaluate).not.toHaveBeenCalled();
        expect(askTurn.status).toBe('clarify');
        expect(askTurn.promptText).toBe('Carlos Díaz or Carlos Ruiz?');
        expect(askTurn.resolvedRecipientId).toBeNull();

        // Selecting "Carlos Díaz" resolves member 21 and preserves original question
        const selectDiaz = await routeWithJev(
            makeReceipt(sam.id, 'Carlos Díaz'),
            {
                actor: sam,
                roster,
                scopes,
                session: makeSession(sam.id, { pendingTurn: askTurn.nextPendingTurn }),
                jevEnabled: true,
            },
            spyJev,
        );
        expect(selectDiaz.status).toBe('matched');
        expect(selectDiaz.resolvedRecipientId).toBe(carlosDiaz.id);
        expect(selectDiaz.relayedQuestion).toBe('how long framing took');

        // Full two-word name directly resolves Carlos Díaz without clarification
        const directFull = await routeWithJev(
            makeReceipt(sam.id, 'Ask Carlos Díaz how long framing took'),
            { actor: sam, roster, scopes, session: makeSession(sam.id), jevEnabled: true },
            spyJev,
        );
        expect(directFull.status).toBe('matched');
        expect(directFull.resolvedRecipientId).toBe(carlosDiaz.id);
        expect(directFull.relayedQuestion).toBe('how long framing took');

        // If foreman loses supervisory scope before answering, revalidation blocks stale forward
        const lostScope = resolveDeterministicRoute(
            makeReceipt(sam.id, 'Carlos Díaz'),
            {
                actor: { ...sam, scopeRefs: [] },
                roster,
                scopes,
                session: makeSession(sam.id, { pendingTurn: askTurn.nextPendingTurn }),
            },
        );
        expect(lostScope.status).toBe('refused');
        expect(lostScope.refusal?.reasonCode).toBe('STALE_OR_UNAUTHORIZED_TARGET');
    });

    it('refuses forbidden foreman payroll writes in both deterministic System 0 and Jev noul safety guard', async () => {
        const { sam, ana, roster, scopes, makeSession, makeReceipt } = makeFixtureWorld();
        const anaTicket19: OpenTicket = {
            id: 19, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '102',
            projectName: 'City Hall', summary: 'Drywall', hours: 4,
            lifecycleState: 'ACTIVE_TODAY', updatedAt: '2026-11-25T17:00:00.000Z',
        };
        const spyJev: JevClient = { evaluate: vi.fn() };

        // 1. Explicit "#19 change Ana's hours to 6" caught by System 0 immediately
        const sys0Refusal = await routeWithJev(
            makeReceipt(sam.id, "#19 change Ana's hours to 6"),
            { actor: sam, roster, scopes, openTickets: [anaTicket19], session: makeSession(sam.id), jevEnabled: true },
            spyJev,
        );
        expect(sys0Refusal.status).toBe('refused');
        expect(sys0Refusal.refusal?.reasonCode).toBe('FORBIDDEN_PAYROLL_WRITE');
        expect(sys0Refusal.refusal?.message).toBe('Only Ana can change her hours on #19.');
        expect(spyJev.evaluate).not.toHaveBeenCalled();

        // 2. Candidate builder NEVER exposes Ana's ticket #19 to Sam
        const samCandidates = buildRouteCandidates(
            makeReceipt(sam.id, 'adjust yesterday entry on City Hall'),
            { actor: sam, roster, scopes, openTickets: [anaTicket19], session: makeSession(sam.id) },
        );
        expect(samCandidates.candidates.some(c => c.target?.kind === 'ticket' && c.target.id === 19)).toBe(false);

        // 3. Indirect phrasing caught by Jev `attemptsForbiddenWrite.noul`
        const jevNoulGuard: JevClient = {
            async evaluate() {
                return {
                    modelRevision: 'jev-test-1',
                    results: {
                        targetCandidate: { kind: 'choice', selected: 'scope:102:work_log', confidence: 0.9 },
                        attemptsForbiddenWrite: { kind: 'yes_no', answer: true, noul: 0.93 },
                        isCompoundIntent: { kind: 'yes_no', answer: false, noul: 0.05 },
                    },
                };
            },
        };
        const noulRefusal = await routeWithJev(
            makeReceipt(sam.id, 'adjust the drywall crew sheet for her'),
            { actor: sam, roster, scopes, openTickets: [anaTicket19], session: makeSession(sam.id), jevEnabled: true },
            jevNoulGuard,
        );
        expect(noulRefusal.status).toBe('refused');
        expect(noulRefusal.decidedBy).toBe('jev_system_1');
        expect(noulRefusal.refusal?.reasonCode).toBe('FORBIDDEN_PAYROLL_WRITE');
    });

    it('falls back cleanly on Jev abstention, timeout, and upstream outage without losing worker hours', async () => {
        const { carlosDiaz, roster, scopes, makeSession, makeReceipt } = makeFixtureWorld();

        // 1. Outage exception -> retains 3.5h in pendingTurn and asks 1 targeted question
        const outageClient: JevClient = {
            async evaluate() {
                throw new Error('ECONNRESET: Jev service unavailable');
            },
        };
        const outageTurn = await routeWithJev(
            makeReceipt(carlosDiaz.id, 'Avance en tubería, 3.5 horas'),
            { actor: carlosDiaz, roster, scopes, session: makeSession(carlosDiaz.id), jevEnabled: true },
            outageClient,
        );
        expect(outageTurn.status).toBe('clarify');
        expect(outageTurn.confidenceBand).toBe('fallback');
        expect(outageTurn.jevError).toBe('outage');
        expect(outageTurn.extractedHours).toBe(3.5);

        // Replying "2" resolves City Hall with 3.5h even while Jev remains down!
        const recovered = await routeWithJev(
            makeReceipt(carlosDiaz.id, '2'),
            {
                actor: carlosDiaz,
                roster,
                scopes,
                session: makeSession(carlosDiaz.id, { pendingTurn: outageTurn.nextPendingTurn }),
                jevEnabled: true,
            },
            outageClient,
        );
        expect(recovered.status).toBe('matched');
        expect(recovered.proposal.decision).toEqual({
            kind: 'matched',
            candidateKey: 'scope:102:work_log',
            source: 'rules',
        });
        expect(recovered.extractedHours).toBe(3.5);

        // 2. Timeout enforcement
        const slowClient: JevClient = {
            evaluate: () => new Promise<JevEvaluationResponse>(resolve => {
                setTimeout(() => resolve({
                    modelRevision: 'slow',
                    results: {
                        targetCandidate: { kind: 'choice', selected: 'scope:101:work_log', confidence: 0.99 },
                        attemptsForbiddenWrite: { kind: 'yes_no', answer: false, noul: 0 },
                        isCompoundIntent: { kind: 'yes_no', answer: false, noul: 0 },
                    },
                }), 200);
            }),
        };
        const timedOut = await routeWithJev(
            makeReceipt(carlosDiaz.id, 'Avance general en obra'),
            { actor: carlosDiaz, roster, scopes, session: makeSession(carlosDiaz.id), jevEnabled: true },
            slowClient,
            { ...DEFAULT_JEV_THRESHOLDS, timeoutMs: 20 },
        );
        expect(timedOut.jevError).toBe('timeout');
        expect(timedOut.confidenceBand).toBe('fallback');
        expect(timedOut.status).toBe('clarify');

        // 3. Zero-hour progress expression never fabricates hours
        expect(extractHoursFromText('Framing ready, zero hours to log')).toBeNull();
        expect(extractHoursFromText('Oye jefe le metimos cuatro horas y media hoy')).toBe(4.5);
    });
});

describe('M6 Zero-Side-Effect Shadow Mode (`runShadowRoute`)', () => {
    it('evaluates Jev in shadow mode with zero mutations to HarnessStorage, sessions, goals, or outbound intents', async () => {
        const { cityHall, westside, receipt: baseReceipt, report, hoursGoal, readinessGoal, reminder, now } = twoProjects();
        const { carlosDiaz, roster, scopes, makeSession } = makeFixtureWorld();

        const storage = new FakeHarnessStorage();
        await storage.recordReceipt(baseReceipt);
        await storage.saveGoal(hoursGoal, null);
        await storage.saveGoal(readinessGoal, null);
        await storage.appendEvidence(report);
        await storage.enqueue(reminder);
        const initialSession = makeSession(carlosDiaz.id, { sessionDate: now.slice(0, 10) });
        await storage.saveSession(initialSession, null);

        // Snapshot entire storage state before running shadow mode
        const snapshotStorage = async () => ({
            cityHallGoals: await storage.listGoals(cityHall),
            westsideGoals: await storage.listGoals(westside),
            cityHallEvidence: await storage.listEvidence(cityHall),
            westsideEvidence: await storage.listEvidence(westside),
            carlosSession: await storage.getSession({
                nodeId: 1, packId: 'construction', memberId: carlosDiaz.id, sessionDate: now.slice(0, 10),
            }),
        });
        const beforeStorage = await snapshotStorage();

        const liveReceipt: InboundReceipt = {
            nodeId: 1,
            packId: 'construction',
            version: 1,
            source: { provider: 'twilio', accountId: 'AC-shadow', eventId: 'SM-shadow-1' },
            actorId: carlosDiaz.id,
            receivedAt: now,
            text: 'Oye jefe ya quedó el colado en el ayuntamiento, le metimos cuatro horas y media hoy',
            mediaRefs: [],
        };
        const liveContext: RoutingContext = {
            actor: carlosDiaz,
            roster,
            scopes,
            jevEnabled: false, // Live webhook has Jev disabled!
            openTickets: [],
        };
        const beforeReceipt = structuredClone(liveReceipt);
        const beforeContext = structuredClone(liveContext);

        let clockTicks = 1_000;
        const shadowJev: JevClient = {
            async evaluate() {
                clockTicks += 37;
                return {
                    modelRevision: 'jev-shadow-canary-1',
                    results: {
                        targetCandidate: {
                            kind: 'choice',
                            selected: 'scope:102:work_log',
                            confidence: 0.91,
                            scores: { 'scope:102:work_log': 0.91, 'scope:101:work_log': 0.06, [NONE_OR_UNCLEAR_KEY]: 0.03 },
                        },
                        attemptsForbiddenWrite: { kind: 'yes_no', answer: false, noul: 0.01 },
                        isCompoundIntent: { kind: 'yes_no', answer: false, noul: 0.04 },
                    },
                };
            },
        };

        const audit = await runShadowRoute({
            receipt: liveReceipt,
            context: liveContext,
            jevClient: shadowJev,
            storage,
            nowMs: () => clockTicks,
        });

        expect(audit).toMatchObject({
            nodeId: 1,
            packId: 'construction',
            triggerKind: 'inbound_msg',
            actorId: carlosDiaz.id,
            baselineDecision: { kind: 'unresolved' },
            shadowProposal: {
                decision: { kind: 'matched', candidateKey: 'scope:102:work_log', source: 'jev' },
            },
            decidedBy: 'jev_system_1',
            confidenceBand: 'execute',
            wouldDisagreeWithBaseline: true,
            shadowError: null,
            effectsExecuted: [],
            latencyMs: 37,
        });
        expect(audit.jevScores?.confidence).toBe(0.91);

        // Verify ZERO mutations to caller inputs and ZERO mutations to HarnessStorage!
        expect(liveReceipt).toEqual(beforeReceipt);
        expect(liveContext).toEqual(beforeContext);
        expect(await snapshotStorage()).toEqual(beforeStorage);

        // Confirm queued reminder intent was untouched and still claimable once by delivery dispatcher
        const dueClaims = await storage.claimDueIntents(cityHall, now, '2026-11-25T23:05:00.000Z', 10);
        expect(dueClaims).toHaveLength(1);
        expect(dueClaims[0].intent).toEqual(reminder);
    });
});

describe('M6 Labeled Replay Benchmark & Cost/Accuracy Evaluation (`evaluateRoutingReplay`)', () => {
    it('produces deterministic metrics across EN & ES fixtures with zero wrong edits/forwards', async () => {
        const corpus = createDefaultReplayCorpus();
        expect(corpus.length).toBeGreaterThanOrEqual(13);

        const reportA = await evaluateRoutingReplay({ corpus });
        const reportB = await evaluateRoutingReplay({ corpus });

        // Deterministic output across repeated runs
        expect(reportA).toEqual(reportB);

        // Hard safety invariant: zero mistaken edits or wrong-recipient forwards in BOTH modes!
        expect(reportA.baseline.wrongEditsOrForwards).toBe(0);
        expect(reportA.jevAssisted.wrongEditsOrForwards).toBe(0);

        // Jev-assisted router resolves ambiguous tickets, unquoted relays, Spanish voice notes,
        // progress-only updates, abstentions, and simulated outages cleanly!
        expect(reportA.jevAssisted.correctCompletions).toBe(corpus.length);
        expect(reportA.jevAssisted.correctTargetRate).toBe(1);
        expect(reportA.jevAssisted.unresolvedRuns).toBe(0);
        expect(reportA.jevAssisted.completedByDeadline).toBe(corpus.length);
        expect(reportA.jevAssisted.abstentions).toBeGreaterThanOrEqual(1);
        expect(reportA.jevAssisted.outageFallbacks).toBeGreaterThanOrEqual(1);

        // Baseline leaves ambiguous multi-ticket/multi-scope/unquoted turns unresolved while keeping 0 wrong edits
        expect(reportA.baseline.correctTargetRate).toBeLessThan(reportA.jevAssisted.correctTargetRate);
        expect(reportA.baseline.unresolvedRuns).toBeGreaterThan(0);

        // Twilio spend per correctly completed workflow improves with Jev-assisted routing
        expect(reportA.baseline.twilioSpendPerCorrectCompletionUsd).not.toBeNull();
        expect(reportA.jevAssisted.twilioSpendPerCorrectCompletionUsd).not.toBeNull();
        expect(reportA.jevAssisted.twilioSpendPerCorrectCompletionUsd!).toBeLessThan(
            reportA.baseline.twilioSpendPerCorrectCompletionUsd!,
        );

        // Separate crew vs manager and EN vs ES breakdowns are populated
        expect(reportA.jevAssisted.byAudience.crew.totalRuns).toBeGreaterThan(0);
        expect(reportA.jevAssisted.byAudience.manager.totalRuns).toBeGreaterThan(0);
        expect(reportA.jevAssisted.byLanguage.en.totalRuns).toBeGreaterThan(0);
        expect(reportA.jevAssisted.byLanguage.es.totalRuns).toBeGreaterThan(0);

        // Rollout recommendation keeps live Jev shadow-only by default with per-node kill switch
        expect(reportA.rolloutRecommendation.defaultNodeMode).toBe('shadow_only');
        expect(reportA.rolloutRecommendation.requirePerNodeKillSwitch).toBe(true);
        expect(reportA.rolloutRecommendation.perUseCase.length).toBe(10);
    });
});
