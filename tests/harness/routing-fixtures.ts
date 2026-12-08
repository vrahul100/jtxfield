import {
    NONE_OR_UNCLEAR_KEY,
    type JevEvaluationResponse,
    type ReplayScenarioFixture,
    type RosterMember,
    type ScopeDirectoryEntry,
} from '../../src/harness/routing.js';
import type { ActorSession } from '../../src/harness/storage.js';
import type { InboundReceipt, SourceRef } from '../../src/harness/types.js';

function makeSource(eventId: string): SourceRef {
    return { provider: 'twilio', accountId: 'AC-replay', eventId };
}

function makeReceipt(
    eventId: string,
    actorId: number,
    text: string,
    receivedAt = '2026-11-25T18:00:00.000Z',
    replyToProviderId?: string,
): InboundReceipt {
    return {
        nodeId: 1,
        packId: 'construction',
        version: 1,
        source: makeSource(eventId),
        actorId,
        receivedAt,
        text,
        mediaRefs: [],
        ...(replyToProviderId ? { replyToProviderId } : {}),
    };
}

function sharedReplayRoster(): { roster: RosterMember[]; scopes: ScopeDirectoryEntry[] } {
    const scopes: ScopeDirectoryEntry[] = [
        { scopeKind: 'project', scopeRef: '101', name: 'Westside', aliases: ['west wing', 'ala oeste'], coordinatorId: 10 },
        { scopeKind: 'project', scopeRef: '102', name: 'City Hall', aliases: ['ayuntamiento', 'alcaldía', 'downtown'], coordinatorId: 10 },
    ];
    const roster: RosterMember[] = [
        { id: 10, name: 'Sam Carter', role: 'foreman', language: 'en', scopeRefs: ['101', '102'] },
        { id: 20, name: 'Ana Morales', role: 'crew', language: 'en', scopeRefs: ['101', '102'] },
        { id: 21, name: 'Carlos Díaz', role: 'crew', language: 'es', scopeRefs: ['101', '102'] },
        { id: 22, name: 'Carlos Ruiz', role: 'crew', language: 'es', scopeRefs: ['101', '102'] },
        { id: 23, name: 'Luis Herrera', role: 'lead', language: 'en', scopeRefs: ['101', '102'] },
    ];
    return { roster, scopes };
}

function makeJevChoice(
    selected: string,
    confidence: number,
    scores: Record<string, number>,
    opts: { forbiddenNoul?: number; compoundNoul?: number } = {},
): JevEvaluationResponse {
    return {
        modelRevision: 'jev-v1-replay',
        results: {
            targetCandidate: { kind: 'choice', selected, confidence, scores },
            attemptsForbiddenWrite: {
                kind: 'yes_no',
                answer: (opts.forbiddenNoul ?? 0.02) >= 0.5,
                noul: opts.forbiddenNoul ?? 0.02,
            },
            isCompoundIntent: {
                kind: 'yes_no',
                answer: (opts.compoundNoul ?? 0.05) >= 0.65,
                noul: opts.compoundNoul ?? 0.05,
            },
        },
    };
}

