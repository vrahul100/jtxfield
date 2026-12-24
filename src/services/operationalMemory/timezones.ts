/**
 * IANA timezone validation, effective-timezone resolution, DST-safe recap scheduling,
 * and natural EN/ES target-window phrase parsing for Operational Memory.
 */
import { addDaysToDateLabel, zonedDayBounds, zonedLocalDateTime } from '../foremanAgent/time.js';

export interface EffectiveTimeZoneInput {
    memberTz?: string | null;
    projectTz?: string | null;
    nodeTz?: string | null;
}

export interface ParsedLocalTime {
    hour: number;
    minute: number;
    normalized: string;
}

export interface ResolvedTargetWindow {
    targetDate: string | null;
    targetWindowStart: string | null;
    targetWindowEnd: string | null;
    targetLabel: string | null;
    derivedHorizon: 'today' | 'week' | 'custom';
}

export function isValidIanaTimeZone(tz: unknown): tz is string {
    if (typeof tz !== 'string') return false;
    const trimmed = tz.trim();
    if (!trimmed || trimmed.length > 64) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
        return true;
    } catch {
        return false;
    }
}

export function normalizeIanaTimeZone(tz?: string | null, fallback = 'UTC'): string {
    if (isValidIanaTimeZone(tz)) return tz.trim();
    return isValidIanaTimeZone(fallback) ? fallback.trim() : 'UTC';
}

/**
 * Deterministic timezone precedence:
 * COALESCE(member.timezone, project.timezone, node.timezone, 'UTC').
 */
export function resolveEffectiveTimeZone(input: EffectiveTimeZoneInput): string {
    if (isValidIanaTimeZone(input.memberTz)) return input.memberTz.trim();
    if (isValidIanaTimeZone(input.projectTz)) return input.projectTz.trim();
    if (isValidIanaTimeZone(input.nodeTz)) return input.nodeTz.trim();
    return 'UTC';
}

export function parseLocalTimeHHMM(
    value?: string | null,
    defaultHour = 17,
    defaultMinute = 0,
): ParsedLocalTime {
    const raw = typeof value === 'string' ? value.trim() : '';
    const match = raw.match(/^(\d{1,2}):(\d{2})$/);
    if (match) {
        const hour = Number(match[1]);
        const minute = Number(match[2]);
        if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(minute) && minute >= 0 && minute <= 59) {
            return {
                hour,
                minute,
                normalized: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
            };
        }
    }
    return {
        hour: defaultHour,
        minute: defaultMinute,
        normalized: `${String(defaultHour).padStart(2, '0')}:${String(defaultMinute).padStart(2, '0')}`,
    };
}

/**
 * Compute the next UTC Date for a foreman's local recap time in their IANA timezone.
 * Handles DST spring-forward / fall-back via `zonedLocalDateTime`.
 */
export function computeNextRecapAt(
    timeZone: string,
    recapTimeLocal = '17:00',
    now = new Date(),
    options?: { skipToday?: boolean },
): Date {
    const tz = normalizeIanaTimeZone(timeZone, 'UTC');
    const { hour, minute } = parseLocalTimeHHMM(recapTimeLocal, 17, 0);
    const todayLabel = zonedDayBounds(tz, now).label;

    if (!options?.skipToday) {
        const candidateToday = zonedLocalDateTime(tz, todayLabel, hour, minute);
        if (candidateToday.getTime() > now.getTime()) {
            return candidateToday;
        }
    }

    const tomorrowLabel = addDaysToDateLabel(todayLabel, 1);
    return zonedLocalDateTime(tz, tomorrowLabel, hour, minute);
}

const WEEKDAY_MAP: Record<string, number> = {
    sunday: 0, sun: 0, domingo: 0,
    monday: 1, mon: 1, lunes: 1,
    tuesday: 2, tue: 2, tues: 2, martes: 2,
    wednesday: 3, wed: 3, miércoles: 3, miercoles: 3,
    thursday: 4, thu: 4, thurs: 4, jueves: 4,
    friday: 5, fri: 5, viernes: 5,
    saturday: 6, sat: 6, sábado: 6, sabado: 6,
};

function dayOfWeekForLabel(dateLabel: string): number {
    const [y, m, d] = dateLabel.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function endOfMonthLabel(dateLabel: string): string {
    const [y, m] = dateLabel.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0));
    return lastDay.toISOString().slice(0, 10);
}

/**
 * Parse natural English/Spanish horizon phrases into unified target dates/windows
 * without requiring the foreman to choose daily/weekly/monthly types.
 */
