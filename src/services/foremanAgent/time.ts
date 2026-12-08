/** Work-day boundaries in a node's IANA timezone. */

export function timeZoneOffsetMs(timeZone: string, date: Date): number {
    const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
    const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
    const hour = parts.hour === '24' ? 0 : Number(parts.hour);
    const asUTC = Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        hour,
        Number(parts.minute),
        Number(parts.second),
    );
    return asUTC - date.getTime();
}

export function zonedDayBounds(timeZone: string, now = new Date()): { start: Date; end: Date; label: string } {
    const label = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(now);

    const utcMidnight = new Date(`${label}T00:00:00.000Z`);
    const start = new Date(utcMidnight.getTime() - timeZoneOffsetMs(timeZone, utcMidnight));
    const startAdjusted = new Date(utcMidnight.getTime() - timeZoneOffsetMs(timeZone, start));

    const endGuess = new Date(startAdjusted.getTime() + 24 * 60 * 60 * 1000);
    const end = new Date(
        endGuess.getTime()
        + timeZoneOffsetMs(timeZone, startAdjusted)
        - timeZoneOffsetMs(timeZone, endGuess),
    );

    return { start: startAdjusted, end, label };
}

export function zonedHourMinute(timeZone: string, now = new Date()): { hour: number; minute: number } {
    const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
    });
    const parts = Object.fromEntries(dtf.formatToParts(now).map((p) => [p.type, p.value]));
    const hour = parts.hour === '24' ? 0 : Number(parts.hour);
    return { hour, minute: Number(parts.minute) };
}

/** 6:00 PM through 6:29 AM local. Inbound still processes; outbound to workers waits. */
export function isQuietHours(timeZone: string, now = new Date()): boolean {
    const { hour, minute } = zonedHourMinute(timeZone, now);
    const mins = hour * 60 + minute;
    return mins >= 18 * 60 || mins < 6 * 60 + 30;
}

/** WhatsApp freeform replies only deliver inside the 24-hour customer-care window. */
export function withinCustomerCareWindow(lastInboundAt: Date | string | null, now = new Date()): boolean {
    if (!lastInboundAt) return false;
    const then = new Date(lastInboundAt).getTime();
    if (Number.isNaN(then)) return false;
    const age = now.getTime() - then;
    return age >= 0 && age < 24 * 60 * 60 * 1000;
}

/** Add whole calendar days to a YYYY-MM-DD date string. */
export function addDaysToDateLabel(dateLabel: string, days: number): string {
    const [year, month, day] = dateLabel.split('-').map(Number);
    const utc = new Date(Date.UTC(year, month - 1, day + days));
    return utc.toISOString().slice(0, 10);
}

/** Convert a local date label (YYYY-MM-DD) and local HH:MM in timeZone into a UTC Date. */
export function zonedLocalDateTime(timeZone: string, dateLabel: string, hour: number, minute = 0): Date {
    const hh = String(hour).padStart(2, '0');
    const mm = String(minute).padStart(2, '0');
    const utcGuess = new Date(`${dateLabel}T${hh}:${mm}:00.000Z`);
    const firstPass = new Date(utcGuess.getTime() - timeZoneOffsetMs(timeZone, utcGuess));
    return new Date(utcGuess.getTime() - timeZoneOffsetMs(timeZone, firstPass));
}

/** Compute canonical period bounds, shift-end deadline, and checkpoint for a daily or weekly goal. */
export function zonedPlanningPeriod(
    timeZone: string,
    now = new Date(),
    weekly = false,
): { startsOn: string; endsOn: string; deadlineAt: string; nextCheckpointAt: string | null } {
    const { label } = zonedDayBounds(timeZone, now);
    const [y, m, d] = label.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
    const isoDow = dow === 0 ? 7 : dow;
    const daysToAdd = weekly ? 7 - isoDow : 0;
    const endsOn = addDaysToDateLabel(label, daysToAdd);

    // Shift-end deadline defaults to 18:00 local on endsOn (or end-of-day 23:59 if already past 18:00).
    let deadline = zonedLocalDateTime(timeZone, endsOn, 18, 0);
    if (deadline.getTime() <= now.getTime()) {
        const endOfDay = zonedLocalDateTime(timeZone, endsOn, 23, 59);
        deadline = endOfDay.getTime() > now.getTime()
            ? endOfDay
            : new Date(now.getTime() + 4 * 60 * 60 * 1000);
    }

    // Afternoon checkpoint defaults to 16:00 local today when before deadline; else midpoint or null.
    const afternoonCheckpoint = zonedLocalDateTime(timeZone, label, 16, 0);
    let nextCheckpoint: Date | null = null;
    if (afternoonCheckpoint.getTime() > now.getTime() && afternoonCheckpoint.getTime() < deadline.getTime()) {
        nextCheckpoint = afternoonCheckpoint;
    } else if (deadline.getTime() - now.getTime() > 60 * 60 * 1000) {
        nextCheckpoint = new Date(now.getTime() + Math.floor((deadline.getTime() - now.getTime()) / 2));
    }

    return {
        startsOn: label,
        endsOn,
        deadlineAt: deadline.toISOString(),
        nextCheckpointAt: nextCheckpoint ? nextCheckpoint.toISOString() : null,
    };
}
