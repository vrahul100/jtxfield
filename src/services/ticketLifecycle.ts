/** Ticket workflow for a worker's shift. The bucket id is the ticket they name. */

export type LifecycleState =
    | 'DRAFTING'
    | 'PENDING_HOURS'
    | 'PENDING_PROJECT'
    | 'ACTIVE_TODAY'
    | 'FLAGGED_REVIEW'
    | 'SEALED';

export type LifecycleEvent =
    | 'QUIET_COMPLETE'
    | 'QUIET_MISSING_HOURS'
    | 'QUIET_MISSING_PROJECT'
    | 'PROVIDE_HOURS'
    | 'SELECT_PROJECT'
    | 'ATTACH_EVIDENCE'
    | 'CORRECT_HOURS'
    | 'CORRECT_PROJECT'
    | 'FLAG'
    | 'SEAL';

const OPEN_FOR_EDITS: LifecycleState[] = ['DRAFTING', 'PENDING_HOURS', 'PENDING_PROJECT', 'ACTIVE_TODAY', 'FLAGGED_REVIEW'];

export function nextLifecycle(state: LifecycleState, event: LifecycleEvent): LifecycleState | null {
    switch (state) {
        case 'DRAFTING':
            if (event === 'QUIET_MISSING_HOURS') return 'PENDING_HOURS';
            if (event === 'QUIET_MISSING_PROJECT') return 'PENDING_PROJECT';
            if (event === 'QUIET_COMPLETE') return 'ACTIVE_TODAY';
            if (event === 'FLAG') return 'FLAGGED_REVIEW';
            if (event === 'ATTACH_EVIDENCE') return 'DRAFTING';
            return null;
        case 'PENDING_HOURS':
            if (event === 'PROVIDE_HOURS') return 'ACTIVE_TODAY';
            if (event === 'ATTACH_EVIDENCE' || event === 'CORRECT_PROJECT') return 'PENDING_HOURS';
            if (event === 'FLAG') return 'FLAGGED_REVIEW';
            return null;
        case 'PENDING_PROJECT':
            if (event === 'SELECT_PROJECT') return 'ACTIVE_TODAY';
            if (event === 'QUIET_MISSING_HOURS') return 'PENDING_HOURS';
            if (event === 'PROVIDE_HOURS' || event === 'ATTACH_EVIDENCE') return 'PENDING_PROJECT';
            return null;
        case 'ACTIVE_TODAY':
            if (event === 'ATTACH_EVIDENCE' || event === 'CORRECT_HOURS' || event === 'CORRECT_PROJECT') return 'ACTIVE_TODAY';
            if (event === 'FLAG') return 'FLAGGED_REVIEW';
            if (event === 'SEAL') return 'SEALED';
            return null;
        case 'FLAGGED_REVIEW':
            if (event === 'PROVIDE_HOURS' || event === 'CORRECT_HOURS' || event === 'CORRECT_PROJECT') return 'ACTIVE_TODAY';
            if (event === 'SEAL') return 'SEALED';
            return null;
        case 'SEALED':
            return null;
    }
}

export function bucketStatusFor(state: LifecycleState): string {
    switch (state) {
        case 'DRAFTING': return 'pending_processing';
        case 'PENDING_HOURS': return 'draft_hours_pending';
        case 'PENDING_PROJECT': return 'draft_project';
        case 'FLAGGED_REVIEW': return 'pending_review';
        case 'ACTIVE_TODAY':
        case 'SEALED':
            return 'submitted';
    }
}

export function isEditable(state: LifecycleState): boolean {
    return OPEN_FOR_EDITS.includes(state);
}

const AUTO_APPEND_STATES: LifecycleState[] = ['DRAFTING', 'PENDING_HOURS', 'PENDING_PROJECT', 'ACTIVE_TODAY'];
const NON_APPENDABLE_STATUSES = new Set(['rejected', 'cancelled', 'closed', 'pending_review', 'flagged']);

/**
 * Whether an uncaptioned follow-up photo (implicit burst or split HD photo+caption)
 * may be automatically appended to this ticket without an explicit `#<id>` reference.
 * Strictly honors ticket status, lifecycle state, manager review, flag state, and shift date.
 */
export function canAutoAppendMedia(
    ticket: {
        lifecycleState: LifecycleState;
        status?: string | null;
        reviewedAt?: string | null;
        isFlagged?: boolean;
        missingPhoto?: boolean;
        effectiveDate: string;
    },
    localDate: string,
): boolean {
    if (ticket.missingPhoto) return false;
    if (!AUTO_APPEND_STATES.includes(ticket.lifecycleState)) return false;
    if (ticket.status && NON_APPENDABLE_STATUSES.has(ticket.status.toLowerCase())) return false;
    if (ticket.reviewedAt) return false;
    if (ticket.isFlagged) return false;
    if (ticket.effectiveDate !== localDate) return false;
    return true;
}

/**
 * Whether a worker may overwrite a ticket's hours directly.
 * Uncommitted drafts (DRAFTING, PENDING_HOURS, PENDING_PROJECT) and same-day unreviewed
 * ACTIVE_TODAY tickets allow direct hours changes. Once a ticket is SEALED, FLAGGED_REVIEW,
 * already reviewed/approved by a manager, or from a previous shift (effectiveDate !== localDate),
 * hours are locked and worker hour changes are recorded as an adjustment note for foreman/manager override.
 */
