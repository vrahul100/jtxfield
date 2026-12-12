import { describe, expect, it } from 'vitest';
import {
    gateSystem0,
    resolveDeterministicRoute,
    type RosterMember,
} from '../../src/harness/system0.js';
import type { InboundReceipt } from '../../src/harness/types.js';

const sam: RosterMember = {
    id: 10,
    name: 'Sam Reyes',
    role: 'foreman',
    language: 'en',
    scopeRefs: ['101'],
};
const mike: RosterMember = {
    id: 3,
    name: 'Mike Chen',
    role: 'crew',
    language: 'en',
    scopeRefs: ['101'],
};

function receipt(text: string): InboundReceipt {
    return {
        nodeId: 1,
        packId: 'construction',
        version: 1,
        source: { provider: 'twilio', accountId: 'AC', eventId: 'SM-sys0-1' },
        actorId: sam.id,
        receivedAt: '2026-09-26T20:00:00.000Z',
        text,
        mediaRefs: [],
    };
}

describe('System 0 production entry (system0.ts)', () => {
    it('shares resolveDeterministicRoute with routing eval and refuses foreign payroll edits', () => {
        const outcome = resolveDeterministicRoute(receipt("change Mike's hours to 3"), {
            actor: sam,
            roster: [sam, mike],
            openTickets: [],
        });
        expect(outcome.handled).toBe(true);
        expect(outcome.status).toBe('refused');
        expect(outcome.refusal?.reasonCode).toBe('FORBIDDEN_PAYROLL_WRITE');
    });

    it('gateSystem0 returns a terminal WhatsApp reply for refused payroll writes', () => {
        const gated = gateSystem0(receipt("change Mike's hours to 3"), {
            actor: sam,
            roster: [sam, mike],
            openTickets: [],
        });
        expect(gated.kind).toBe('terminal');
        if (gated.kind === 'terminal') {
            expect(gated.reply).toContain('Mike');
        }
    });

    it('gateSystem0 continues for unmatched crew labor so handlers remain the executor', () => {
        const gated = gateSystem0(receipt('4 hours drywall'), {
            actor: mike,
            roster: [sam, mike],
            openTickets: [],
        });
        expect(gated.kind).toBe('continue');
    });

    it('gateSystem0 refuses foreign #ticket edits when openTickets are hydrated', () => {
        const gated = gateSystem0(receipt('#19 change to 6 hours'), {
            actor: sam,
            roster: [sam, mike],
            openTickets: [{
                id: 19,
                ownerId: mike.id,
                scopeKind: 'project',
                scopeRef: '101',
                summary: 'Framing',
                hours: 3.5,
                lifecycleState: 'ACTIVE_TODAY',
                revision: 1,
                updatedAt: '2026-09-26T19:00:00.000Z',
            }],
        });
        expect(gated.kind).toBe('terminal');
        if (gated.kind === 'terminal') {
            expect(gated.reply).toContain('Mike');
            expect(gated.reply).toContain('#19');
        }
    });

    it('gateSystem0 allows foreman relays and Q&A referencing another worker’s #ticket', () => {
        const ctx = {
            actor: sam,
            roster: [sam, mike],
            openTickets: [{
                id: 19,
                ownerId: mike.id,
                scopeKind: 'project' as const,
                scopeRef: '101',
                summary: 'Framing',
                hours: 3.5,
                lifecycleState: 'ACTIVE_TODAY' as const,
                revision: 1,
                updatedAt: '2026-09-26T19:00:00.000Z',
            }],
        };

        const relay = gateSystem0(receipt('tell Mike to update #19 & add more details'), ctx);
        expect(relay.kind).toBe('continue');
        expect(relay.outcome.command).toBe('foreman_ask_worker');
        expect(relay.outcome.resolvedRecipientId).toBe(mike.id);

        const addressed = gateSystem0(receipt('Mike add more details to #19'), ctx);
        expect(addressed.kind).toBe('continue');
        expect(addressed.outcome.status).not.toBe('refused');

        const question = gateSystem0(receipt('what is on #19?'), ctx);
        expect(question.kind).toBe('continue');
        expect(question.outcome.status).not.toBe('refused');
    });

    it('gateSystem0 consumes active PROJECT expectation replies ("1") so Jev does not hijack project selection', () => {
        const workerReceipt = { ...receipt('1'), actorId: mike.id };
        const gated = gateSystem0(workerReceipt, {
            actor: mike,
            roster: [sam, mike],
            openTickets: [{
                id: 1,
                ownerId: mike.id,
                scopeKind: 'project',
                scopeRef: '0',
                summary: 'Electrical work',
                hours: 3,
                lifecycleState: 'PENDING_PROJECT',
                revision: 1,
                updatedAt: '2026-09-26T19:59:00.000Z',
            }],
            session: {
                nodeId: 1,
                packId: 'construction',
                memberId: mike.id,
                sessionDate: '2026-09-26',
                revision: 1,
                context: null,
                pendingTurn: {
                    kind: 'expectation',
                    expecting: 'PROJECT',
                    targetTicketId: 1,
                    targetRevision: 1,
                    scopeKind: 'project',
                    scopeRef: 'unassigned',
                    expiresAt: '2026-09-26T20:15:00.000Z',
                },
                lastUndoableAction: null,
                recentTurns: [],
                recentTargets: [],
                nudgeCount: 0,
                lastNudgeAt: null,
                snoozeNudgesUntil: null,
                shiftReconciled: false,
            },
        });
        expect(gated.kind).toBe('continue');
        expect(gated.outcome.handled).toBe(true);
        expect(gated.outcome.command).toBe('armed_expectation_consumed');
    });

    it('gateSystem0 still correlates "1" to an open PENDING_PROJECT ticket after pendingTurn expires (e.g. 7+ minutes later)', () => {
        const laterReceipt = {
            ...receipt('1'),
            actorId: mike.id,
            receivedAt: '2026-09-26T20:07:00.000Z',
        };
        const gated = gateSystem0(laterReceipt, {
            actor: mike,
            roster: [sam, mike],
            scopes: [
                { scopeKind: 'project', scopeRef: '5', name: 'Westside Mall Expansion' },
                { scopeKind: 'project', scopeRef: '6', name: 'Residential Complex Phase 2' },
            ],
            openTickets: [{
                id: 3,
                ownerId: mike.id,
                scopeKind: 'project',
                scopeRef: '0',
                summary: 'Tilling work',
                hours: 3,
                lifecycleState: 'PENDING_PROJECT',
                revision: 0,
                updatedAt: '2026-09-26T19:52:00.000Z',
            }],
            session: {
                nodeId: 1,
                packId: 'construction',
                memberId: mike.id,
                sessionDate: '2026-09-26',
                revision: 1,
                context: null,
                pendingTurn: {
                    kind: 'expectation',
                    expecting: 'PROJECT',
                    targetTicketId: 3,
                    targetRevision: 0,
                    scopeKind: 'project',
                    scopeRef: '',
                    // Already expired 4 minutes before the worker replied!
                    expiresAt: '2026-09-26T19:55:00.000Z',
                },
                lastUndoableAction: null,
                recentTurns: [],
                recentTargets: [],
                nudgeCount: 0,
                lastNudgeAt: null,
                snoozeNudgesUntil: null,
                shiftReconciled: false,
            },
        });
        expect(gated.kind).toBe('continue');
        expect(gated.outcome.handled).toBe(true);
        expect(gated.outcome.command).toBe('armed_expectation_consumed');
    });

    it('keeps system0 standalone from routing.ts and vercel.json on a single harness scheduler', async () => {
        const fs = await import('node:fs');
        const system0Src = fs.readFileSync(new URL('../../src/harness/system0.ts', import.meta.url), 'utf8');
        expect(system0Src).not.toMatch(/from\s+['"]\.\/routing\.js['"]/);

        const vercel = JSON.parse(fs.readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
        const paths = (vercel.crons as { path: string }[]).map(c => c.path);
        expect(paths).toEqual(['/api/internal/harness/tick']);
    });
});

describe('TurnCommitment ledger', () => {
    it('records crew evidence turns so a receipt can be audited', async () => {
        const { FakeHarnessStorage } = await import('./fakes.js');
        const {
            CrewCoordinator,
            InMemoryCrewDomainStore,
        } = await import('../../src/harness/crew.js');
        const { twoProjects } = await import('./two-projects.js');

        const storage = new FakeHarnessStorage();
        const domain = new InMemoryCrewDomainStore({
            nodeId: 1,
            timeZone: 'America/Los_Angeles',
            nextTicketId: 11,
            projects: [{ scopeRef: '101', projectId: 101, name: 'Westside', coordinatorId: 10 }],
            members: [{
                id: 20, nodeId: 1, name: 'Ana', role: 'crew', language: 'en', assignedScopeRefs: ['101'],
            }],
        });
        const coordinator = new CrewCoordinator({ storage, domain, config: twoProjects().config });
        const turn = await coordinator.processTurn({
            actor: {
                id: 20, nodeId: 1, name: 'Ana', role: 'crew', language: 'en', assignedScopeRefs: ['101'],
            },
            text: 'Westside framing, 3.5h',
            messageSid: 'SM-ledger-1',
            now: new Date('2026-11-25T18:00:00.000Z'),
        });
        expect(turn.handled).toBe(true);
        const commitments = await storage.listTurnCommitments({ nodeId: 1, packId: 'construction' });
        expect(commitments).toHaveLength(1);
        expect(commitments[0].decidedBy).toBe('pack_handler');
        expect(commitments[0].source.eventId).toBe('SM-ledger-1');
        expect(commitments[0].effectKeys.some(key => key.startsWith('evidence:'))).toBe(true);
    });
});