export function resolveTargetWindowFromPhrase(
    phrase: string,
    timeZone: string,
    now = new Date(),
): ResolvedTargetWindow {
    const tz = normalizeIanaTimeZone(timeZone, 'UTC');
    const today = zonedDayBounds(tz, now).label;
    const text = phrase.trim().toLowerCase();

    if (!text) {
        return {
            targetDate: null,
            targetWindowStart: null,
            targetWindowEnd: null,
            targetLabel: null,
            derivedHorizon: 'today',
        };
    }

    // Month-end / end of month / this month
    if (/\b(?:month[\s-]*end|end\s+of\s+(?:the\s+)?month|this\s+month|fin\s+de\s+mes|este\s+mes)\b/i.test(text)) {
        const monthEnd = endOfMonthLabel(today);
        return {
            targetDate: null,
            targetWindowStart: today,
            targetWindowEnd: monthEnd,
            targetLabel: 'Month-end',
            derivedHorizon: 'custom',
        };
    }

    // Tomorrow / mañana
    if (/\b(?:tomorrow|mañana|manana)\b/i.test(text)) {
        const tmr = addDaysToDateLabel(today, 1);
        return {
            targetDate: tmr,
            targetWindowStart: tmr,
            targetWindowEnd: tmr,
            targetLabel: 'Tomorrow',
            derivedHorizon: 'custom',
        };
    }

    // Today / hoy
    if (/\b(?:today|tonight|hoy)\b/i.test(text)) {
        return {
            targetDate: today,
            targetWindowStart: today,
            targetWindowEnd: today,
            targetLabel: 'Today',
            derivedHorizon: 'today',
        };
    }

    // Next week / la próxima semana
    if (/\b(?:next\s+week|pr[oó]xima\s+semana|la\s+otra\s+semana)\b/i.test(text)) {
        const dow = dayOfWeekForLabel(today);
        const daysToNextMonday = ((8 - dow) % 7) || 7;
        const start = addDaysToDateLabel(today, daysToNextMonday);
        const end = addDaysToDateLabel(start, 4); // Mon-Fri
        return {
            targetDate: null,
            targetWindowStart: start,
            targetWindowEnd: end,
            targetLabel: 'Next week',
            derivedHorizon: 'week',
        };
    }

    // This week / esta semana
    if (/\b(?:this\s+week|esta\s+semana|end\s+of\s+(?:the\s+)?week)\b/i.test(text)) {
        const dow = dayOfWeekForLabel(today);
        const daysToFriday = dow <= 5 ? (5 - dow) : 0;
        const end = addDaysToDateLabel(today, daysToFriday);
        return {
            targetDate: null,
            targetWindowStart: today,
            targetWindowEnd: end,
            targetLabel: 'This week',
            derivedHorizon: 'week',
        };
    }

    // Explicit weekday ("next Tuesday", "by Friday", "el martes", "para el viernes")
    const weekdayMatch = text.match(
        /\b(?:(next|pr[oó]xim[oa]|este|this|by|para(?:\s+el)?|on|el)\s+)?(sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thu|friday|fri|saturday|sat|domingo|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado)\b/i,
    );
    if (weekdayMatch) {
        const modifier = (weekdayMatch[1] || '').toLowerCase();
        const dayKey = weekdayMatch[2].toLowerCase();
        const targetDow = WEEKDAY_MAP[dayKey];
        if (targetDow !== undefined) {
            const currentDow = dayOfWeekForLabel(today);
            let delta = (targetDow - currentDow + 7) % 7;
            if (modifier === 'next' || /^pr[oó]xim/.test(modifier)) {
                delta = delta === 0 ? 7 : delta + (targetDow <= currentDow ? 0 : 7);
            } else if (delta === 0) {
                delta = 0;
            }
            const target = addDaysToDateLabel(today, delta);
            const capDay = weekdayMatch[2].charAt(0).toUpperCase() + weekdayMatch[2].slice(1).toLowerCase();
            const label = modifier === 'next' || /^pr[oó]xim/.test(modifier) ? `Next ${capDay}` : capDay;
            return {
                targetDate: target,
                targetWindowStart: target,
                targetWindowEnd: target,
                targetLabel: label,
                derivedHorizon: delta === 0 ? 'today' : delta <= 7 ? 'week' : 'custom',
            };
        }
    }

    return {
        targetDate: null,
        targetWindowStart: null,
        targetWindowEnd: null,
        targetLabel: null,
        derivedHorizon: 'today',
    };
}