export function canWorkerModifyHoursDirectly(
    ticket: {
        lifecycleState: LifecycleState;
        effectiveDate: string;
        reviewedAt?: string | null;
    },
    localDate: string,
): boolean {
    if (ticket.lifecycleState === 'SEALED' || ticket.lifecycleState === 'FLAGGED_REVIEW') {
        return false;
    }
    if (ticket.reviewedAt) {
        return false;
    }
    if (ticket.lifecycleState === 'ACTIVE_TODAY' && ticket.effectiveDate !== localDate) {
        return false;
    }
    return true;
}

/** Legacy rows with no lifecycle column value. */
export function lifecycleFromStatus(status: string | null | undefined): LifecycleState | null {
    switch (status) {
        case 'draft_hours_pending': return 'PENDING_HOURS';
        case 'draft_project': return 'PENDING_PROJECT';
        case 'pending_review': return 'FLAGGED_REVIEW';
        case 'submitted':
        case 'completed':
            return 'ACTIVE_TODAY';
        case 'open':
        case 'pending_processing':
        case 'processing':
            return 'DRAFTING';
        case 'cancelled':
        case 'rejected':
        case 'closed':
            return 'SEALED';
        default:
            return null;
    }
}

export function ticketIdFromText(text: string): number | null {
    const t = text.trim();
    const hashStart = t.match(/^#(\d+)/);
    if (hashStart) return parseInt(hashStart[1], 10);
    const ticketWord = t.match(/\bticket\s*#?\s*(?:number|no\.?|num)?\s*(\d+)/i);
    if (ticketWord) return parseInt(ticketWord[1], 10);
    const hashAny = t.match(/#(\d+)/);
    if (hashAny) return parseInt(hashAny[1], 10);
    return null;
}

export function isMediaAnnouncement(text: string): boolean {
    return /send(?:ing)?\s+(?:a\s+|the\s+)?(?:photo|picture|pic|image|foto)/i.test(text);
}

export function isUndoMessage(text: string): boolean {
    return /^(?:undo|deshacer)[.!]?\s*$/i.test(text.trim());
}

const WORD_NUMBERS: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
    ten: 10, eleven: 11, twelve: 12,
    una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8,
    nueve: 9, diez: 10, once: 11, doce: 12,
};

function normalizeDurationWords(text: string): string {
    return text.replace(
        /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)\b(?=\s+(?:and a half|y media|y medio|hrs?|hours?|horas?|h\b))/gi,
        (match) => String(WORD_NUMBERS[match.toLowerCase()] ?? match),
    );
}

/** The whole message is a duration, not a new job description. */
export function parseBareHours(text: string): number | null {
    const t = normalizeDurationWords(text)
        .trim()
        .replace(/[.!]+\s*$/, '')
        .toLowerCase()
        .replace(/\s+/g, ' ');
    if (!t) return null;
    if (/^(?:media hora|half an hour|half hour)$/.test(t)) return 0.5;

    const half = t.match(/^(\d+(?:\.\d+)?)\s+(?:and a half|y media|y medio)(?:\s+(?:hrs?|hours?|horas?|h))?$/);
    if (half) {
        const n = parseFloat(half[1]) + 0.5;
        return n > 0 && n <= 24 ? n : null;
    }

    const esHalf = t.match(/^(\d+(?:\.\d+)?)\s+(?:hrs?|hours?|horas?|h)\s+(?:and a half|y media|y medio)$/);
    if (esHalf) {
        const n = parseFloat(esHalf[1]) + 0.5;
        return n > 0 && n <= 24 ? n : null;
    }

    const whole = t.match(/^(\d+(?:\.\d+)?)\s*(?:hrs?|hours?|horas?|h)?$/);
    if (!whole) return null;
    const n = parseFloat(whole[1]);
    return n > 0 && n <= 24 ? n : null;
}

/** Hours at the end of a named-ticket command: "#12 6 hours", "change ticket 12 to 4". */
export function trailingHours(text: string): number | null {
    const cleaned = normalizeDurationWords(text).replace(/[.!]+\s*$/, '');
    const half = cleaned.match(/(\d+(?:\.\d+)?)\s+(?:and a half|y media|y medio)\s*(?:hrs?|hours?|horas?|h)?\s*$/i);
    if (half) {
        const n = parseFloat(half[1]) + 0.5;
        return n > 0 && n <= 24 ? n : null;
    }
    const withUnit = cleaned.match(/(\d+(?:\.\d+)?)\s*(?:hrs?|hours?|horas?|h)\s*$/i);
    if (withUnit) {
        const n = parseFloat(withUnit[1]);
        return n > 0 && n <= 24 ? n : null;
    }
    const toNumber = cleaned.match(/\b(?:to|a)\s+(\d+(?:\.\d+)?)\s*$/i);
    if (toNumber) {
        const n = parseFloat(toNumber[1]);
        return n > 0 && n <= 24 ? n : null;
    }
    const bare = cleaned.match(/#\d+\s+(\d+(?:\.\d+)?)\s*$/);
    if (bare) {
        const n = parseFloat(bare[1]);
        return n > 0 && n <= 24 ? n : null;
    }
    return null;
}

/** A bare follow-up photo belongs on the ticket opened in the last 90 seconds. */
export function isBurstContinuation(text: string, imageCount: number): boolean {
    if (imageCount < 1) return false;
    const t = text.trim();
    if (!t) return true;
    if (t.length <= 24 && !/\d/.test(t) && !/#/.test(t)) return true;
    return false;
}

export const BURST_WINDOW_MS = 90_000;
export const EXPECTATION_WINDOW_MS = 3 * 60_000;
export const UNDO_WINDOW_MS = 3 * 60_000;
