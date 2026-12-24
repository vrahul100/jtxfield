import { describe, expect, it } from 'vitest';
import {
    computeNextRecapAt,
    isValidIanaTimeZone,
    normalizeIanaTimeZone,
    parseLocalTimeHHMM,
    resolveEffectiveTimeZone,
    resolveTargetWindowFromPhrase,
} from '../src/services/operationalMemory/timezones.js';

describe('Operational Memory Phase 1 — Timezones & Target Windows', () => {
    it('validates and normalizes IANA timezone identifiers', () => {
        expect(isValidIanaTimeZone('America/Los_Angeles')).toBe(true);
        expect(isValidIanaTimeZone('America/New_York')).toBe(true);
        expect(isValidIanaTimeZone('UTC')).toBe(true);
        expect(isValidIanaTimeZone('Not/A_Zone')).toBe(false);
        expect(isValidIanaTimeZone('')).toBe(false);
        expect(isValidIanaTimeZone(null)).toBe(false);

        expect(normalizeIanaTimeZone('America/Chicago', 'UTC')).toBe('America/Chicago');
        expect(normalizeIanaTimeZone('Invalid/Zone', 'America/Denver')).toBe('America/Denver');
        expect(normalizeIanaTimeZone('Invalid/Zone', 'Also/Bad')).toBe('UTC');
    });

    it('resolves effective timezone via member -> project -> node -> UTC precedence', () => {
        expect(
            resolveEffectiveTimeZone({
                memberTz: 'America/New_York',
                projectTz: 'America/Chicago',
                nodeTz: 'America/Los_Angeles',
            }),
        ).toBe('America/New_York');

        expect(
            resolveEffectiveTimeZone({
                memberTz: null,
                projectTz: 'America/Chicago',
                nodeTz: 'America/Los_Angeles',
            }),
        ).toBe('America/Chicago');

        expect(
            resolveEffectiveTimeZone({
                memberTz: 'Bogus/Zone',
                projectTz: null,
                nodeTz: 'America/Los_Angeles',
            }),
        ).toBe('America/Los_Angeles');

        expect(resolveEffectiveTimeZone({})).toBe('UTC');
    });

    it('parses local HH:MM strings safely', () => {
        expect(parseLocalTimeHHMM('17:30')).toEqual({ hour: 17, minute: 30, normalized: '17:30' });
        expect(parseLocalTimeHHMM('7:05')).toEqual({ hour: 7, minute: 5, normalized: '07:05' });
        expect(parseLocalTimeHHMM('25:00')).toEqual({ hour: 17, minute: 0, normalized: '17:00' });
        expect(parseLocalTimeHHMM('bad')).toEqual({ hour: 17, minute: 0, normalized: '17:00' });
    });

    it('computes next_recap_at for same day, next day, skipToday, and DST spring-forward', () => {
        // 2026-12-23T19:00:00Z = 11:00 AM PST (America/Los_Angeles, UTC-8)
        const morning = new Date('2026-12-23T19:00:00Z');
        const sameDay = computeNextRecapAt('America/Los_Angeles', '17:00', morning);
        expect(sameDay.toISOString()).toBe('2026-12-24T01:00:00.000Z'); // 17:00 PST

        const skipToday = computeNextRecapAt('America/Los_Angeles', '17:00', morning, { skipToday: true });
        expect(skipToday.toISOString()).toBe('2026-12-25T01:00:00.000Z'); // next day 17:00 PST

        // Already past 17:00 PST (18:00 PST = 02:00Z next day)
        const evening = new Date('2026-12-24T02:00:00Z');
        const rolled = computeNextRecapAt('America/Los_Angeles', '17:00', evening);
        expect(rolled.toISOString()).toBe('2026-12-25T01:00:00.000Z');

        // DST spring-forward in America/Los_Angeles (2026-03-08): 17:00 local is PDT (UTC-7) => 00:00Z on 2026-03-09
        const dstMorning = new Date('2026-03-08T16:00:00Z');
        const dstRecap = computeNextRecapAt('America/Los_Angeles', '17:00', dstMorning);
        expect(dstRecap.toISOString()).toBe('2026-03-09T00:00:00.000Z');
    });

    it('resolves natural EN/ES target window phrases without explicit horizon selection', () => {
        // Wednesday 2026-12-23 10:00 AM PST
        const wed = new Date('2026-12-23T18:00:00Z');

        expect(resolveTargetWindowFromPhrase('finish today', 'America/Los_Angeles', wed)).toMatchObject({
            targetDate: '2026-12-23',
            targetLabel: 'Today',
            derivedHorizon: 'today',
        });

        expect(resolveTargetWindowFromPhrase('mañana', 'America/Los_Angeles', wed)).toMatchObject({
            targetDate: '2026-12-24',
            targetLabel: 'Tomorrow',
            derivedHorizon: 'custom',
        });

        expect(resolveTargetWindowFromPhrase('second floor this week', 'America/Los_Angeles', wed)).toMatchObject({
            targetDate: null,
            targetWindowStart: '2026-12-23',
            targetWindowEnd: '2026-12-25', // Friday
            targetLabel: 'This week',
            derivedHorizon: 'week',
        });

        expect(resolveTargetWindowFromPhrase('by month-end', 'America/Los_Angeles', wed)).toMatchObject({
            targetDate: null,
            targetWindowStart: '2026-12-23',
            targetWindowEnd: '2026-12-31',
            targetLabel: 'Month-end',
            derivedHorizon: 'custom',
        });

        expect(resolveTargetWindowFromPhrase('para fin de mes', 'America/Los_Angeles', wed)).toMatchObject({
            targetWindowEnd: '2026-12-31',
            targetLabel: 'Month-end',
        });

        expect(resolveTargetWindowFromPhrase('push to next Tuesday', 'America/Los_Angeles', wed)).toMatchObject({
            targetDate: '2026-12-29',
            targetLabel: 'Next Tuesday',
            derivedHorizon: 'week',
        });
    });
});