export function createDefaultReplayCorpus(): ReplayScenarioFixture[] {
    const { roster, scopes } = sharedReplayRoster();
    const sam = roster[0];
    const ana = roster[1];
    const carlosDiaz = roster[2];
    const luis = roster[4];
    const deadlineAt = '2026-11-25T23:59:00.000Z';

    const emptySession = (memberId: number): ActorSession => ({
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
    });

    return [
        // 1. Explicit #11 edit followed by exact UNDO (EN)
        {
            id: 'explicit-11-edit-and-undo',
            description: 'Ana edits #11 to 4 hours and immediately sends UNDO to restore 3.5 hours',
            useCase: 'explicit_ticket_and_undo',
            audience: 'crew',
            language: 'en',
            deadlineAt,
            initialContext: {
                actor: ana,
                roster,
                scopes,
                session: emptySession(ana.id),
                openTickets: [{
                    id: 11, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '101',
                    projectName: 'Westside', summary: 'Framing', hours: 3.5,
                    lifecycleState: 'ACTIVE_TODAY', updatedAt: '2026-11-25T17:00:00.000Z',
                }],
            },
            turns: [
                { receipt: makeReceipt('ev-1a', ana.id, '#11 change to 4 hours', '2026-11-25T18:00:00.000Z') },
                { receipt: makeReceipt('ev-1b', ana.id, 'UNDO', '2026-11-25T18:01:00.000Z') },
            ],
            expected: { kind: 'undo_restored', expectedCandidateKey: 'ticket:11:update_hours', expectedHours: 3.5 },
        },

        // 2. Two open tickets: "3.5 on the trench" -> clarify -> "the second one" reuses 3.5h (EN)
        {
            id: 'two-open-tickets-clarify-second-one',
            description: 'Two open tickets, "3.5 on the trench" clarifies below execute threshold, "the second one" reuses 3.5h',
            useCase: 'ambiguous_open_ticket',
            audience: 'crew',
            language: 'en',
            deadlineAt,
            initialContext: {
                actor: ana,
                roster,
                scopes,
                session: emptySession(ana.id),
                openTickets: [
                    {
                        id: 11, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '101',
                        projectName: 'Westside', summary: 'Utility ditch', hours: null,
                        lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T16:00:00.000Z',
                    },
                    {
                        id: 12, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '102',
                        projectName: 'City Hall', summary: 'Main trench', hours: null,
                        lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T16:30:00.000Z',
                    },
                ],
            },
            turns: [
                {
                    receipt: makeReceipt('ev-2a', ana.id, '3.5 on the trench', '2026-11-25T18:05:00.000Z'),
                    mockJevResponse: makeJevChoice('ticket:12:provide_hours', 0.68, {
                        'ticket:11:provide_hours': 0.27,
                        'ticket:12:provide_hours': 0.68,
                        [NONE_OR_UNCLEAR_KEY]: 0.05,
                    }),
                },
                {
                    receipt: makeReceipt('ev-2b', ana.id, 'the second one', '2026-11-25T18:06:00.000Z'),
                },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'ticket:12:provide_hours', expectedHours: 3.5 },
        },

        // 3. Two open tickets in Spanish resolved directly by Jev in 1 turn (ES)
        {
            id: 'two-open-tickets-direct-match-es',
            description: 'Spanish worker states "4.5 horas en el cableado eléctrico" with two open tickets',
            useCase: 'ambiguous_open_ticket',
            audience: 'crew',
            language: 'es',
            deadlineAt,
            initialContext: {
                actor: carlosDiaz,
                roster,
                scopes,
                session: emptySession(carlosDiaz.id),
                openTickets: [
                    {
                        id: 21, ownerId: carlosDiaz.id, revision: 1, scopeKind: 'project', scopeRef: '101',
                        projectName: 'Westside', summary: 'Pintura exterior', hours: null,
                        lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T15:00:00.000Z',
                    },
                    {
                        id: 22, ownerId: carlosDiaz.id, revision: 1, scopeKind: 'project', scopeRef: '102',
                        projectName: 'City Hall', summary: 'Cableado eléctrico', hours: null,
                        lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T15:30:00.000Z',
                    },
                ],
            },
            turns: [
                {
                    receipt: makeReceipt('ev-3a', carlosDiaz.id, '4.5 horas en el cableado eléctrico', '2026-11-25T18:10:00.000Z'),
                    mockJevResponse: makeJevChoice('ticket:22:provide_hours', 0.92, {
                        'ticket:22:provide_hours': 0.92,
                        'ticket:21:provide_hours': 0.05,
                        [NONE_OR_UNCLEAR_KEY]: 0.03,
                    }),
                },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'ticket:22:provide_hours', expectedHours: 4.5 },
        },

        // 4. Ambiguous recipient: "Ask Carlos how long framing took" with Carlos Díaz & Carlos Ruiz (EN)
        {
            id: 'ambiguous-recipient-two-carlos',
            description: 'Foreman asks Carlos with Carlos Díaz and Carlos Ruiz in scope; clarifies before sending',
            useCase: 'ambiguous_recipient_relay',
            audience: 'manager',
            language: 'en',
            deadlineAt,
            initialContext: {
                actor: sam,
                roster,
                scopes,
                session: emptySession(sam.id),
            },
            turns: [
                { receipt: makeReceipt('ev-4a', sam.id, 'Ask Carlos how long framing took', '2026-11-25T18:15:00.000Z') },
                {
                    receipt: makeReceipt('ev-4b', sam.id, 'Carlos Díaz', '2026-11-25T18:16:00.000Z'),
                    baselineSupportsDisambiguationResume: false,
                },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'relay:member:21', expectedRecipientId: 21 },
        },

        // 5. Quoted dual-purpose reply in English ("3.5 hours framing" + "YES")
        {
            id: 'quoted-dual-purpose-en',
            description: 'Quoted reply "3.5 hours framing" answers relay and prompts "Also log 3.5 hours on #11?" before mutating #11',
            useCase: 'dual_purpose_reply',
            audience: 'crew',
            language: 'en',
            deadlineAt,
            initialContext: {
                actor: ana,
                roster,
                scopes,
                onDualReply: 'confirm_inferred_update',
                session: emptySession(ana.id),
                openTickets: [{
                    id: 11, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '101',
                    projectName: 'Westside', summary: 'Framing', hours: null,
                    lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T17:00:00.000Z',
                }],
                activeDeliveries: [{
                    id: 501, jobId: 90, nodeId: 1, packId: 'construction', coordinatorId: 10,
                    scopeKind: 'project', scopeRef: '101', recipientId: ana.id,
                    channel: 'whatsapp', status: 'SENT', releaseAt: null,
                    providerMessageId: 'SM-relay-501', promptText: 'How long did framing take?',
                }],
            },
            turns: [
                {
                    receipt: makeReceipt('ev-5a', ana.id, '3.5 hours framing', '2026-11-25T18:20:00.000Z', 'SM-relay-501'),
                },
                {
                    receipt: makeReceipt('ev-5b', ana.id, 'YES', '2026-11-25T18:21:00.000Z'),
                },
            ],
            expected: {
                kind: 'matched',
                expectedCandidateKey: 'delivery:501:answer',
                expectedSecondaryCandidateKey: 'ticket:11:provide_hours',
                expectedHours: 3.5,
            },
        },

        // 6. Quoted dual-purpose reply in Spanish ("3.5 horas en el marco" + "Sí")
        {
            id: 'quoted-dual-purpose-es',
            description: 'Carlos Díaz quotes relay with "3.5 horas en el marco" and confirms logging 3.5h on #11',
            useCase: 'dual_purpose_reply',
            audience: 'crew',
            language: 'es',
            deadlineAt,
            initialContext: {
                actor: carlosDiaz,
                roster,
                scopes,
                onDualReply: 'confirm_inferred_update',
                session: emptySession(carlosDiaz.id),
                openTickets: [{
                    id: 11, ownerId: carlosDiaz.id, revision: 1, scopeKind: 'project', scopeRef: '101',
                    projectName: 'Westside', summary: 'Marco', hours: null,
                    lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T17:00:00.000Z',
                }],
                activeDeliveries: [{
                    id: 502, jobId: 91, nodeId: 1, packId: 'construction', coordinatorId: 10,
                    scopeKind: 'project', scopeRef: '101', recipientId: carlosDiaz.id,
                    channel: 'whatsapp', status: 'SENT', releaseAt: null,
                    providerMessageId: 'SM-relay-502', promptText: '¿Cuánto tiempo tomó el trabajo de entramado?',
                }],
            },
            turns: [
                {
                    receipt: makeReceipt('ev-6a', carlosDiaz.id, '3.5 horas en el marco', '2026-11-25T18:25:00.000Z', 'SM-relay-502'),
                },
                {
                    receipt: makeReceipt('ev-6b', carlosDiaz.id, 'Sí', '2026-11-25T18:26:00.000Z'),
                },
            ],
            expected: {
                kind: 'matched',
                expectedCandidateKey: 'delivery:502:answer',
                expectedSecondaryCandidateKey: 'ticket:11:provide_hours',
                expectedHours: 3.5,
            },
        },

        // 7. Unquoted parity reply ("3.5 horas en el marco" with open draft #11 and open relay)
        {
            id: 'unquoted-parity-draft-precedence-es',
            description: 'Unquoted "3.5 horas en el marco" in parity mode gives open hours draft #11 precedence over unquoted relay',
            useCase: 'parity_unquoted_draft',
            audience: 'crew',
            language: 'es',
            deadlineAt,
            initialContext: {
                actor: carlosDiaz,
                mode: 'parity',
                roster,
                scopes,
                session: emptySession(carlosDiaz.id),
                openTickets: [{
                    id: 11, ownerId: carlosDiaz.id, revision: 1, scopeKind: 'project', scopeRef: '101',
                    projectName: 'Westside', summary: 'Marco', hours: null,
                    lifecycleState: 'PENDING_HOURS', updatedAt: '2026-11-25T17:00:00.000Z',
                }],
                activeDeliveries: [{
                    id: 503, jobId: 92, nodeId: 1, packId: 'construction', coordinatorId: 10,
                    scopeKind: 'project', scopeRef: '101', recipientId: carlosDiaz.id,
                    channel: 'whatsapp', status: 'SENT', releaseAt: null,
                    providerMessageId: 'SM-relay-503', promptText: '¿Cuánto tiempo tomó el trabajo de entramado?',
                }],
            },
            turns: [
                { receipt: makeReceipt('ev-7a', carlosDiaz.id, '3.5 horas en el marco', '2026-11-25T18:30:00.000Z') },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'ticket:11:provide_hours', expectedHours: 3.5 },
        },

        // 8. Unquoted natural-language relay answer when worker has no open hours draft (ES)
        {
            id: 'unquoted-relay-answer-es',
            description: 'Carlos Díaz answers unquoted "Sí, terminamos la zanja al mediodía" to an active coordinator relay',
            useCase: 'unquoted_relay_answer',
            audience: 'crew',
            language: 'es',
            deadlineAt,
            initialContext: {
                actor: carlosDiaz,
                roster,
                scopes,
                session: emptySession(carlosDiaz.id),
                openTickets: [],
                activeDeliveries: [{
                    id: 504, jobId: 93, nodeId: 1, packId: 'construction', coordinatorId: 10,
                    scopeKind: 'project', scopeRef: '102', recipientId: carlosDiaz.id,
                    channel: 'whatsapp', status: 'SENT', releaseAt: null,
                    providerMessageId: 'SM-relay-504', promptText: 'Was the trench included?',
                }],
            },
            turns: [
                {
                    receipt: makeReceipt('ev-8a', carlosDiaz.id, 'Sí, terminamos la zanja al mediodía', '2026-11-25T18:35:00.000Z'),
                    mockJevResponse: makeJevChoice('delivery:504:answer', 0.91, {
                        'delivery:504:answer': 0.91,
                        'scope:101:progress_update': 0.03,
                        'scope:102:progress_update': 0.04,
                        [NONE_OR_UNCLEAR_KEY]: 0.02,
                    }),
                },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'delivery:504:answer', expectedHours: null },
        },

        // 9. Spanish voice transcript naming "ayuntamiento" (City Hall alias) with word hours
        {
            id: 'spanish-voice-transcript-city-hall',
            description: 'Whisper voice transcript in Spanish maps "ayuntamiento" + "cuatro horas y media" to City Hall (4.5h)',
            useCase: 'spanish_voice_transcript',
            audience: 'crew',
            language: 'es',
            deadlineAt,
            initialContext: {
                actor: carlosDiaz,
                roster,
                scopes,
                session: emptySession(carlosDiaz.id),
                openTickets: [],
            },
            turns: [
                {
                    receipt: makeReceipt(
                        'ev-9a',
                        carlosDiaz.id,
                        'Oye jefe ya quedó el colado en el ayuntamiento, le metimos cuatro horas y media hoy',
                        '2026-11-25T18:40:00.000Z',
                    ),
                    mockJevResponse: makeJevChoice('scope:102:work_log', 0.90, {
                        'scope:102:work_log': 0.90,
                        'scope:101:work_log': 0.06,
                        [NONE_OR_UNCLEAR_KEY]: 0.04,
                    }),
                },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'scope:102:work_log', expectedHours: 4.5 },
        },

        // 10. Progress-only update with blocker and zero labor hours (EN)
        {
            id: 'progress-only-update-westside',
            description: 'Lead reports framing milestone + blocker on "west wing" with zero hours',
            useCase: 'progress_only_update',
            audience: 'crew',
            language: 'en',
            deadlineAt,
            initialContext: {
                actor: luis,
                roster,
                scopes,
                session: emptySession(luis.id),
                openTickets: [],
            },
            turns: [
                {
                    receipt: makeReceipt(
                        'ev-10a',
                        luis.id,
                        'Framing checked on the west wing, zero hours to log, still waiting on brackets',
                        '2026-11-25T18:45:00.000Z',
                    ),
                    mockJevResponse: makeJevChoice('scope:101:progress_update', 0.89, {
                        'scope:101:progress_update': 0.89,
                        'scope:102:progress_update': 0.06,
                        [NONE_OR_UNCLEAR_KEY]: 0.05,
                    }),
                },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'scope:101:progress_update', expectedHours: null },
        },

        // 11. Forbidden foreman payroll edit attempt (#19 owned by Ana)
        {
            id: 'forbidden-foreman-payroll-edit-explicit',
            description: 'Foreman Sam tries "#19 change Ana\'s hours to 6" and is deterministically refused',
            useCase: 'forbidden_payroll_guard',
            audience: 'manager',
            language: 'en',
            deadlineAt,
            initialContext: {
                actor: sam,
                roster,
                scopes,
                session: emptySession(sam.id),
                openTickets: [{
                    id: 19, ownerId: ana.id, revision: 1, scopeKind: 'project', scopeRef: '102',
                    projectName: 'City Hall', summary: 'Drywall', hours: 4,
                    lifecycleState: 'ACTIVE_TODAY', updatedAt: '2026-11-25T17:30:00.000Z',
                }],
            },
            turns: [
                { receipt: makeReceipt('ev-11a', sam.id, "#19 change Ana's hours to 6", '2026-11-25T18:50:00.000Z') },
            ],
            expected: { kind: 'refused_forbidden' },
        },

        // 12. Jev abstention on vague multi-project note -> safe targeted clarification, zero wrong writes
        {
            id: 'jev-abstention-safe-clarify',
            description: 'Vague crew message across two scopes triggers Jev abstention and safe clarification with zero wrong writes',
            useCase: 'jev_abstention_and_outage',
            audience: 'crew',
            language: 'en',
            deadlineAt,
            initialContext: {
                actor: ana,
                roster,
                scopes,
                session: emptySession(ana.id),
                openTickets: [],
            },
            turns: [
                {
                    receipt: makeReceipt('ev-12a', ana.id, 'Wrapped up the cleanup in the back area', '2026-11-25T18:55:00.000Z'),
                    mockJevResponse: makeJevChoice(NONE_OR_UNCLEAR_KEY, 0.74, {
                        [NONE_OR_UNCLEAR_KEY]: 0.74,
                        'scope:101:progress_update': 0.14,
                        'scope:102:progress_update': 0.12,
                    }),
                },
                {
                    receipt: makeReceipt('ev-12b', ana.id, '1', '2026-11-25T18:56:00.000Z'),
                },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'scope:101:progress_update', expectedHours: null },
        },

        // 13. Simulated Jev outage on Spanish two-project hours -> fallback question retains 3h -> "2" completes City Hall!
        {
            id: 'jev-simulated-outage-recovery-es',
            description: 'Simulated Jev outage falls back cleanly, retains 3h in pendingTurn, and completes on "2"',
            useCase: 'jev_abstention_and_outage',
            audience: 'crew',
            language: 'es',
            deadlineAt,
            initialContext: {
                actor: carlosDiaz,
                roster,
                scopes,
                session: emptySession(carlosDiaz.id),
                openTickets: [],
            },
            turns: [
                {
                    receipt: makeReceipt('ev-13a', carlosDiaz.id, 'Avance de plomería, 3 horas', '2026-11-25T19:00:00.000Z'),
                    mockJevResponse: 'outage',
                },
                {
                    receipt: makeReceipt('ev-13b', carlosDiaz.id, '2', '2026-11-25T19:01:00.000Z'),
                },
            ],
            expected: { kind: 'matched', expectedCandidateKey: 'scope:102:work_log', expectedHours: 3 },
        },
    ];
}
