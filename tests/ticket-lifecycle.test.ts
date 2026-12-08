import { describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import {
    isBurstContinuation,
    nextLifecycle,
    parseBareHours,
} from '../src/services/ticketLifecycle.js';

const member = { id: 7, company_id: 3, language_preference: 'en' as const };
const now = new Date('2026-09-26T20:00:00.000Z');

function ticket(overrides: Record<string, unknown> = {}) {
    return {
        id: 12,
        member_id: 7,
        node_id: 3,
        lifecycle_state: 'PENDING_HOURS',
        status: 'draft_hours_pending',
        summary: 'Framing',
        hours: null,
        project_id: 4,
        project_name: 'Downtown',
        image_urls: '[]',
        audio_urls: '[]',
        updated_at: now,
        created_at: now,
        ...overrides,
    };
}

function db(seed: { tickets: any[]; fail?: boolean }) {
    const tickets = seed.tickets.map((t) => ({ ...t }));
    const session: any = {
        id: 1,
        pending_expectation: null,
        last_prompted_ticket_id: null,
        shift_reconciled: false,
        last_message_sid: null,
        last_reply: null,
        undo_json: null,
    };
    const txns: any[] = [];
    const tag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (seed.fail) throw new Error('relation does not exist');
        const q = strings.join(' ');
        if (q.includes('FROM nodes')) return [{ timezone: 'America/Los_Angeles' }];
        if (q.includes("lifecycle_state = 'PENDING_HOURS'") || q.includes('draft_hours_pending')) {
            return tickets.filter((t) => t.lifecycle_state === 'PENDING_HOURS' || t.status === 'draft_hours_pending');
        }
        if (q.includes('b.updated_at')) {
            return tickets.filter((t) => new Date(t.updated_at).getTime() >= now.getTime() - 90_000);
        }
        if (q.includes('FROM buckets')) {
            const id = values.find((v) => typeof v === 'number' && tickets.some((t) => t.id === v));
            return tickets.filter((t) => t.id === id && t.member_id === member.id);
        }
        if (q.includes('UPDATE buckets') && q.includes('hours =') && q.includes('image_urls')) {
            const id = values[values.length - 1] as number;
            const row = tickets.find((t) => t.id === id);
            if (row) {
                row.hours = values[0];
                row.image_urls = values[1];
            }
            return [];
        }
        if (q.includes('UPDATE buckets') && q.includes('lifecycle_state')) {
            const id = values[values.length - 1] as number;
            const row = tickets.find((t) => t.id === id);
            if (row) {
                row.hours = values[0];
                row.lifecycle_state = values[1];
                row.status = values[2];
            }
            return [];
        }
        if (q.includes('UPDATE buckets') && q.includes('image_urls')) {
            const id = values[values.length - 1] as number;
            const row = tickets.find((t) => t.id === id);
            if (row) row.image_urls = values[0];
            return [];
        }
        if (q.includes('UPDATE buckets') && q.includes('hours =')) {
            const id = values[values.length - 1] as number;
            const row = tickets.find((t) => t.id === id);
            if (row) {
                row.hours = values[0];
                row.image_urls = values[1];
            }
            return [];
        }
        if (q.includes('FROM txns') || q.includes('SELECT id FROM txns')) return txns.filter((t) => t.bucket_id === values[0]);
        if (q.includes('INSERT INTO txns')) {
            txns.push({ bucket_id: values[0], time: values[6] });
            return [];
        }
        if (q.includes('UPDATE txns')) return [];
        if (q.includes('pending_expectation')) {
            session.pending_expectation = values[0];
            return [];
        }
        if (q.includes('undo_json = NULL')) {
            session.undo_json = null;
            return [];
        }
        if (q.includes('undo_json')) {
            session.undo_json = values[0];
            return [];
        }
        if (q.includes('last_message_sid')) {
            session.last_message_sid = values[0];
            session.last_reply = values[1];
            return [];
        }
        return [];
    };
    return { sql: tag as unknown as Sql, tickets, session, txns };
}

describe('ticket lifecycle', () => {
    it('walks a ticket from drafting to a logged shift', () => {
        expect(nextLifecycle('PENDING_HOURS', 'PROVIDE_HOURS')).toBe('ACTIVE_TODAY');
        expect(nextLifecycle('ACTIVE_TODAY', 'CORRECT_HOURS')).toBe('ACTIVE_TODAY');
        expect(nextLifecycle('ACTIVE_TODAY', 'SEAL')).toBe('SEALED');
        expect(nextLifecycle('SEALED', 'CORRECT_HOURS')).toBeNull();
    });

    it('treats a bare duration as hours and leaves a new job alone', () => {
        expect(parseBareHours('6')).toBe(6);
        expect(parseBareHours('5 and a half hours')).toBe(5.5);
        expect(parseBareHours('6 hours downtown drywall')).toBeNull();
        expect(isBurstContinuation('', 1)).toBe(true);
        expect(isBurstContinuation('4 hours downtown', 1)).toBe(false);
    });
});

