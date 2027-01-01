import { describe, expect, it } from 'vitest';
import { groupMessages, resolveWorker, type MemberDiagnostic } from '../src/services/foremanAgent/tellExecutor.js';
import type { CrewMemberDay } from '../src/services/foremanAgent/snapshot.js';
import type { TellPlan } from '../src/services/foremanAgent/tellPlan.js';

function member(id: number, fullName: string, projects: string[] = []): CrewMemberDay {
    return {
        id,
        fullName,
        phone: `+1555000000${id}`,
        language: 'en',
        totalHours: 0,
        projects,
        lastInboundAt: null,
        hasOpenDraft: false,
    };
}

function directPlan(target: string, body = 'Finish slab at Cedar Commons'): TellPlan {
    return {
        omitted: 0,
        actions: [{ id: 0, clause: 0, span: `Tell ${target} ${body}`, kind: 'direct', target, body }],
    };
}

describe('tellExecutor target resolution', () => {
    const crew = [
        member(1, 'Tomás Rivera', ['Cedar Commons']),
        member(2, 'Carlos Santiago', ['Cedar Commons']),
        member(3, 'David Lopez', ['San José Mall']),
    ];
    const projects = [
        { id: 10, name: 'Cedar Commons', aliases: 'Cedar' },
        { id: 11, name: 'San José Mall', aliases: null },
    ];

    it('matches accented names when input has no accents', () => {
        const res = resolveWorker('Tomas', crew);
        expect(res.kind).toBe('matched');
        if (res.kind === 'matched') expect(res.member.id).toBe(1);
    });

    it('matches leading @ and extra whitespace', () => {
        const res = resolveWorker('  @tomás  ', crew);
        expect(res.kind).toBe('matched');
        if (res.kind === 'matched') expect(res.member.id).toBe(1);
    });

    it('matches unique last name', () => {
        const res = resolveWorker('Santiago', crew);
        expect(res.kind).toBe('matched');
        if (res.kind === 'matched') expect(res.member.id).toBe(2);
    });

    it('matches unique prefix (>= 3 chars)', () => {
        const res = resolveWorker('Tom', crew);
        expect(res.kind).toBe('matched');
        if (res.kind === 'matched') expect(res.member.id).toBe(1);
    });

    it('handles single-character voice-note typos (>= 4 chars)', () => {
        expect(resolveWorker('Tomaz', crew)).toMatchObject({ kind: 'matched', member: { id: 1 } });
        expect(resolveWorker('Carols', crew)).toMatchObject({ kind: 'matched', member: { id: 2 } });
    });

    it('reports ambiguous matches with full names instead of guessing', () => {
        const duplicateCrew = [
            member(1, 'Tomas Garcia', ['Cedar Commons']),
            member(2, 'Tomás Lopez', ['Cedar Commons']),
        ];
        const out = groupMessages(directPlan('Tomas'), duplicateCrew, projects, false);
        expect(out.groups).toHaveLength(0);
        expect(out.lines[0]).toContain('Tomas · Not sent — multiple matches:');
        expect(out.lines[0]).toContain('Tomas Garcia');
        expect(out.lines[0]).toContain('Tomás Lopez');
    });

    it('explains when a worker exists but is pending, inactive, or a foreman', () => {
        const allMembers: MemberDiagnostic[] = [
            { id: 20, full_name: 'Ana Perez', status: 'pending', member_kind: 'crew' },
            { id: 21, full_name: 'Luis Soto', status: 'inactive', member_kind: 'crew' },
            { id: 22, full_name: 'Jose Ruiz', status: 'active', member_kind: 'foreman' },
        ];
        const pending = groupMessages(directPlan('Ana'), crew, projects, false, allMembers);
        expect(pending.lines[0]).toContain('pending confirmation');

        const inactive = groupMessages(directPlan('Luis'), crew, projects, false, allMembers);
        expect(inactive.lines[0]).toContain('inactive');

        const foreman = groupMessages(directPlan('Jose'), crew, projects, false, allMembers);
        expect(foreman.lines[0]).toContain('foreman');
    });

    it('reports missing active worker clearly when not found anywhere', () => {
        const out = groupMessages(directPlan('Zorro'), crew, projects, false, []);
        expect(out.groups).toHaveLength(0);
        expect(out.lines[0]).toBe('Zorro · Not sent — no active worker named "Zorro".');
    });

    it('matches broadcast site names accent-insensitively and reports empty site crew', () => {
        const okPlan: TellPlan = {
            omitted: 0,
            actions: [{ id: 0, clause: 0, span: 'Ask San Jose team', kind: 'broadcast', target: 'San Jose Mall', body: 'Status?' }],
        };
        const ok = groupMessages(okPlan, crew, projects, false);
        expect(ok.groups).toHaveLength(1);
        expect(ok.groups[0].workerId).toBe(3);

        const emptyCrew = [member(1, 'Tomás Rivera', ['Other Site'])];
        const empty = groupMessages(okPlan, emptyCrew, projects, false);
        expect(empty.groups).toHaveLength(0);
        expect(empty.lines[0]).toContain('no active crew on San José Mall today');
    });
});
