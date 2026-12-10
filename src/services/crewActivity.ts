export const INACTIVITY_DAYS = 7;

export function inactivityCutoff(now: Date): Date {
    return new Date(now.getTime() - INACTIVITY_DAYS * 24 * 60 * 60 * 1000);
}

export function canReceiveHoursReminder(lastInboundAt: Date | string | null | undefined, now: Date): boolean {
    if (!lastInboundAt) return false;
    const inboundTime = new Date(lastInboundAt).getTime();
    return inboundTime > inactivityCutoff(now).getTime() && inboundTime <= now.getTime();
}
