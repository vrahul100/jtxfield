import type { Sql, TransactionSql } from 'postgres';
import type { z } from 'zod';
import { zonedDayBounds, addDaysToDateLabel } from '../services/foremanAgent/time.js';
import { decorateReplyWithGoalMatch, linkBucketToSiteGoals } from '../services/goalLinker.js';
import { formatLocationPromptLine, mintLocationCheckToken } from '../services/locationCheck.js';
import { revertGoalEventsForBucket } from '../services/siteGoals.js';
import {
    BURST_WINDOW_MS,
    EXPECTATION_WINDOW_MS,
    UNDO_WINDOW_MS,
    bucketStatusFor,
    canAutoAppendMedia,
    canWorkerModifyHoursDirectly,
    isBurstContinuation,
    isEditable,
    isMediaAnnouncement,
    isUndoMessage,
    lifecycleFromStatus,
    parseBareHours,
    ticketIdFromText,
    trailingHours,
    type LifecycleState,
} from '../services/ticketLifecycle.js';
import { getDomainPack } from './pack.js';
import { matchProjectWithJev } from './jevOpenRouter.js';
import { listConstructionProjectCoordinators } from './constructionScopes.js';
import { PostgresHarnessStorage } from './postgres.js';
import { PostgresMediaJobQueue, isEdgeBucketProcessorEnabled, processDueMediaJobsFromSql } from './media.js';
import type { ActorSession, ActorSessionKey, HarnessStorage, JsonValue } from './storage.js';
import { recordTurnCommitment } from './turnLog.js';
import type {
    BlockerSignal,
    CoordinationScope,
    EvidenceEvent,
    InboundReceipt,
    OutboundIntent,
    Scope,
    SourceRef,
    Tenant,
    WorkflowPin,
} from './types.js';
import { constructionConfig, pinWorkflow, resolveWorkflow } from './workflows.js';

export type { BlockerSignal } from './types.js';

export type ConstructionConfig = z.infer<typeof constructionConfig>;

/** Reuse the worker's most-recently-used project for 3 hours before re-asking. */
export const MRU_PROJECT_TTL_MS = 3 * 60 * 60_000;

export interface ReadinessSignal {
    milestone: string;
    ready: boolean;
}

export type CrewPolicyVerdict =
    | { decision: 'ALLOW_FREEFORM' }
    | { decision: 'DENY'; reasonCode: string; userMessage: string };

export interface ArmedExpectation {
    [key: string]: JsonValue;
    kind: 'expectation';
    expecting: 'MEDIA' | 'HOURS' | 'PROJECT';
    targetTicketId: number;
    targetRevision: number;
    scopeKind: Scope['scopeKind'];
    scopeRef: string;
    expiresAt: string;
}

export interface CrewUndoAction {
    [key: string]: JsonValue;
    ticketId: number;
    bucketId: number;
    postEditRevision: number;
    previousHours: number | null;
    previousMediaRefs: string[];
    previousLifecycleState: LifecycleState;
    previousRawText?: string;
    previousSummary?: string;
    expiresAt: string;
}

export interface CrewRedoAction {
    [key: string]: JsonValue;
    kind: 'redo';
    ticketId: number;
    postUndoRevision: number;
    restoredHours: number | null;
    restoredMediaRefs: string[];
    restoredLifecycleState: LifecycleState;
    restoredRawText?: string;
    restoredSummary?: string;
    restoredScopeRef?: string | null;
    restoredProjectName?: string | null;
    expiresAt: string;
}

const REDO_WINDOW_MS = 30 * 60_000;

export interface CrewMemberProfile {
    id: number;
    nodeId: number;
    name: string;
    role?: 'crew' | 'worker' | 'foreman' | 'lead' | string;
    language?: 'en' | 'es';
    phone?: string;
    assignedScopeRefs?: string[];
    lastConfirmedScopeRef?: string | null;
    projectConfirmedAt?: string | null;
}

export interface CrewProjectInfo {
    scopeRef: string;
    projectId?: number;
    name: string;
    aliases?: string[];
    address?: string | null;
    coordinatorId?: number;
    coordinatorIds?: readonly number[];
}

export interface CrewTicket {
    id: number;
    nodeId: number;
    ownerId: number;
    scopeRef: string | null;
    projectName: string | null;
    lifecycleState: LifecycleState;
    revision: number;
    workflow: WorkflowPin;
    summary: string;
    rawText: string;
    hours: number | null;
    mediaRefs: string[];
    audioRefs: string[];
    messageSids: string[];
    effectiveDate: string;
    isProgressOnly: boolean;
    missingPhoto: boolean;
    blocker: BlockerSignal | null;
    readiness: ReadinessSignal | null;
    reviewedAt?: string | null;
    isFlagged?: boolean;
    flagType?: string | null;
    flagReason?: string | null;
    status?: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface TimesheetEntry {
    ticketId: number;
    memberId: number;
    nodeId: number;
    scopeRef: string;
    localDate: string;
    hours: number;
    summary: string;
    mediaRefs: string[];
}

export interface DailyTimesheet {
    memberId: number;
    nodeId: number;
    localDate: string;
    entries: TimesheetEntry[];
    totalHours: number;
}

export interface CrewDomainStore {
    getNodeTimeZone(nodeId: number): Promise<string>;
    listProjects(nodeId: number): Promise<CrewProjectInfo[]>;
    getMember(nodeId: number, memberId: number): Promise<CrewMemberProfile | null>;
    updateMemberProjectCache(nodeId: number, memberId: number, scopeRef: string, confirmedAt: string): Promise<void>;
    getTicket(nodeId: number, ticketId: number): Promise<CrewTicket | null>;
    listMemberTickets(nodeId: number, memberId: number): Promise<CrewTicket[]>;
    listDraftingTickets(nodeId: number, memberId?: number): Promise<CrewTicket[]>;
    createTicket(draft: Omit<CrewTicket, 'id'>): Promise<CrewTicket>;
    saveTicket(ticket: CrewTicket): Promise<void>;
    /**
     * Lock-free atomic conditional update (CAS) for implicit bare-photo burst appends.
     * Returns false when the ticket was concurrently approved, flagged, sealed, or rejected.
     */
    appendBurstMediaAtomic?(ticket: CrewTicket, localDate: string): Promise<boolean>;
    syncTimesheetForTicket(ticket: CrewTicket, retracted?: boolean): Promise<void>;
    getTimesheet(nodeId: number, memberId: number, localDate: string): Promise<DailyTimesheet>;
}

const DEFAULT_CONSTRUCTION_CONFIG: ConstructionConfig = constructionConfig.parse({
    workflows: [
        { template: 'work_log', revision: 1 },
        { template: 'collect_crew_hours', revision: 1 },
        { template: 'inspection_readiness', revision: 1 },
    ],
});

const DURATION_WORDS: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
    ten: 10, eleven: 11, twelve: 12,
    una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8,
    nueve: 9, diez: 10, once: 11, doce: 12,
};

const READINESS_STOPWORDS = new Set([
    'i', 'i am', "i'm", 'we', 'we are', "we're", 'it', 'it is', "it's",
    'all', 'everything', 'still', 'now', 'is', 'are', 'esta', 'estamos',
]);

const SILENT_FILLER_MESSAGES = new Set([
    'ok', 'okay', 'k', 'kk', 'thanks', 'thank you', 'thx', 'ty', 'gracias',
    'muchas gracias', 'de nada', 'listo', 'sale', 'va', 'dale', 'perfect',
    'perfecto', 'sounds good', 'got it', 'copy', 'roger',
    '👍', '👍🏻', '👍🏼', '👍🏽', '👍🏾', '👍🏿', '👌', '🙏', '✅', '❤️', '👏',
]);

const NON_WORK_GREETINGS = new Set([
    'hi', 'hello', 'hey', 'hola', 'buenos dias', 'buenas tardes', 'buenas noches',
    'good morning', 'good afternoon', 'good evening',
    ...SILENT_FILLER_MESSAGES,
]);

export function isSilentFillerMessage(text: string): boolean {
    const clean = text.trim().toLowerCase().replace(/[!?.]+$/g, '').trim();
    if (!clean) return true;
    return SILENT_FILLER_MESSAGES.has(clean);
}

function normalizeNumberWords(text: string): string {
    return text.replace(
        /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)\b(?=\s+(?:and a half|y media|y medio|hrs?|hours?|horas?|h\b))/gi,
        (match) => String(DURATION_WORDS[match.toLowerCase()] ?? match),
    );
}

function cleanBlockerLocationTail(quote: string): string {
    return quote
        .replace(/\s+(?:at|on|in|en)\s+[A-Z][\w\s-]*$/, '')
        .trim();
}

/**
 * Extract pre-Jev deterministic blocker signal from crew message text.
 */
export function extractBlockerSignal(text: string): BlockerSignal | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    const noLongerMatch = trimmed.match(/\b(?:no\s+longer|not)\s+(waiting\s+(?:on|for)\s+[^,.;!?]+)/i);
    if (noLongerMatch) {
        return { quote: cleanBlockerLocationTail(noLongerMatch[1]), state: 'resolved' };
    }

    const waitingResolvedMatch = trimmed.match(/\b(waiting\s+(?:on|for)\s+[^,.;!?]+?)\s+(?:is\s+)?(?:resolved|cleared|fixed)\b/i);
    if (waitingResolvedMatch) {
        return { quote: cleanBlockerLocationTail(waitingResolvedMatch[1]), state: 'resolved' };
    }

    const arrivedMatch = trimmed.match(/\b(?:the\s+)?([a-zA-Z0-9][a-zA-Z0-9\s-]*?\s+arrived)\b/i);
    if (arrivedMatch) {
        return { quote: arrivedMatch[1].trim(), state: 'resolved' };
    }

    if (/\b(?:blocker|issue|problem)\s+(?:is\s+)?(?:resolved|cleared|fixed)\b/i.test(trimmed)
        || /\bunblocked\b/i.test(trimmed)
        || /\bproblema\s+resuelto\b/i.test(trimmed)) {
        return { quote: trimmed.replace(/[.!]+$/, '').trim(), state: 'resolved' };
    }

    const waitingMatch = trimmed.match(/\b(waiting\s+(?:on|for)\s+[^,.;!?]+)/i);
    if (waitingMatch) {
        return { quote: cleanBlockerLocationTail(waitingMatch[1]), state: 'reported' };
    }

    const blockedMatch = trimmed.match(/\b((?:blocked\s+(?:by|on)|held\s+up\s+by|esperando)\s+[^,.;!?]+)/i);
    if (blockedMatch) {
        return { quote: cleanBlockerLocationTail(blockedMatch[1]), state: 'reported' };
    }

    const explicitBlocker = trimmed.match(/\bblocker\s*:\s*([^,.;!?]+)/i);
    if (explicitBlocker) {
        return { quote: cleanBlockerLocationTail(explicitBlocker[1]), state: 'reported' };
    }

    const missingMaterial = trimmed.match(/\b(missing\s+(?!hours\b|horas\b|project\b|photo\b)[a-zA-Z0-9][^,.;!?]*)/i);
    if (missingMaterial) {
        return { quote: cleanBlockerLocationTail(missingMaterial[1]), state: 'reported' };
    }

    return null;
}

function cleanMilestonePhrase(raw: string): string {
    return raw
        .replace(/^(?:the|a|an|el|la|los|las)\s+/i, '')
        .replace(/\s+(?:at|on|by)\s+(?:noon|midnight|\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b.*$/i, '')
        .replace(/\s+(?:is|are|was|were|has\s+been)\s*$/i, '')
        .trim();
}

/**
 * Extract pre-Jev deterministic milestone readiness signal from crew message text.
 */
export function extractReadinessSignal(text: string): ReadinessSignal | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    // Negative readiness first ("Westside framing not ready for inspection", "not ready for doors")
    const subjectNotReady = trimmed.match(/(?:^|[,.;]\s*)([a-zA-Z][a-zA-Z0-9\s-]*?)\s+(?:is\s+|are\s+)?(?:still\s+)?not\s+ready(?:\s+for\s+([^,.;!?]+))?/i);
    if (subjectNotReady) {
        const prefix = cleanMilestonePhrase(subjectNotReady[1]);
        const suffix = subjectNotReady[2] ? cleanMilestonePhrase(subjectNotReady[2]) : '';
        const milestone = prefix && !READINESS_STOPWORDS.has(prefix.toLowerCase())
            ? prefix
            : (suffix || 'inspection');
        return { milestone, ready: false };
    }

    const bareNotReady = trimmed.match(/\bnot\s+ready(?:\s+for\s+([^,.;!?]+))?/i);
    if (bareNotReady) {
        const suffix = bareNotReady[1] ? cleanMilestonePhrase(bareNotReady[1]) : 'inspection';
        return { milestone: suffix || 'inspection', ready: false };
    }

    // Checked confirmation ("Frame checked at noon", "Checked the frame at noon")
    const checkedVerbFirst = trimmed.match(/\b(?:i|we|just)?\s*checked\s+(?:the\s+)?([a-zA-Z][a-zA-Z0-9\s-]*?)(?=\s+(?:at|on|in)\b|[,.;!?]|$)/i);
    if (checkedVerbFirst && !/^(?:at|on|in|out)\b/i.test(checkedVerbFirst[1].trim())) {
        const milestone = cleanMilestonePhrase(checkedVerbFirst[1]);
        if (milestone) return { milestone, ready: true };
    }

    const subjectChecked = trimmed.match(/(?:^|[,.;]\s*)([a-zA-Z][a-zA-Z0-9\s-]*?)\s+checked(?=\s+(?:at|on|in)\b|[,.;!?]|$)/i);
    if (subjectChecked) {
        const milestone = cleanMilestonePhrase(subjectChecked[1]);
        if (milestone && !READINESS_STOPWORDS.has(milestone.toLowerCase())) {
            return { milestone, ready: true };
        }
    }

    // Passed confirmation ("Framing inspection passed", "inspection passed")
    const subjectPassed = trimmed.match(/(?:^|[,.;]\s*)([a-zA-Z][a-zA-Z0-9\s-]*?)\s+passed(?=\s+(?:at|on|in)\b|[,.;!?]|$)/i);
    if (subjectPassed) {
        const milestone = cleanMilestonePhrase(subjectPassed[1]);
        if (milestone) return { milestone, ready: true };
    }

    // Ready confirmation ("Westside framing ready for inspection", "Ready for doors", "AV READY")
    const subjectReady = trimmed.match(/(?:^|[,.;]\s*)([a-zA-Z][a-zA-Z0-9\s-]*?)\s+(?:is\s+|are\s+)?ready(?:\s+for\s+([^,.;!?]+))?(?=[,.;!?]|$)/i);
    if (subjectReady) {
        const prefix = cleanMilestonePhrase(subjectReady[1]);
        const suffix = subjectReady[2] ? cleanMilestonePhrase(subjectReady[2]) : '';
        if (prefix && !READINESS_STOPWORDS.has(prefix.toLowerCase())) {
            return { milestone: prefix, ready: true };
        }
        if (suffix) {
            return { milestone: suffix, ready: true };
        }
    }

    const readyFor = trimmed.match(/\bready\s+for\s+([^,.;!?]+)/i);
    if (readyFor) {
        const milestone = cleanMilestonePhrase(readyFor[1]);
        if (milestone) return { milestone, ready: true };
    }

    if (/^ready[.!]?$/i.test(trimmed) || /^listo[.!]?$/i.test(trimmed)) {
        return { milestone: 'ready', ready: true };
    }

    return null;
}

/**
 * Extract explicitly worker-stated positive labor hours (0 < hours <= 24) from report text.
 * Never defaults to 8h and ignores non-hour counts such as "Used 3 brackets".
 */
export function extractStatedHours(text: string): number | null {
    const normalized = normalizeNumberWords(text).trim();
    if (!normalized) return null;

    if (/\b(?:media\s+hora|half\s+an?\s+hour)\b/i.test(normalized)) {
        return 0.5;
    }

    const halfEn = normalized.match(/(?<![#\w.\d+-])(\d+(?:\.\d+)?)\s+(?:and\s+a\s+half|y\s+media|y\s+medio)(?:\s*(?:hrs?|hours?|horas?|h)\b)?/i);
    if (halfEn) {
        const hours = parseFloat(halfEn[1]) + 0.5;
        return hours > 0 && hours <= 24 ? hours : null;
    }

    const halfEs = normalized.match(/(?<![#\w.\d+-])(\d+(?:\.\d+)?)\s*(?:hrs?|hours?|horas?|h)\s+(?:and\s+a\s+half|y\s+media|y\s+medio)\b/i);
    if (halfEs) {
        const hours = parseFloat(halfEs[1]) + 0.5;
        return hours > 0 && hours <= 24 ? hours : null;
    }

    const explicit = normalized.match(/(?<![#\w.\d+-])(\d+(?:\.\d+)?)\s*(?:hrs?|hours?|horas?|h)\b/i);
    if (explicit) {
        const hours = parseFloat(explicit[1]);
        return hours > 0 && hours <= 24 ? hours : null;
    }

    return null;
}

/**
 * True when the message reports status, readiness, or a blocker with zero stated labor hours.
 */
export function isProgressOnly(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (parseBareHours(trimmed) !== null || extractStatedHours(trimmed) !== null) {
        return false;
    }
    if (extractReadinessSignal(trimmed) !== null || extractBlockerSignal(trimmed) !== null) {
        return true;
    }
    return /\b(?:progress\s+update|status\s+update|site\s+update)\b/i.test(trimmed);
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PROJECT_MATCH_STOPWORDS = new Set([
    // Generic project/place words
    'project', 'projects', 'proyecto', 'proyectos', 'site', 'sites', 'sitio', 'obra', 'obras',
    'job', 'jobs', 'phase', 'fase', 'expansion', 'building', 'edificio', 'complex', 'complejo',
    'center', 'centre', 'centro', 'tower', 'torre', 'plaza', 'mall', 'home', 'house', 'casa',
    'office', 'oficina', 'renovation', 'remodel', 'remodeling', 'commercial', 'residential',
    'construction', 'construccion', 'work', 'trabajo', 'the', 'and', 'for', 'with', 'from',
    'new', 'old', 'north', 'south', 'east', 'west', 'main', 'unit', 'lot', 'block', 'apt',
    'suite', 'floor', 'room', 'street', 'road', 'ave', 'avenue', 'blvd', 'drive', 'court',
    // Command / preposition filler
    'add', 'move', 'change', 'switch', 'put', 'assign', 'set', 'update', 'ticket', 'details',
    'cambia', 'cambiar', 'mueve', 'mover', 'pon', 'poner', 'agrega', 'agregar', 'para', 'sobre',
    'hours', 'hour', 'hrs', 'hr', 'horas', 'hora', 'today', 'hoy', 'this', 'that', 'please',
    // Common trade/work words so a trade description never accidentally matches a project name alone
    'electrical', 'plumbing', 'drywall', 'framing', 'roofing', 'painting', 'tiling', 'masonry',
    'concrete', 'rebar', 'wiring', 'hvac', 'carpentry', 'demolition', 'demo', 'landscaping',
    'cleaning', 'flooring', 'welding', 'insulation', 'siding', 'fencing', 'paving', 'grading',
    'excavation', 'pouring', 'slab', 'wall', 'roof', 'pipe', 'panel', 'trench', 'taping',
    'cleanup', 'repair', 'install', 'installation', 'maintenance', 'inspection', 'material',
    'materials', 'labor', 'crew', 'team', 'photo', 'photos', 'foto', 'fotos',
]);

function tokenizeForProjectMatch(input: string): string[] {
    // Collapse dotted acronyms like "R.V." / "R. V." -> "rv" before stripping punctuation
    const collapsedAcronyms = input.replace(/\b(?:[A-Za-z]\.\s*){2,}/g, (m) => m.replace(/[.\s]+/g, '') + ' ');
    return collapsedAcronyms
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
}

function editDistanceAtMostOne(a: string, b: string): boolean {
    if (a === b) return true;
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            i += 1;
            j += 1;
        } else {
            edits += 1;
            if (edits > 1) return false;
            if (a.length > b.length) i += 1;
            else if (b.length > a.length) j += 1;
            else {
                i += 1;
                j += 1;
            }
        }
    }
    if (i < a.length || j < b.length) edits += 1;
    return edits <= 1;
}

export function extractTicketDetailNote(
    text: string,
    projects: readonly CrewProjectInfo[] = [],
    matchedProjectOverride?: CrewProjectInfo | null,
): string {
    const matchedProject = matchedProjectOverride ?? matchProjectInText(text, projects);
    let working = normalizeNumberWords(text)
        .replace(/\bticket\s*#?\s*(?:number|no\.?|num)?\s*\d+\b/gi, ' ')
        .replace(/#\d+\b/g, ' ')
        .replace(/^\s*(?:here\s+are\s+|more\s+|some\s+)?(?:details?|info|information|update|notes?|detalles?|informaci[oó]n|actualizaci[oó]n|nota)\s*(?:on|for|about|de|en|para|sobre)?\s*[:,.\-—]*\s*/i, ' ')
        .replace(/\b(?:change|set|update|correct|edit|make\s+it|cambia|cambiar|pon|poner|actualiza|actualizar)\s+(?:hours?\s+|horas?\s+)?(?:to|a)\s+\d+(?:\.\d+)?(?:\s*(?:and\s+a\s+half|y\s+media|y\s+medio))?(?:\s*(?:hrs?|hours?|horas?|h)\b)?/gi, ' ')
        .replace(/(?<![#\w.\d+-])\d+(?:\.\d+)?\s*(?:and\s+a\s+half|y\s+media|y\s+medio)?\s*(?:hrs?|hours?|horas?|h)\b/gi, ' ')
        .replace(/\b(?:to|a)\s+\d+(?:\.\d+)?\s*$/i, ' ');

    for (const project of projects) {
        const names = [project.name, ...(project.aliases ?? [])].filter(Boolean);
        for (const name of names) {
            working = working.replace(new RegExp(`\\b${escapeRegExp(name)}\\b`, 'gi'), ' ');
        }
    }

    if (matchedProject) {
        const projTokens = new Set(tokenizeForProjectMatch([
            matchedProject.name,
            ...(matchedProject.aliases ?? []),
            matchedProject.address ?? '',
        ].join(' ')));
        working = working
            .replace(/\b(?:[A-Za-z]\.\s*){2,}/g, (m) => m.replace(/[.\s]+/g, '') + ' ')
            .replace(/\b(?:change|move|switch|add|assign|put|set|update|transfer|cambia|cambiar|mueve|mover|agrega|agregar|pon|poner|asigna|asignar|actualiza|actualizar)\b/gi, ' ')
            .replace(/\b(?:project|proyecto|site|sitio|obra|job|mall|house|home|place|el|la|los|las|centro|comercial|del|al)\b/gi, ' ');
        for (const tok of working.split(/\s+/)) {
            const cleanTok = tok.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (!cleanTok) continue;
            const matchesProjTok = projTokens.has(cleanTok)
                || (cleanTok.length >= 5 && [...projTokens].some((pt) => pt.length >= 5 && editDistanceAtMostOne(cleanTok, pt)));
            if (matchesProjTok) {
                working = working.replace(new RegExp(`\\b${escapeRegExp(cleanTok)}\\b`, 'gi'), ' ');
            }
        }
        // If this was a pure project-move phrasing (e.g. "change #21 to the Fresno place")
        // resolved via Jev, do not leak the leftover nickname words into the ticket's work summary.
        if (
            matchedProjectOverride
            && /^\s*(?:change|move|switch|put|add|assign|set|update|transfer|cambia|cambiar|mueve|mover|pon|poner|agrega|agregar)\b/i.test(text)
            && !/[,;\n]/.test(text)
        ) {
            return '';
        }
    }

    working = working
        .replace(/^[\s,.:;\-—]+|[\s,.:;\-—]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    const leftoverTokens = working.toLowerCase().split(/\s+/).filter(Boolean);
    const DETAIL_NOISE_STOPWORDS = new Set([
        'on', 'for', 'about', 'to', 'at', 'in', 'of', 'from', 'into', 'onto',
        'en', 'de', 'a', 'para', 'sobre', 'por', 'favor', 'please', 'actually',
        'the', 'a', 'an', 'this', 'that', 'it', 'my', 'el', 'la', 'los', 'las', 'del', 'al',
        'hours', 'hour', 'horas', 'hora', 'project', 'proyecto', 'site', 'sitio', 'obra', 'job',
    ]);
    if (leftoverTokens.length === 0 || leftoverTokens.every((t) => DETAIL_NOISE_STOPWORDS.has(t))) {
        return '';
    }
    return working;
}

export function extractWorkSummary(text: string, projects: readonly CrewProjectInfo[] = []): string {
    const trimmed = text.trim();
    if (!trimmed) return 'Site photo';

    let working = normalizeNumberWords(trimmed)
        .replace(/#\d+\b/g, ' ')
        .replace(/[,;]?\s*(?:still\s+)?(?:waiting\s+(?:on|for)|blocked\s+(?:by|on)|held\s+up\s+by|esperando)\s+[^,.;!?]+/gi, ' ')
        .replace(/\b(?:i\s+spent|we\s+spent|worked|logged|did)\s+\d+(?:\.\d+)?\s*(?:and\s+a\s+half\s+)?(?:hrs?|hours?|horas?|h)\b(?:\s+on\s+it)?/gi, ' ')
        .replace(/(?<![#\w.\d+-])\d+(?:\.\d+)?\s*(?:and\s+a\s+half\s+)?(?:hrs?|hours?|horas?|h)\b(?:\s+of\b)?/gi, ' ');

    for (const project of projects) {
        const names = [project.name, ...(project.aliases ?? [])].filter(Boolean);
        for (const name of names) {
            const pattern = new RegExp(`(?:^|\\s+)(?:on|at|in|for|en)\\s+${escapeRegExp(name)}\\b`, 'gi');
            working = working.replace(pattern, ' ');
        }
    }

    working = working
        .replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '')
        .replace(/^(?:of|on|for|de|en)\s+/i, '')
        .replace(/\s+(?:on|at|in|for|en)$/i, '')
        .replace(/\s+/g, ' ')
        .trim();

    if (!working) {
        let fallback = trimmed;
        for (const project of projects) {
            const pattern = new RegExp(`\\s+(?:at|on|in|en)\\s+${escapeRegExp(project.name)}\\b`, 'gi');
            fallback = fallback.replace(pattern, '');
        }
        fallback = fallback.replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '').trim();
        // Do not echo bare hours ("3.5 hours", "4h") as the work description; keep generic so Vision can enrich it.
        if (!fallback || /^\d+(?:\.\d+)?\s*(?:and\s+a\s+half\s+)?(?:hrs?|hours?|horas?|h)\b$/i.test(normalizeNumberWords(fallback))) {
            return 'Field work';
        }
        return fallback.charAt(0).toUpperCase() + fallback.slice(1);
    }

    return working.charAt(0).toUpperCase() + working.slice(1);
}

function formatHours(hours: number): string {
    return Number.isInteger(hours) ? String(hours) : hours.toFixed(2).replace(/0$/, '').replace(/\.0$/, '');
}

function langOf(pref?: string | null): 'en' | 'es' {
    return pref === 'es' ? 'es' : 'en';
}

function isSnoozeCommand(text: string): boolean {
    return /^(?:stop|busy|driving|ocupado|manejando)[.!]?\s*$/i.test(text.trim());
}

function isGreetingMessage(text: string): boolean {
    const clean = text.trim().toLowerCase().replace(/[!?.]+$/g, '');
    return NON_WORK_GREETINGS.has(clean);
}

const STANDALONE_VOICE_WORK_RE =
    /\b(?:drywall|electrical|electric|plumbing|framing|masonry|concrete|roofing|painting|paint|tiling|tile|trench|trenching|conduit|wire|wiring|panel|breaker|pipe|piping|rebar|gate|fence|fencing|yard|cleanup|clean\s+up|install(?:ed|ing)?|repair(?:ed|ing)?|fix(?:ed|ing)?|dig(?:ging)?|dug|pour(?:ed|ing)?|patch(?:ed|ing)?|hang(?:ing)?|hung|pull(?:ed|ing)?|rough[\s-]?in|roughing|demo(?:lition)?|sheetrock|grout|lumber|scaffolding|wall|floor|roof|door|window|tablaroca|el[eé]ctric[oa]|plomer[ií]a|concreto|pintura|pintando|zanja|cable(?:ado)?|puerta|cerca|techo|piso|limpieza|limpiando|instala(?:r|ndo|do)|repara(?:r|ndo|do)|arregla(?:r|ndo|do)|excava(?:r|ndo|do)|jalando|termin(?:amos|[eé]|ado)|trabaj(?:ando|amos|[eé]|o))\b/i;

function formatUnrecognizedVoiceReply(lang: 'en' | 'es', transcript: string): string {
    const clean = transcript.trim();
    if (!clean) {
        return lang === 'es'
            ? 'No pude escuchar bien tu nota de voz — intenta de nuevo o escribe tu reporte (ej. "4 horas de tablaroca en Westside").'
            : 'Couldn\'t hear your voice note clearly — please try again or type your update (e.g. "4 hours drywall at Westside").';
    }
    const snippet = clean.length > 90 ? `${clean.slice(0, 87)}...` : clean;
    return lang === 'es'
        ? `Escuché: "${snippet}" — no lo entendí como reporte de trabajo. Di p. ej. "4 horas de eléctrico en Westside", o "Mis horas".`
        : `I heard: "${snippet}" — didn't catch that as a work log. Say e.g. "4 hours electrical at Westside", or "My hours".`;
}

function formatNonWorkReply(lang: 'en' | 'es'): string {
    return lang === 'es'
        ? 'Recibí tu mensaje — no se creó ningún ticket. Para registrar trabajo, incluye tus horas, una foto o una actualización de avance (ej. "4 horas tablaroca en Westside").'
        : 'Got your message — no work ticket was created. To log work, include your hours, a photo, or a progress update (e.g., "4 hours drywall on Westside").';
}

function isLikelyFemaleName(firstName: string): boolean {
    const lower = firstName.toLowerCase();
    if (['ana', 'anna', 'maria', 'elena', 'sofia', 'lucia', 'carmen', 'laura', 'sara', 'rosa', 'paula'].includes(lower)) {
        return true;
    }
    return lower.endsWith('a') && !['luca', 'joshua', 'ezra'].includes(lower);
}

function formatOwnershipDenial(ownerName: string | null | undefined, ticketId: number, lang: 'en' | 'es'): string {
    const firstName = ownerName?.trim().split(/\s+/)[0] || (lang === 'es' ? 'el autor' : 'the ticket owner');
    if (lang === 'es') {
        return `Solo ${firstName} puede cambiar sus horas en #${ticketId}`;
    }
    const pronoun = ownerName ? (isLikelyFemaleName(firstName) ? 'her' : 'their') : 'their';
    return `Only ${firstName} can change ${pronoun} hours on #${ticketId}`;
}

function formatSealedDenial(lang: 'en' | 'es', ticketId: number): string {
    return lang === 'es'
        ? `El ticket #${ticketId} ya está con la oficina. Ellos pueden editarlo.`
        : `Ticket #${ticketId} is already with the office. They can edit it.`;
}

function formatMissingHoursPrompt(lang: 'en' | 'es', projectName: string | null, ticketId: number): string {
    const where = projectName ? `${projectName} #${ticketId}` : `#${ticketId}`;
    return lang === 'es'
        ? `¿Cuántas horas en ${where}?`
        : `How many hours on ${where}?`;
}

function formatMissingPhotoPrompt(lang: 'en' | 'es', ticket: { id: number; hours: number | null; projectName: string | null; summary: string }): string {
    const shown = ticket.hours !== null ? `${formatHours(ticket.hours)}h` : '';
    const where = ticket.projectName ? ` on ${ticket.projectName}` : '';
    return lang === 'es'
        ? `Registradas ${shown} (${ticket.summary}) en #${ticket.id}. Por favor envía una foto para completar el reporte.`
        : `Saved ${shown} (${ticket.summary})${where} on #${ticket.id}. Please send a photo to complete your work log.`;
}

function formatProjectSelectPrompt(
    lang: 'en' | 'es',
    summary: string,
    projects: readonly CrewProjectInfo[],
    unmatchedSiteName?: string | null,
): string {
    const list = projects.map((p, idx) => `${idx + 1}. ${p.name}`).join('\n');
    if (unmatchedSiteName) {
        return lang === 'es'
            ? `No veo "${unmatchedSiteName}" en tus obras activas. ¿De qué obra es "${summary}"?\n${list}\nResponde con el número o nombre del proyecto.`
            : `I don't see "${unmatchedSiteName}" in your active sites. Which site is "${summary}" for?\n${list}\nReply with the project number or name.`;
    }
    return lang === 'es'
        ? `Selecciona el proyecto para "${summary}":\n${list}\nResponde con el número o nombre del proyecto.`
        : `Select the project for "${summary}":\n${list}\nReply with the project number or name.`;
}

const NON_SITE_TAIL_WORDS = new Set([
    'the', 'el', 'la', 'los', 'las', 'un', 'una',
    'work', 'home', 'office', 'noon', 'lunch', 'night', 'morning', 'afternoon', 'all', 'today', 'yesterday',
    'slab', 'roof', 'floor', 'wall', 'walls', 'door', 'gate', 'panel', 'dock', 'yard', 'room', 'building',
    'north', 'south', 'east', 'west', 'front', 'back', 'rear', 'side', 'edge', 'corner', 'area', 'unit',
    'losa', 'techo', 'piso', 'pared', 'puerta', 'edificio', 'casa', 'trabajo', 'oficina', 'hoy', 'ayer',
    'norte', 'sur', 'este', 'oeste', 'sitio', 'obra', 'proyecto', 'project', 'site', 'job', 'jobsite',
    'conduit', 'rebar', 'electrical', 'plumbing', 'framing', 'drywall', 'concrete', 'paint', 'trench',
]);

/**
 * Extract an explicit project/site name mentioned in a work log (e.g. "at City Mall project",
 * "en el proyecto Oak Plaza", "at Westside site") so an unknown site is never silently filed
 * under a cached or sole default project.
 */
export function extractUnmatchedExplicitSiteMention(text: string): string | null {
    const cleaned = text.trim().replace(/[.!?,;:\s]+$/, '');
    if (!cleaned) return null;

    // Pattern 1a (high confidence): "<prep> (the/el/la)? (project/proyecto/obra/site/sitio) <Name>"
    const taggedBefore = cleaned.match(
        /\b(?:at|on|in|for|en|para)\s+(?:the\s+|el\s+|la\s+)?(?:project|proyecto|jobsite|site|sitio|obra)\s+([A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9&'.-]*(?:\s+[A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9&'.-]*){0,3})/i,
    );
    if (taggedBefore?.[1]) {
        const candidate = taggedBefore[1].trim().replace(/\s+(?:today|hoy|yesterday|ayer)$/i, '');
        const words = candidate.toLowerCase().split(/\s+/);
        if (words.some((w) => w.length >= 2 && !NON_SITE_TAIL_WORDS.has(w))) {
            return candidate;
        }
    }

    // Pattern 1b (high confidence): "<prep> (the/el/la)? <Name> (project/proyecto/site/sitio/obra/job)"
    const taggedAfter = cleaned.match(
        /\b(?:at|on|in|for|en|para)\s+(?:the\s+|el\s+|la\s+)?([A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9&'.-]*(?:\s+[A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9&'.-]*){0,3})\s+(?:project|proyecto|jobsite|site|sitio|obra|job)\b/i,
    );
    if (taggedAfter?.[1]) {
        const candidate = taggedAfter[1].trim();
        const words = candidate.toLowerCase().split(/\s+/);
        if (words.some((w) => w.length >= 2 && !NON_SITE_TAIL_WORDS.has(w))) {
            return candidate;
        }
    }

    // Pattern 2: "<at|en> <Capitalized Proper Noun(s)>" (e.g. "at City Mall", "en Oak Plaza")
    const proper = cleaned.match(
        /\b(?:at|en)\s+(?:the\s+|el\s+|la\s+)?([A-ZÀ-Ý][A-Za-zÀ-ÿ0-9'.-]*(?:\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9'.-]*){0,2})\b/,
    );
    if (proper?.[1]) {
        const candidate = proper[1].trim();
        const words = candidate.toLowerCase().split(/\s+/);
        if (
            words.length >= 1
            && words.every((w) => !NON_SITE_TAIL_WORDS.has(w))
            && !/^\d/.test(candidate)
        ) {
            return candidate;
        }
    }

    return null;
}

function formatCommittedWorkReply(lang: 'en' | 'es', ticket: CrewTicket): string {
    const where = ticket.projectName ? ` · ${ticket.projectName}` : '';
    const shown = ticket.hours !== null ? formatHours(ticket.hours) : '0';
    return lang === 'es'
        ? `Listo. ${shown}h en el ticket #${ticket.id}${where}. Responde UNDO para revertir.`
        : `Got it. ${shown}h on ticket #${ticket.id}${where}. Reply UNDO to revert.`;
}

function formatProgressReply(lang: 'en' | 'es', ticket: CrewTicket): string {
    const where = ticket.projectName ? ` on ${ticket.projectName}` : '';
    return lang === 'es'
        ? `Actualización registrada en #${ticket.id}${ticket.projectName ? ` · ${ticket.projectName}` : ''}.`
        : `Recorded progress update #${ticket.id}${where}.`;
}

export function matchProjectInText(text: string, projects: readonly CrewProjectInfo[]): CrewProjectInfo | null {
    if (!text.trim() || projects.length === 0) return null;
    const lower = text.toLowerCase();

    // Pass 1: Exact full project name or alias word-boundary match (prefer longest match).
    let exactBest: { proj: CrewProjectInfo; len: number } | null = null;
    for (const proj of projects) {
        const candidates = [proj.name, ...(proj.aliases ?? [])].filter(Boolean);
        for (const candidate of candidates) {
            const pattern = new RegExp(`\\b${escapeRegExp(candidate.toLowerCase())}\\b`, 'i');
            if (pattern.test(lower)) {
                if (!exactBest || candidate.length > exactBest.len) {
                    exactBest = { proj, len: candidate.length };
                }
            }
        }
    }
    if (exactBest) return exactBest.proj;

    // Pass 2: Unambiguous partial/token + 1-edit fuzzy match (e.g. "Westside project",
    // "wetside", "RV Home" -> "Westside Mall Expansion" / "RV Home project").
    // Never matches generic/trade stopwords alone and never guesses when two projects tie.
    const textTokens = tokenizeForProjectMatch(text);
    if (textTokens.length === 0) return null;
    const textHasProjectCue = textTokens.some((t) =>
        ['project', 'proyecto', 'site', 'sitio', 'obra', 'job', 'to', 'at', 'on', 'en', 'a'].includes(t),
    );

    const scored: Array<{ proj: CrewProjectInfo; score: number }> = [];
    for (const proj of projects) {
        const nameTokens = Array.from(new Set(tokenizeForProjectMatch([proj.name, ...(proj.aliases ?? [])].join(' '))));
        const distinctive = nameTokens.filter((t) => t.length >= 3 && !PROJECT_MATCH_STOPWORDS.has(t));
        const shortDistinctive = nameTokens.filter((t) => t.length === 2 && !PROJECT_MATCH_STOPWORDS.has(t));

        let distinctiveHits = 0;
        let fuzzyHits = 0;
        let overlapHits = 0;

        for (const pt of nameTokens) {
            if (textTokens.includes(pt)) {
                if (!['project', 'proyecto', 'site', 'sitio', 'obra', 'the', 'and', 'for', 'of', 'in', 'on', 'at', 'to'].includes(pt)) {
                    overlapHits += 1;
                }
            }
        }

        for (const dt of distinctive) {
            if (textTokens.includes(dt)) {
                distinctiveHits += 1;
            } else if (dt.length >= 5 && textTokens.some((tt) => tt.length >= 5 && !PROJECT_MATCH_STOPWORDS.has(tt) && editDistanceAtMostOne(tt, dt))) {
                fuzzyHits += 1;
            }
        }

        // Allow a 2-letter distinctive identifier (e.g., "rv" in "RV Home project") when paired
        // with another word from the project name (e.g. "rv home") or a project cue ("rv project").
        let shortHit = 0;
        for (const st of shortDistinctive) {
            if (textTokens.includes(st) && (overlapHits >= 2 || textHasProjectCue)) {
                shortHit += 1;
            }
        }

        const totalStrong = distinctiveHits * 3 + fuzzyHits * 2 + shortHit * 2;
        if (totalStrong > 0 || overlapHits >= 2) {
            scored.push({ proj, score: totalStrong * 10 + overlapHits });
        }
    }

    if (scored.length === 0) return null;
    scored.sort((a, b) => b.score - a.score);
    // Strict tie-break: if top 2 projects have the same score, do NOT guess.
    if (scored.length >= 2 && scored[0].score === scored[1].score) {
        return null;
    }
    return scored[0].proj;
}

function matchProjectSelectionReply(text: string, projects: readonly CrewProjectInfo[]): CrewProjectInfo | null {
    const clean = text.trim();
    if (!clean || projects.length === 0) return null;

    const indexMatch = clean.match(/^#?(\d+)\.?$/);
    if (indexMatch) {
        const idx = parseInt(indexMatch[1], 10) - 1;
        if (idx >= 0 && idx < projects.length) return projects[idx];
    }

    const lower = clean.toLowerCase();
    for (const proj of projects) {
        const candidates = [proj.name, ...(proj.aliases ?? []), proj.scopeRef];
        if (candidates.some((c) => c.toLowerCase() === lower)) return proj;
    }
    return matchProjectInText(clean, projects);
}

function asExpectation(value: JsonValue): ArmedExpectation | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const obj = value as Record<string, JsonValue>;
    if (obj.kind !== 'expectation' || typeof obj.targetTicketId !== 'number' || typeof obj.expiresAt !== 'string') {
        return null;
    }
    return obj as unknown as ArmedExpectation;
}

function asUndoAction(value: JsonValue): CrewUndoAction | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const obj = value as Record<string, JsonValue>;
    if (obj.kind === 'redo') return null;
    const ticketId = typeof obj.ticketId === 'number' ? obj.ticketId : (typeof obj.bucketId === 'number' ? obj.bucketId : null);
    if (ticketId === null || typeof obj.postEditRevision !== 'number' || typeof obj.expiresAt !== 'string') {
        return null;
    }
    return {
        ticketId,
        bucketId: ticketId,
        postEditRevision: obj.postEditRevision,
        previousHours: typeof obj.previousHours === 'number' ? obj.previousHours : null,
        previousMediaRefs: Array.isArray(obj.previousMediaRefs)
            ? obj.previousMediaRefs.filter((item): item is string => typeof item === 'string')
            : [],
        previousLifecycleState: (typeof obj.previousLifecycleState === 'string'
            ? obj.previousLifecycleState
            : 'ACTIVE_TODAY') as LifecycleState,
        ...(typeof obj.previousRawText === 'string' ? { previousRawText: obj.previousRawText } : {}),
        ...(typeof obj.previousSummary === 'string' ? { previousSummary: obj.previousSummary } : {}),
        expiresAt: obj.expiresAt,
    };
}

function asRedoAction(value: JsonValue): CrewRedoAction | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const obj = value as Record<string, JsonValue>;
    if (obj.kind !== 'redo' || typeof obj.ticketId !== 'number' || typeof obj.postUndoRevision !== 'number' || typeof obj.expiresAt !== 'string') {
        return null;
    }
    return {
        kind: 'redo',
        ticketId: obj.ticketId,
        postUndoRevision: obj.postUndoRevision,
        restoredHours: typeof obj.restoredHours === 'number' ? obj.restoredHours : null,
        restoredMediaRefs: Array.isArray(obj.restoredMediaRefs)
            ? obj.restoredMediaRefs.filter((item): item is string => typeof item === 'string')
            : [],
        restoredLifecycleState: (typeof obj.restoredLifecycleState === 'string'
            ? obj.restoredLifecycleState
            : 'ACTIVE_TODAY') as LifecycleState,
        ...(typeof obj.restoredRawText === 'string' ? { restoredRawText: obj.restoredRawText } : {}),
        ...(typeof obj.restoredSummary === 'string' ? { restoredSummary: obj.restoredSummary } : {}),
        ...(typeof obj.restoredScopeRef === 'string' || obj.restoredScopeRef === null ? { restoredScopeRef: obj.restoredScopeRef } : {}),
        ...(typeof obj.restoredProjectName === 'string' || obj.restoredProjectName === null ? { restoredProjectName: obj.restoredProjectName } : {}),
        expiresAt: obj.expiresAt,
    };
}

function findRedoAction(targets: readonly JsonValue[]): CrewRedoAction | null {
    for (let i = targets.length - 1; i >= 0; i -= 1) {
        const parsed = asRedoAction(targets[i]);
        if (parsed) return parsed;
    }
    return null;
}

function setRedoAction(targets: JsonValue[], redo: CrewRedoAction | null): JsonValue[] {
    const filtered = targets.filter((item) => asRedoAction(item) === null);
    return redo ? [...filtered, redo] : filtered;
}

function isResubmitCommand(text: string): boolean {
    const clean = text
        .trim()
        .toLowerCase()
        .replace(/[.!?]+$/g, '')
        .replace(/\bticket\s*#?\s*\d+\b/g, '')
        .replace(/#\d+\b/g, '')
        .replace(/\b(?:it|that|this|again|please|por\s+favor|el|la|este|eso|de\s+nuevo|otra\s+vez)\b/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return /^(?:submit|resubmit|re-submit|redo|restore|send|confirm|log|enviar|reenviar|re-enviar|rehacer|restaurar|confirmar)$/.test(clean);
}

// ============================================================================
// IN-MEMORY DOMAIN STORE (Fast deterministic simulation with FakeHarnessStorage)
// ============================================================================

export interface InMemoryCrewSeed {
    nodeId?: number;
    timeZone?: string;
    nextTicketId?: number;
    projects?: CrewProjectInfo[];
    members?: CrewMemberProfile[];
    tickets?: CrewTicket[];
}

export class InMemoryCrewDomainStore implements CrewDomainStore {
    private timeZones = new Map<number, string>();
    private projectsByNode = new Map<number, CrewProjectInfo[]>();
    private members = new Map<string, CrewMemberProfile>();
    private tickets = new Map<number, CrewTicket>();
    private timesheets = new Map<string, TimesheetEntry>();
    private nextId: number;

    constructor(seed: InMemoryCrewSeed = {}) {
        const nodeId = seed.nodeId ?? 1;
        this.nextId = seed.nextTicketId ?? 11;
        if (seed.timeZone) {
            this.timeZones.set(nodeId, seed.timeZone);
        }
        if (seed.projects) {
            this.projectsByNode.set(nodeId, seed.projects.map((p) => structuredClone(p)));
        }
        for (const member of seed.members ?? []) {
            this.members.set(`${member.nodeId}:${member.id}`, structuredClone(member));
        }
        for (const ticket of seed.tickets ?? []) {
            this.tickets.set(ticket.id, structuredClone(ticket));
            if (ticket.id >= this.nextId) {
                this.nextId = ticket.id + 1;
            }
            if (ticket.hours !== null && ticket.hours > 0 && ticket.scopeRef && ticket.lifecycleState === 'ACTIVE_TODAY') {
                this.timesheets.set(`${ticket.nodeId}:${ticket.id}`, {
                    ticketId: ticket.id,
                    memberId: ticket.ownerId,
                    nodeId: ticket.nodeId,
                    scopeRef: ticket.scopeRef,
                    localDate: ticket.effectiveDate,
                    hours: ticket.hours,
                    summary: ticket.summary,
                    mediaRefs: [...ticket.mediaRefs],
                });
            }
        }
    }

    setNextTicketId(id: number): void {
        this.nextId = id;
    }

    upsertMember(member: CrewMemberProfile): void {
        this.members.set(`${member.nodeId}:${member.id}`, structuredClone(member));
    }

    setProjects(nodeId: number, projects: CrewProjectInfo[]): void {
        this.projectsByNode.set(nodeId, projects.map((p) => structuredClone(p)));
    }

    setTimeZone(nodeId: number, timeZone: string): void {
        this.timeZones.set(nodeId, timeZone);
    }

    async getNodeTimeZone(nodeId: number): Promise<string> {
        return this.timeZones.get(nodeId) ?? 'UTC';
    }

    async listProjects(nodeId: number): Promise<CrewProjectInfo[]> {
        return structuredClone(this.projectsByNode.get(nodeId) ?? []);
    }

    async getMember(nodeId: number, memberId: number): Promise<CrewMemberProfile | null> {
        return structuredClone(this.members.get(`${nodeId}:${memberId}`) ?? null);
    }

    async updateMemberProjectCache(nodeId: number, memberId: number, scopeRef: string, confirmedAt: string): Promise<void> {
        const existing = this.members.get(`${nodeId}:${memberId}`);
        if (existing) {
            existing.lastConfirmedScopeRef = scopeRef;
            existing.projectConfirmedAt = confirmedAt;
        }
    }

    async getTicket(nodeId: number, ticketId: number): Promise<CrewTicket | null> {
        const ticket = this.tickets.get(ticketId);
        if (!ticket || ticket.nodeId !== nodeId) return null;
        return structuredClone(ticket);
    }

    async listMemberTickets(nodeId: number, memberId: number): Promise<CrewTicket[]> {
        return structuredClone(
            [...this.tickets.values()]
                .filter((t) => t.nodeId === nodeId && t.ownerId === memberId)
                .sort((a, b) => a.id - b.id),
        );
    }

    async listDraftingTickets(nodeId: number, memberId?: number): Promise<CrewTicket[]> {
        return structuredClone(
            [...this.tickets.values()]
                .filter((t) => t.nodeId === nodeId && t.lifecycleState === 'DRAFTING' && (memberId === undefined || t.ownerId === memberId))
                .sort((a, b) => a.id - b.id),
        );
    }

    async createTicket(draft: Omit<CrewTicket, 'id'>): Promise<CrewTicket> {
        const created: CrewTicket = { ...structuredClone(draft), id: this.nextId++ };
        this.tickets.set(created.id, structuredClone(created));
        return structuredClone(created);
    }

    async saveTicket(ticket: CrewTicket): Promise<void> {
        this.tickets.set(ticket.id, structuredClone(ticket));
    }

    async appendBurstMediaAtomic(ticket: CrewTicket, localDate: string): Promise<boolean> {
        const live = this.tickets.get(ticket.id);
        if (!live || live.nodeId !== ticket.nodeId) return false;
        if (!canAutoAppendMedia(live, localDate)) return false;
        live.mediaRefs = [...ticket.mediaRefs];
        live.audioRefs = [...ticket.audioRefs];
        live.messageSids = [...ticket.messageSids];
        live.updatedAt = ticket.updatedAt;
        return true;
    }

    async syncTimesheetForTicket(ticket: CrewTicket, retracted = false): Promise<void> {
        const key = `${ticket.nodeId}:${ticket.id}`;
        if (retracted || ticket.isProgressOnly || ticket.hours === null || ticket.hours <= 0 || !ticket.scopeRef || ticket.lifecycleState !== 'ACTIVE_TODAY') {
            this.timesheets.delete(key);
            return;
        }
        this.timesheets.set(key, {
            ticketId: ticket.id,
            memberId: ticket.ownerId,
            nodeId: ticket.nodeId,
            scopeRef: ticket.scopeRef,
            localDate: ticket.effectiveDate,
            hours: ticket.hours,
            summary: ticket.summary,
            mediaRefs: [...ticket.mediaRefs],
        });
    }

    async getTimesheet(nodeId: number, memberId: number, localDate: string): Promise<DailyTimesheet> {
        const entries = [...this.timesheets.values()]
            .filter((e) => e.nodeId === nodeId && e.memberId === memberId && e.localDate === localDate)
            .sort((a, b) => a.ticketId - b.ticketId)
            .map((e) => structuredClone(e));
        const totalHours = Math.round(entries.reduce((sum, e) => sum + e.hours, 0) * 100) / 100;
        return { memberId, nodeId, localDate, entries, totalHours };
    }
}

// ============================================================================
// POSTGRESQL DOMAIN STORE (0001_domain.sql: nodes, members, projects, buckets, txns)
// ============================================================================

interface BucketExtractedMeta {
    revision?: number;
    workflow?: WorkflowPin;
    effectiveDate?: string;
    isProgressOnly?: boolean;
    missingPhoto?: boolean;
    blocker?: BlockerSignal | null;
    readiness?: ReadinessSignal | null;
    [key: string]: unknown;
}

function parseJsonArray(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
        return [];
    }
}

function parseMeta(raw: string | null | undefined): BucketExtractedMeta {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as BucketExtractedMeta) : {};
    } catch {
        return {};
    }
}

export class PostgresCrewDomainStore implements CrewDomainStore {
    constructor(
        private readonly sql: Sql,
        private readonly defaults: { source?: string; fromPhone?: string } = {},
    ) {}

    async getNodeTimeZone(nodeId: number): Promise<string> {
        const rows = await this.sql`SELECT timezone FROM nodes WHERE id = ${nodeId} LIMIT 1`;
        return (rows[0]?.timezone as string) || 'UTC';
    }

    async listProjects(nodeId: number): Promise<CrewProjectInfo[]> {
        const [rows, coordinators] = await Promise.all([this.sql`
            SELECT id, name, aliases, address
            FROM projects
            WHERE node_id = ${nodeId} AND COALESCE(is_active, true) = true AND COALESCE(is_inbox, false) = false
            ORDER BY id ASC
        `, listConstructionProjectCoordinators(this.sql, nodeId)]);
        const coordinatorIds = new Map<string, number[]>();
        for (const coordinator of coordinators) {
            const ids = coordinatorIds.get(coordinator.scope_ref) ?? [];
            ids.push(coordinator.coordinator_id);
            coordinatorIds.set(coordinator.scope_ref, ids);
        }
        return rows.map((row) => {
            let aliases: string[] = [];
            if (typeof row.aliases === 'string' && row.aliases.trim()) {
                const raw = row.aliases.trim();
                if (raw.startsWith('[')) {
                    try {
                        const parsed = JSON.parse(raw);
                        if (Array.isArray(parsed)) aliases = parsed.map((a) => String(a).trim()).filter(Boolean);
                    } catch {
                        aliases = raw.split(',').map((a: string) => a.trim()).filter(Boolean);
                    }
                } else {
                    aliases = raw.split(',').map((a: string) => a.trim()).filter(Boolean);
                }
            }
            return {
                scopeRef: String(row.id),
                projectId: Number(row.id),
                name: String(row.name),
                address: typeof row.address === 'string' && row.address.trim() ? row.address.trim() : null,
                coordinatorIds: coordinatorIds.get(String(row.id)) ?? [],
                aliases,
            };
        });
    }

    async getMember(nodeId: number, memberId: number): Promise<CrewMemberProfile | null> {
        const rows = await this.sql`
            SELECT m.id, m.company_id, m.full_name, m.phone_number, m.role, m.member_kind, m.language_preference,
                   m.last_confirmed_project_id,
                   CASE
                       WHEN m.project_confirmed_at IS NULL THEN NULL
                       WHEN pg_typeof(m.project_confirmed_at) = 'timestamp without time zone'::regtype
                           THEN (m.project_confirmed_at AT TIME ZONE 'UTC')
                       ELSE m.project_confirmed_at
                   END AS project_confirmed_at,
                   ARRAY(SELECT p.id FROM projects p WHERE p.foreman_id = m.id AND p.node_id = m.company_id
                       AND p.is_active AND NOT p.is_inbox) AS managed_sites
            FROM members m
            WHERE m.id = ${memberId} AND m.company_id = ${nodeId}
            LIMIT 1
        `;
        const row = rows[0];
        if (!row) return null;
        return {
            id: Number(row.id),
            nodeId: Number(row.company_id),
            name: (row.full_name as string) || `Member #${row.id}`,
            role: (row.member_kind as string) || (row.role as string) || 'worker',
            language: langOf(row.language_preference as string | null),
            phone: (row.phone_number as string) || undefined,
            assignedScopeRefs: row.member_kind === 'foreman' ? row.managed_sites?.map(String) : undefined,
            lastConfirmedScopeRef: row.last_confirmed_project_id != null ? String(row.last_confirmed_project_id) : null,
            projectConfirmedAt: row.project_confirmed_at ? new Date(row.project_confirmed_at as string | Date).toISOString() : null,
        };
    }

    async updateMemberProjectCache(nodeId: number, memberId: number, scopeRef: string, confirmedAt: string): Promise<void> {
        const projectId = /^\d+$/.test(scopeRef) ? Number(scopeRef) : null;
        if (projectId === null) return;
        await this.sql`
            UPDATE members
            SET last_confirmed_project_id = ${projectId},
                project_confirmed_at = ${new Date(confirmedAt)},
                last_inbound_at = GREATEST(last_inbound_at, ${new Date(confirmedAt)})
            WHERE id = ${memberId} AND company_id = ${nodeId}
        `;
    }

    private rowToTicket(row: Record<string, unknown>, defaultTimeZone = 'UTC'): CrewTicket {
        const meta = parseMeta(row.extracted_data as string | null);
        const rawCreatedAt = row.created_at_utc ?? row.created_at;
        const rawUpdatedAt = row.updated_at_utc ?? row.updated_at;
        const createdAtDate = rawCreatedAt ? new Date(rawCreatedAt as string | Date) : new Date();
        const updatedAtDate = rawUpdatedAt ? new Date(rawUpdatedAt as string | Date) : createdAtDate;
        const lifecycleState = (row.lifecycle_state as LifecycleState | null)
            ?? lifecycleFromStatus(row.status as string | null)
            ?? 'DRAFTING';
        const hoursVal = row.hours != null ? Number(row.hours) : null;
        const projectId = row.project_id != null ? Number(row.project_id) : null;
        const defaultCommittedRev = lifecycleState === 'ACTIVE_TODAY' || lifecycleState === 'SEALED' ? 1 : 0;

        return {
            id: Number(row.id),
            nodeId: Number(row.node_id),
            ownerId: Number(row.member_id),
            scopeRef: projectId !== null ? String(projectId) : null,
            projectName: (row.project_name as string | null) ?? (row.project_name_raw as string | null) ?? null,
            lifecycleState,
            revision: typeof meta.revision === 'number' ? meta.revision : defaultCommittedRev,
            workflow: meta.workflow ?? { template: 'work_log', revision: 1 },
            summary: (row.summary as string) || (row.raw_text as string) || 'Work',
            rawText: (row.raw_text as string) || '',
            hours: hoursVal !== null && Number.isFinite(hoursVal) ? hoursVal : null,
            mediaRefs: parseJsonArray(row.image_urls as string | null),
            audioRefs: parseJsonArray(row.audio_urls as string | null),
            messageSids: parseJsonArray(row.message_sids as string | null),
            effectiveDate: meta.effectiveDate ?? zonedDayBounds(defaultTimeZone, createdAtDate).label,
            isProgressOnly: Boolean(meta.isProgressOnly),
            missingPhoto: Boolean(meta.missingPhoto),
            blocker: meta.blocker ?? null,
            readiness: meta.readiness ?? null,
            reviewedAt: row.reviewed_at ? new Date(row.reviewed_at as string | Date).toISOString() : null,
            isFlagged: Boolean(row.is_flagged),
            flagType: (row.flag_type as string | null) ?? null,
            flagReason: (row.flag_reason as string | null) ?? null,
            status: (row.status as string | null) ?? null,
            createdAt: createdAtDate.toISOString(),
            updatedAt: updatedAtDate.toISOString(),
        };
    }

    async getTicket(nodeId: number, ticketId: number): Promise<CrewTicket | null> {
        const tz = await this.getNodeTimeZone(nodeId);
        const rows = await this.sql`
            SELECT b.*, p.name AS project_name,
                   CASE
                       WHEN pg_typeof(b.created_at) = 'timestamp without time zone'::regtype
                           THEN (b.created_at AT TIME ZONE 'UTC')
                       ELSE b.created_at
                   END AS created_at_utc,
                   CASE
                       WHEN pg_typeof(b.updated_at) = 'timestamp without time zone'::regtype
                           THEN (b.updated_at AT TIME ZONE 'UTC')
                       ELSE b.updated_at
                   END AS updated_at_utc
            FROM buckets b
            LEFT JOIN projects p ON p.id = b.project_id
            WHERE b.id = ${ticketId} AND b.node_id = ${nodeId}
            LIMIT 1
        `;
        return rows[0] ? this.rowToTicket(rows[0] as Record<string, unknown>, tz) : null;
    }

    async listMemberTickets(nodeId: number, memberId: number): Promise<CrewTicket[]> {
        const tz = await this.getNodeTimeZone(nodeId);
        const rows = await this.sql`
            SELECT b.*, p.name AS project_name,
                   CASE
                       WHEN pg_typeof(b.created_at) = 'timestamp without time zone'::regtype
                           THEN (b.created_at AT TIME ZONE 'UTC')
                       ELSE b.created_at
                   END AS created_at_utc,
                   CASE
                       WHEN pg_typeof(b.updated_at) = 'timestamp without time zone'::regtype
                           THEN (b.updated_at AT TIME ZONE 'UTC')
                       ELSE b.updated_at
                   END AS updated_at_utc
            FROM buckets b
            LEFT JOIN projects p ON p.id = b.project_id
            WHERE b.node_id = ${nodeId} AND b.member_id = ${memberId}
            ORDER BY b.id ASC
        `;
        return rows.map((r) => this.rowToTicket(r as Record<string, unknown>, tz));
    }

    async listDraftingTickets(nodeId: number, memberId?: number): Promise<CrewTicket[]> {
        const tz = await this.getNodeTimeZone(nodeId);
        const rows = memberId !== undefined
            ? await this.sql`
                SELECT b.*, p.name AS project_name,
                       CASE
                           WHEN pg_typeof(b.created_at) = 'timestamp without time zone'::regtype
                               THEN (b.created_at AT TIME ZONE 'UTC')
                           ELSE b.created_at
                       END AS created_at_utc,
                       CASE
                           WHEN pg_typeof(b.updated_at) = 'timestamp without time zone'::regtype
                               THEN (b.updated_at AT TIME ZONE 'UTC')
                           ELSE b.updated_at
                       END AS updated_at_utc
                FROM buckets b
                LEFT JOIN projects p ON p.id = b.project_id
                WHERE b.node_id = ${nodeId} AND b.member_id = ${memberId} AND b.lifecycle_state = 'DRAFTING'
                ORDER BY b.id ASC
            `
            : await this.sql`
                SELECT b.*, p.name AS project_name,
                       CASE
                           WHEN pg_typeof(b.created_at) = 'timestamp without time zone'::regtype
                               THEN (b.created_at AT TIME ZONE 'UTC')
                           ELSE b.created_at
                       END AS created_at_utc,
                       CASE
                           WHEN pg_typeof(b.updated_at) = 'timestamp without time zone'::regtype
                               THEN (b.updated_at AT TIME ZONE 'UTC')
                           ELSE b.updated_at
                       END AS updated_at_utc
                FROM buckets b
                LEFT JOIN projects p ON p.id = b.project_id
                WHERE b.node_id = ${nodeId} AND b.lifecycle_state = 'DRAFTING'
                ORDER BY b.id ASC
            `;
        return rows.map((r) => this.rowToTicket(r as Record<string, unknown>, tz));
    }

    private serializeMeta(existingRaw: string | null | undefined, ticket: Omit<CrewTicket, 'id'> | CrewTicket): string {
        const base = parseMeta(existingRaw);
        const merged: BucketExtractedMeta = {
            ...base,
            revision: ticket.revision,
            workflow: ticket.workflow,
            effectiveDate: ticket.effectiveDate,
            isProgressOnly: ticket.isProgressOnly,
            missingPhoto: ticket.missingPhoto,
            blocker: ticket.blocker,
            readiness: ticket.readiness,
        };
        return JSON.stringify(merged);
    }

    async createTicket(draft: Omit<CrewTicket, 'id'>): Promise<CrewTicket> {
        const projectId = draft.scopeRef && /^\d+$/.test(draft.scopeRef) ? Number(draft.scopeRef) : null;
        const member = await this.getMember(draft.nodeId, draft.ownerId);
        const fromPhone = member?.phone ?? this.defaults.fromPhone ?? 'unknown';
        const source = this.defaults.source ?? 'whatsapp';
        const metaJson = this.serializeMeta(null, draft);
        const rows = await this.sql`
            INSERT INTO buckets (
                member_id, node_id, project_id, project_name_raw, source, from_phone,
                raw_text, summary, hours, image_urls, audio_urls, message_sids,
                status, lifecycle_state, extracted_data, wa_received_timestamp, created_at, updated_at
            )
            VALUES (
                ${draft.ownerId}, ${draft.nodeId}, ${projectId}, ${draft.projectName}, ${source}, ${fromPhone},
                ${draft.rawText}, ${draft.summary}, ${draft.hours},
                ${JSON.stringify(draft.mediaRefs)}, ${JSON.stringify(draft.audioRefs)}, ${JSON.stringify(draft.messageSids)},
                ${bucketStatusFor(draft.lifecycleState)}, ${draft.lifecycleState}, ${metaJson},
                ${new Date(draft.createdAt)}, ${new Date(draft.createdAt)}, ${new Date(draft.updatedAt)}
            )
            RETURNING id
        `;
        const ticketId = Number(rows[0].id);
        if (projectId !== null) {
            await applyLocationCarryForwardOnBucket(this.sql, {
                nodeId: draft.nodeId,
                memberId: draft.ownerId,
                bucketId: ticketId,
                projectId,
                localDate: draft.effectiveDate,
            });
        }
        return { ...structuredClone(draft), id: ticketId };
    }

    async saveTicket(ticket: CrewTicket): Promise<void> {
        const existing = await this.sql`SELECT extracted_data FROM buckets WHERE id = ${ticket.id} LIMIT 1`;
        const metaJson = this.serializeMeta(existing[0]?.extracted_data as string | undefined, ticket);
        const projectId = ticket.scopeRef && /^\d+$/.test(ticket.scopeRef) ? Number(ticket.scopeRef) : null;
        const nextStatus = ticket.status === 'rejected' || ticket.status === 'cancelled'
            ? ticket.status
            : bucketStatusFor(ticket.lifecycleState);
        await this.sql`
            UPDATE buckets
            SET project_id = ${projectId},
                project_name_raw = ${ticket.projectName},
                raw_text = ${ticket.rawText},
                summary = ${ticket.summary},
                hours = ${ticket.hours},
                image_urls = ${JSON.stringify(ticket.mediaRefs)},
                audio_urls = ${JSON.stringify(ticket.audioRefs)},
                message_sids = ${JSON.stringify(ticket.messageSids)},
                status = ${nextStatus},
                lifecycle_state = ${ticket.lifecycleState},
                is_flagged = ${ticket.isFlagged !== undefined ? ticket.isFlagged : this.sql`is_flagged`},
                flag_type = ${ticket.flagType !== undefined ? ticket.flagType : this.sql`flag_type`},
                flag_reason = ${ticket.flagReason !== undefined ? ticket.flagReason : this.sql`flag_reason`},
                extracted_data = ${metaJson},
                updated_at = ${new Date(ticket.updatedAt)}
            WHERE id = ${ticket.id} AND node_id = ${ticket.nodeId}
        `;
    }

    async appendBurstMediaAtomic(ticket: CrewTicket, _localDate: string): Promise<boolean> {
        // Lock-free optimistic concurrency (CAS): under PostgreSQL READ COMMITTED, if a manager
        // concurrently approved, flagged, or rejected the ticket 1 ms earlier, Postgres re-evaluates
        // this WHERE predicate on the committed row, updates 0 rows, and we cleanly fall back to a new draft.
        const rows = await this.sql<{ id: number }[]>`
            UPDATE buckets
            SET image_urls = ${JSON.stringify(ticket.mediaRefs)},
                audio_urls = ${JSON.stringify(ticket.audioRefs)},
                message_sids = ${JSON.stringify(ticket.messageSids)},
                updated_at = ${new Date(ticket.updatedAt)}
            WHERE id = ${ticket.id}
              AND node_id = ${ticket.nodeId}
              AND reviewed_at IS NULL
              AND COALESCE(is_flagged, false) = false
              AND lifecycle_state IN ('DRAFTING', 'PENDING_HOURS', 'PENDING_PROJECT', 'ACTIVE_TODAY')
              AND COALESCE(status, 'pending_processing') NOT IN ('rejected', 'cancelled', 'closed', 'pending_review', 'flagged')
            RETURNING id
        `;
        return rows.length === 1;
    }

    async syncTimesheetForTicket(ticket: CrewTicket, retracted = false): Promise<void> {
        if (retracted || ticket.isProgressOnly || ticket.hours === null || ticket.hours <= 0 || ticket.lifecycleState !== 'ACTIVE_TODAY') {
            await this.sql`DELETE FROM txns WHERE bucket_id = ${ticket.id}`;
            return;
        }
        const projectId = ticket.scopeRef && /^\d+$/.test(ticket.scopeRef) ? Number(ticket.scopeRef) : null;
        const job = `${ticket.summary} - ${ticket.hours}h`;
        const labor = `${ticket.summary} for ${ticket.hours}h`;
        const evidence = JSON.stringify(ticket.mediaRefs);
        const existing = await this.sql`SELECT id FROM txns WHERE bucket_id = ${ticket.id} LIMIT 1`;
        if (existing.length > 0) {
            await this.sql`
                UPDATE txns
                SET project_id = ${projectId},
                    job = ${job},
                    scope_description = ${ticket.summary},
                    labor = ${labor},
                    evidence = ${evidence},
                    time = ${ticket.hours},
                    status = 'COMPLETED'
                WHERE bucket_id = ${ticket.id}
            `;
        } else {
            await this.sql`
                INSERT INTO txns (
                    bucket_id, company_id, user_id, project_id, job, evidence,
                    scope_description, labor, time, potential_change, status, created_at
                )
                VALUES (
                    ${ticket.id}, ${ticket.nodeId}, ${ticket.ownerId}, ${projectId}, ${job}, ${evidence},
                    ${ticket.summary}, ${labor}, ${ticket.hours}, false, 'COMPLETED', ${new Date(ticket.updatedAt)}
                )
            `;
        }
    }

    async getTimesheet(nodeId: number, memberId: number, localDate: string): Promise<DailyTimesheet> {
        const tz = await this.getNodeTimeZone(nodeId);
        const rows = await this.sql`
            SELECT t.bucket_id, t.project_id, t.scope_description, t.time, t.evidence,
                   b.extracted_data, b.created_at
            FROM txns t
            INNER JOIN buckets b ON b.id = t.bucket_id
            WHERE t.company_id = ${nodeId} AND t.user_id = ${memberId} AND t.time IS NOT NULL AND t.time > 0
            ORDER BY t.bucket_id ASC
        `;
        const entries: TimesheetEntry[] = [];
        for (const row of rows) {
            const meta = parseMeta(row.extracted_data as string | null);
            const effDate = meta.effectiveDate
                ?? zonedDayBounds(tz, row.created_at ? new Date(row.created_at as string | Date) : new Date()).label;
            if (effDate !== localDate) continue;
            entries.push({
                ticketId: Number(row.bucket_id),
                memberId,
                nodeId,
                scopeRef: row.project_id != null ? String(row.project_id) : '',
                localDate,
                hours: Number(row.time),
                summary: (row.scope_description as string) || 'Work',
                mediaRefs: parseJsonArray(row.evidence as string | null),
            });
        }
        const totalHours = Math.round(entries.reduce((sum, e) => sum + e.hours, 0) * 100) / 100;
        return { memberId, nodeId, localDate, entries, totalHours };
    }
}

// ============================================================================
// CORE CREW COORDINATOR ENGINE (M0/M1 HarnessStorage + CrewDomainStore)
// ============================================================================

export interface CrewTurnInput {
    tryBareRelayReply?: () => Promise<CrewTurnResult | null>;
    resolveActiveTicketRelay?: () => Promise<{ ticketId: number; question: string } | null>;
    nodeId?: number;
    actor: CrewMemberProfile;
    text?: string;
    mediaRefs?: string[];
    audioRefs?: string[];
    messageSid?: string | null;
    source?: SourceRef;
    receipt?: InboundReceipt;
    replyToProviderId?: string;
    correlationKey?: string;
    /** Optional Jev System 1 verdict confirming bare text is a field work report. */
    workLogVerified?: boolean;
    /** Pre-loaded node timezone from caller to avoid re-querying inside the same turn. */
    prefetchedTimeZone?: string | null;
    /** When true, `actor` already carries authoritative DB fields from the same turn. */
    skipMemberRefetch?: boolean;
    now?: Date | string;
}

export interface ExplicitTicketUpdateInfo {
    ticketId: number;
    detailNote: string | null;
    addedMediaCount: number;
    hoursLockedNote: { requestedHours: number; currentHours: number | null } | null;
    foremanSummary: string;
}

export interface CrewTurnResult {
    handled: boolean;
    duplicate?: boolean;
    reply: string;
    ticketId?: number;
    revision?: number;
    lifecycleState?: LifecycleState;
    verdict?: CrewPolicyVerdict;
    evidence?: EvidenceEvent | null;
    explicitTicketUpdate?: ExplicitTicketUpdateInfo;
    /** True when the turn was classified as non-work chatter so callers can route to Tier 2 smart chat. */
    nonWorkChatter?: boolean;
}

export interface CloseBurstInput {
    nodeId: number;
    actorId?: number;
    ticketId?: number;
    now?: Date | string;
    onlyExpired?: boolean;
}

export interface ClosedBurstItem {
    ticketId: number;
    lifecycleState: LifecycleState;
    prompt: string | null;
    intent: OutboundIntent | null;
}

export type ProjectJevMatcher = (input: {
    nodeId: number;
    text: string;
    language: 'en' | 'es';
    projects: readonly CrewProjectInfo[];
}) => Promise<CrewProjectInfo | null>;

export class CrewCoordinator {
    private readonly storage: HarnessStorage;
    readonly domain: CrewDomainStore;
    private config: ConstructionConfig;
    private readonly autoReconcile: boolean;
    private readonly resolveProjectWithJev?: ProjectJevMatcher;

    constructor(deps: {
        storage: HarnessStorage;
        autoReconcile?: boolean;
        domain: CrewDomainStore;
        config?: ConstructionConfig;
        resolveProjectWithJev?: ProjectJevMatcher;
    }) {
        this.storage = deps.storage;
        this.domain = deps.domain;
        this.config = deps.config ?? DEFAULT_CONSTRUCTION_CONFIG;
        this.autoReconcile = deps.autoReconcile !== false;
        this.resolveProjectWithJev = deps.resolveProjectWithJev;
    }

    private async resolveProjectMention(
        nodeId: number,
        text: string,
        language: 'en' | 'es',
        projects: readonly CrewProjectInfo[],
        mode: 'picker' | 'move' | 'work_log',
    ): Promise<CrewProjectInfo | null> {
        if (!text.trim() || projects.length === 0) return null;

        // System 0 first: 0ms, $0 deterministic exact/alias/token/1-edit matcher
        const deterministic = mode === 'picker'
            ? matchProjectSelectionReply(text, projects)
            : matchProjectInText(text, projects);
        if (deterministic) return deterministic;

        // System 1 Jev fallback: only when System 0 misses and message plausibly names a project
        if (!this.resolveProjectWithJev || projects.length === 0) return null;
        if (mode === 'work_log') {
            const hasLocationCue = /\b(?:at|on|in|for|to|from|en|para|del|al|project|proyecto|site|sitio|obra|job)\b/i.test(text);
            if (!hasLocationCue) return null;
        }
        return this.resolveProjectWithJev({ nodeId, text, language, projects });
    }

    private async reconcileEvidenceIfNeeded(
        evidence: EvidenceEvent | null | undefined,
        projects: readonly CrewProjectInfo[],
        nowIso: string,
        timeZone: string,
    ): Promise<void> {
        if (!this.autoReconcile || !evidence?.scopeRef) return;
        const pack = getDomainPack(evidence.packId);
        if (!pack.onEvidence) return;
        await pack.onEvidence({
            storage: this.storage,
            evidence,
            projects,
            nowIso,
            options: {
                config: this.config,
                timeZone,
                source: evidence.source,
            },
        });
    }

    setConfig(config: ConstructionConfig): void {
        this.config = constructionConfig.parse(config);
    }

    async getTimesheet(nodeId: number, memberId: number, localDate: string): Promise<DailyTimesheet> {
        return this.domain.getTimesheet(nodeId, memberId, localDate);
    }

    async getTicket(nodeId: number, ticketId: number): Promise<CrewTicket | null> {
        return this.domain.getTicket(nodeId, ticketId);
    }

    /**
     * Shared PENDING_PROJECT -> ACTIVE_TODAY / PENDING_HOURS / MEDIA transition used by
     * BOTH WhatsApp project-picker replies and the web GPS site-check picker (`POST /api/loc/:token`).
     */
    async resolvePendingProjectSelection(params: {
        nodeId: number;
        actor: CrewMemberProfile;
        ticketId: number;
        scopeRef: string;
        projectName: string;
        source: SourceRef;
        correlationKey?: string;
        now?: Date | string;
    }): Promise<
        | { resolved: false; reason: 'not_found' | 'not_owner' | 'already_resolved'; ticket: CrewTicket | null }
        | { resolved: true; result: CrewTurnResult; ticket: CrewTicket }
    > {
        const now = params.now instanceof Date ? params.now : (params.now ? new Date(params.now) : new Date());
        const nowIso = now.toISOString();
        const timeZone = await this.domain.getNodeTimeZone(params.nodeId);
        const localDate = zonedDayBounds(timeZone, now).label;
        const lang = langOf(params.actor.language);
        const projects = await this.domain.listProjects(params.nodeId);

        const ticket = await this.domain.getTicket(params.nodeId, params.ticketId);
        if (!ticket) return { resolved: false, reason: 'not_found', ticket: null };
        if (ticket.ownerId !== params.actor.id) return { resolved: false, reason: 'not_owner', ticket };
        if (ticket.lifecycleState !== 'PENDING_PROJECT') {
            return { resolved: false, reason: 'already_resolved', ticket };
        }

        const sessionHolder = await this.loadOrCreateSession(params.nodeId, params.actor.id, localDate, now);

        ticket.scopeRef = params.scopeRef;
        ticket.projectName = params.projectName;
        ticket.updatedAt = nowIso;
        await this.domain.updateMemberProjectCache(params.nodeId, params.actor.id, params.scopeRef, nowIso);

        if (ticket.isProgressOnly || (ticket.hours !== null && !ticket.missingPhoto)) {
            ticket.lifecycleState = 'ACTIVE_TODAY';
            ticket.revision += 1;
            await this.domain.saveTicket(ticket);
            await this.domain.syncTimesheetForTicket(ticket);

            await this.commitSession(sessionHolder, (s) => {
                s.pendingTurn = null;
                s.shiftReconciled = false;
                if (!ticket.isProgressOnly) {
                    s.lastUndoableAction = {
                        ticketId: ticket.id,
                        bucketId: ticket.id,
                        postEditRevision: ticket.revision,
                        previousHours: null,
                        previousMediaRefs: [...ticket.mediaRefs],
                        previousLifecycleState: 'PENDING_PROJECT',
                        expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS).toISOString(),
                    } satisfies CrewUndoAction;
                }
            });

            const evidence = this.buildEvidenceEvent(ticket, params.source, params.actor.id, nowIso, params.correlationKey);
            await this.storage.appendEvidence(evidence);
            await this.reconcileEvidenceIfNeeded(evidence, projects, nowIso, timeZone);

            return {
                resolved: true,
                ticket,
                result: {
                    handled: true,
                    ticketId: ticket.id,
                    revision: ticket.revision,
                    lifecycleState: ticket.lifecycleState,
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    evidence,
                    reply: ticket.isProgressOnly
                        ? formatProgressReply(lang, ticket)
                        : formatCommittedWorkReply(lang, ticket),
                },
            };
        }

        if (ticket.hours === null) {
            ticket.lifecycleState = 'PENDING_HOURS';
            await this.domain.saveTicket(ticket);
            await this.commitSession(sessionHolder, (s) => {
                s.pendingTurn = {
                    kind: 'expectation',
                    expecting: 'HOURS',
                    targetTicketId: ticket.id,
                    targetRevision: ticket.revision,
                    scopeKind: 'project',
                    scopeRef: params.scopeRef,
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                } satisfies ArmedExpectation;
            });
            return {
                resolved: true,
                ticket,
                result: {
                    handled: true,
                    ticketId: ticket.id,
                    revision: ticket.revision,
                    lifecycleState: 'PENDING_HOURS',
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    reply: formatMissingHoursPrompt(lang, params.projectName, ticket.id),
                },
            };
        }

        await this.domain.saveTicket(ticket);
        await this.commitSession(sessionHolder, (s) => {
            s.pendingTurn = {
                kind: 'expectation',
                expecting: 'MEDIA',
                targetTicketId: ticket.id,
                targetRevision: ticket.revision,
                scopeKind: 'project',
                scopeRef: params.scopeRef,
                expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
            } satisfies ArmedExpectation;
        });
        return {
            resolved: true,
            ticket,
            result: {
                handled: true,
                ticketId: ticket.id,
                revision: ticket.revision,
                lifecycleState: ticket.lifecycleState,
                verdict: { decision: 'ALLOW_FREEFORM' },
                reply: formatMissingPhotoPrompt(lang, ticket),
            },
        };
    }

    private async loadOrCreateSession(
        nodeId: number,
        memberId: number,
        localDate: string,
        now: Date,
    ): Promise<{ session: ActorSession; expectedRevision: number | null }> {
        const key: ActorSessionKey = { nodeId, packId: 'construction', memberId, sessionDate: localDate };
        const existing = await this.storage.getSession(key);
        if (existing) {
            return { session: existing, expectedRevision: existing.revision };
        }

        // Carry across local midnight any unexpired pendingTurn or lastUndoableAction.
        const prevDate = addDaysToDateLabel(localDate, -1);
        const prevSession = await this.storage.getSession({
            nodeId, packId: 'construction', memberId, sessionDate: prevDate,
        });

        let carriedPending: JsonValue = null;
        let carriedUndo: JsonValue = null;
        if (prevSession) {
            const exp = asExpectation(prevSession.pendingTurn);
            if (exp && Date.parse(exp.expiresAt) > now.getTime()) {
                carriedPending = prevSession.pendingTurn;
            }
            const undo = asUndoAction(prevSession.lastUndoableAction);
            if (undo && Date.parse(undo.expiresAt) > now.getTime()) {
                carriedUndo = prevSession.lastUndoableAction;
            }
        }

        return {
            session: {
                ...key,
                revision: 0,
                context: null,
                pendingTurn: carriedPending,
                lastUndoableAction: carriedUndo,
                recentTurns: [],
                recentTargets: [],
                nudgeCount: 0,
                lastNudgeAt: null,
                snoozeNudgesUntil: null,
                shiftReconciled: false,
            },
            expectedRevision: null,
        };
    }

    private async commitSession(
        current: { session: ActorSession; expectedRevision: number | null },
        mutate: (draft: ActorSession) => void,
    ): Promise<ActorSession> {
        const next = structuredClone(current.session);
        mutate(next);
        next.revision = (current.expectedRevision ?? 0) + 1;
        const saved = await this.storage.saveSession(next, current.expectedRevision);
        if (!saved) {
            throw new Error(`Concurrent session modification for member #${next.memberId}`);
        }
        current.session = next;
        current.expectedRevision = next.revision;
        return next;
    }

    private async resolveGoalAssignedScopes(
        nodeId: number,
        memberId: number,
        projects: readonly CrewProjectInfo[],
    ): Promise<string[]> {
        const matched = new Set<string>();
        for (const proj of projects) {
            const coordinatorIds = proj.coordinatorIds ?? (proj.coordinatorId === undefined ? [] : [proj.coordinatorId]);
            for (const coordinatorId of coordinatorIds) {
                const goals = await this.storage.listGoals({
                    nodeId, packId: 'construction', coordinatorId, scopeKind: 'project', scopeRef: proj.scopeRef,
                });
                if (goals.some(goal => goal.status !== 'cancelled' && (
                    goal.ownerId === memberId || goal.participants.some(p => p.memberId === memberId)
                ))) {
                    matched.add(proj.scopeRef);
                    break;
                }
            }
        }
        return [...matched];
    }

    private async resolveActorScope(
        nodeId: number,
        actor: CrewMemberProfile,
        text: string,
        projects: readonly CrewProjectInfo[],
        now: Date,
    ): Promise<{ resolved: CrewProjectInfo | null; ambiguous: boolean; unmatchedSiteName?: string | null }> {
        // 1. Explicit project mention in the message always wins (System 0 -> Jev fallback).
        const mentioned = await this.resolveProjectMention(nodeId, text, langOf(actor.language), projects, 'work_log');
        if (mentioned) {
            return { resolved: mentioned, ambiguous: false, unmatchedSiteName: null };
        }

        // 1b. Never silently file work under a cached or sole default project when the worker
        //     explicitly named a site that doesn't match any active project.
        const unmatchedSiteName = extractUnmatchedExplicitSiteMention(text);
        if (unmatchedSiteName) {
            return { resolved: null, ambiguous: true, unmatchedSiteName };
        }

        // 2. Reuse the worker's MRU project for 3 hours (even across multiple projects
        //    or after changing a ticket's project) so we don't keep re-asking.
        if (actor.lastConfirmedScopeRef && actor.projectConfirmedAt) {
            const ageMs = now.getTime() - Date.parse(actor.projectConfirmedAt);
            if (ageMs >= 0 && ageMs <= MRU_PROJECT_TTL_MS) {
                const cached = projects.find((p) => p.scopeRef === actor.lastConfirmedScopeRef);
                if (cached) return { resolved: cached, ambiguous: false };
            }
        }

        // 3. Fall back to assigned project(s) when no fresh MRU project is cached.
        const assignedRefs = actor.assignedScopeRefs && actor.assignedScopeRefs.length > 0
            ? actor.assignedScopeRefs
            : await this.resolveGoalAssignedScopes(nodeId, actor.id, projects);

        const assignedProjects = projects.filter(project => assignedRefs.includes(project.scopeRef));
        if (assignedProjects.length === 1) {
            return { resolved: assignedProjects[0], ambiguous: false };
        }
        if (assignedProjects.length > 1) {
            return { resolved: null, ambiguous: true };
        }

        if (projects.length === 1) {
            return { resolved: projects[0], ambiguous: false };
        }

        return { resolved: null, ambiguous: projects.length > 1 };
    }

    private buildEvidenceEvent(
        ticket: CrewTicket,
        source: SourceRef,
        actorId: number,
        occurredAt: string,
        correlationKey?: string,
        retracted = false,
    ): EvidenceEvent {
        return {
            nodeId: ticket.nodeId,
            packId: 'construction',
            scopeKind: 'project',
            scopeRef: ticket.scopeRef!,
            version: 1,
            source,
            actorId,
            ...(correlationKey ? { correlationKey } : {}),
            record: { kind: 'bucket', id: ticket.id, revision: ticket.revision },
            occurredAt,
            effectiveDate: ticket.effectiveDate,
            summary: ticket.summary,
            hours: ticket.isProgressOnly ? null : ticket.hours,
            blocker: ticket.blocker,
            readiness: ticket.readiness,
            retracted,
        };
    }

    /**
     * Close active photo bursts in DRAFTING state, advancing missing-hours drafts to PENDING_HOURS
     * and enqueuing the prompt intent.
     */
    async closeBurst(input: CloseBurstInput): Promise<ClosedBurstItem[]> {
        const now = input.now instanceof Date ? input.now : (input.now ? new Date(input.now) : new Date());
        const timeZone = await this.domain.getNodeTimeZone(input.nodeId);
        const localDate = zonedDayBounds(timeZone, now).label;

        const candidates = input.ticketId !== undefined
            ? (await this.domain.getTicket(input.nodeId, input.ticketId) ? [await this.domain.getTicket(input.nodeId, input.ticketId)!] : [])
            : await this.domain.listDraftingTickets(input.nodeId, input.actorId);

        const closed: ClosedBurstItem[] = [];
        const projects = await this.domain.listProjects(input.nodeId);

        for (const maybeTicket of candidates) {
            if (!maybeTicket || maybeTicket.lifecycleState !== 'DRAFTING') continue;
            if (input.onlyExpired && now.getTime() - Date.parse(maybeTicket.updatedAt) < BURST_WINDOW_MS) {
                continue;
            }

            const member = await this.domain.getMember(input.nodeId, maybeTicket.ownerId);
            const lang = langOf(member?.language);
            const sessionHolder = await this.loadOrCreateSession(input.nodeId, maybeTicket.ownerId, localDate, now);

            if (!maybeTicket.scopeRef) {
                maybeTicket.lifecycleState = 'PENDING_PROJECT';
                maybeTicket.updatedAt = now.toISOString();
                await this.domain.saveTicket(maybeTicket);

                const prompt = formatProjectSelectPrompt(lang, maybeTicket.summary, projects);
                const expectation: ArmedExpectation = {
                    kind: 'expectation',
                    expecting: 'PROJECT',
                    targetTicketId: maybeTicket.id,
                    targetRevision: maybeTicket.revision,
                    scopeKind: 'project',
                    scopeRef: '',
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                };
                await this.commitSession(sessionHolder, (s) => {
                    s.pendingTurn = expectation;
                });
                closed.push({ ticketId: maybeTicket.id, lifecycleState: 'PENDING_PROJECT', prompt, intent: null });
                continue;
            }

            if (maybeTicket.hours === null && !maybeTicket.isProgressOnly) {
                maybeTicket.lifecycleState = 'PENDING_HOURS';
                maybeTicket.updatedAt = now.toISOString();
                await this.domain.saveTicket(maybeTicket);

                const prompt = formatMissingHoursPrompt(lang, maybeTicket.projectName, maybeTicket.id);
                const expectation: ArmedExpectation = {
                    kind: 'expectation',
                    expecting: 'HOURS',
                    targetTicketId: maybeTicket.id,
                    targetRevision: maybeTicket.revision,
                    scopeKind: 'project',
                    scopeRef: maybeTicket.scopeRef,
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                };
                await this.commitSession(sessionHolder, (s) => {
                    s.pendingTurn = expectation;
                });

                const intent: OutboundIntent = {
                    nodeId: input.nodeId,
                    packId: 'construction',
                    scopeKind: 'project',
                    scopeRef: maybeTicket.scopeRef,
                    version: 1,
                    effectKey: `crew:burst_close:${maybeTicket.id}:missing_hours`,
                    goal: null,
                    source: { provider: 'harness', accountId: `node-${input.nodeId}`, eventId: `burst-close-${maybeTicket.id}` },
                    recipientId: maybeTicket.ownerId,
                    purpose: 'missing_fact',
                    missingFactField: 'hours',
                    channel: 'whatsapp',
                    body: prompt,
                    releaseAt: now.toISOString(),
                    expiresAt: new Date(now.getTime() + 8 * 60 * 60_000).toISOString(),
                };
                await this.storage.enqueue(intent);
                closed.push({ ticketId: maybeTicket.id, lifecycleState: 'PENDING_HOURS', prompt, intent });
                continue;
            }

            if (!maybeTicket.missingPhoto) {
                maybeTicket.lifecycleState = 'ACTIVE_TODAY';
                maybeTicket.revision += 1;
                maybeTicket.updatedAt = now.toISOString();
                await this.domain.saveTicket(maybeTicket);
                await this.domain.syncTimesheetForTicket(maybeTicket);
                const ev = this.buildEvidenceEvent(
                    maybeTicket,
                    { provider: 'harness', accountId: `node-${input.nodeId}`, eventId: `burst-close-${maybeTicket.id}` },
                    maybeTicket.ownerId,
                    now.toISOString(),
                );
                await this.storage.appendEvidence(ev);
                await this.reconcileEvidenceIfNeeded(ev, projects, now.toISOString(), timeZone);
                closed.push({ ticketId: maybeTicket.id, lifecycleState: 'ACTIVE_TODAY', prompt: null, intent: null });
            }
        }

        return closed;
    }

    /**
     * Process an inbound crew/foreman work-reporting turn with MessageSid idempotency,
     * lifecycle management, own-work edit authorization, UNDO, timesheet sync, and EvidenceEvent emission.
     */
    async processTurn(turn: CrewTurnInput): Promise<CrewTurnResult> {
        const nodeId = turn.receipt?.nodeId ?? turn.nodeId ?? turn.actor.nodeId;
        const nowInput = turn.receipt?.receivedAt ?? turn.now;
        const now = nowInput instanceof Date ? nowInput : (nowInput ? new Date(nowInput) : new Date());
        const nowIso = now.toISOString();
        const text = (turn.receipt?.text ?? turn.text ?? '').trim();
        const mediaRefs = turn.receipt?.mediaRefs ?? turn.mediaRefs ?? [];
        const audioRefs = turn.audioRefs ?? [];
        const correlationKey = turn.receipt?.correlationKey ?? turn.correlationKey;
        const replyToProviderId = turn.receipt?.replyToProviderId ?? turn.replyToProviderId;

        const hasDurableSource = Boolean(turn.receipt || turn.source || turn.messageSid);
        const source: SourceRef = turn.receipt?.source
            ?? turn.source
            ?? {
                provider: 'twilio',
                accountId: `node-${nodeId}`,
                eventId: turn.messageSid || `ephemeral-${nodeId}-${turn.actor.id}-${now.getTime()}`,
            };

        const tenant: Tenant = { nodeId, packId: 'construction' };
        const inboundReceipt: InboundReceipt = turn.receipt ?? {
            nodeId,
            packId: 'construction',
            version: 1,
            source,
            actorId: turn.actor.id,
            receivedAt: nowIso,
            text,
            mediaRefs: [...mediaRefs],
            ...(replyToProviderId ? { replyToProviderId } : {}),
            ...(correlationKey ? { correlationKey } : {}),
        };

        if (!text && mediaRefs.length === 0 && audioRefs.length === 0) {
            return { handled: false, reply: '' };
        }

        // 1. MessageSid / InboundReceipt idempotency
        if (hasDurableSource) {
            const stored = await this.storage.recordReceipt(inboundReceipt);
            if (stored.state === 'processed') {
                return {
                    handled: true,
                    duplicate: true,
                    reply: stored.acknowledgement ?? '',
                };
            }
        }

        const storedMember = turn.skipMemberRefetch
            ? null
            : await this.domain.getMember(nodeId, turn.actor.id);
        const actor: CrewMemberProfile = {
            ...storedMember,
            ...turn.actor,
            nodeId,
            assignedScopeRefs: turn.actor.assignedScopeRefs ?? storedMember?.assignedScopeRefs,
            lastConfirmedScopeRef: storedMember?.lastConfirmedScopeRef ?? turn.actor.lastConfirmedScopeRef,
            projectConfirmedAt: storedMember?.projectConfirmedAt ?? turn.actor.projectConfirmedAt,
        };
        const lang = langOf(actor.language);
        const timeZone = turn.prefetchedTimeZone || (await this.domain.getNodeTimeZone(nodeId));
        const localDate = zonedDayBounds(timeZone, now).label;
        const projects = await this.domain.listProjects(nodeId);
        const sessionHolder = await this.loadOrCreateSession(nodeId, actor.id, localDate, now);

        const finish = async (result: CrewTurnResult): Promise<CrewTurnResult> => {
            await this.reconcileEvidenceIfNeeded(result.evidence, projects, nowIso, timeZone);
            if (hasDurableSource && result.handled) {
                await this.storage.completeReceipt(tenant, source, result.reply);
                await recordTurnCommitment(this.storage, {
                    nodeId,
                    packId: 'construction',
                    version: 1,
                    source,
                    actorId: actor.id,
                    decidedBy: 'pack_handler',
                    command: result.lifecycleState ?? null,
                    status: result.handled ? 'handled' : 'unhandled',
                    reply: result.reply,
                    effectKeys: result.evidence
                        ? [`evidence:${result.evidence.record.kind}:${result.evidence.record.id}:${result.evidence.record.revision}`]
                        : [],
                    createdAt: nowIso,
                });
            }
            return result;
        };

        // 2. System 0 — UNDO within UNDO_WINDOW_MS while postEditRevision matches
        if (isUndoMessage(text) && mediaRefs.length === 0) {
            const undo = asUndoAction(sessionHolder.session.lastUndoableAction);
            if (!undo || Date.parse(undo.expiresAt) <= now.getTime()) {
                if (undo) {
                    await this.commitSession(sessionHolder, (s) => {
                        s.lastUndoableAction = null;
                    });
                }
                return finish({
                    handled: true,
                    reply: lang === 'es' ? 'No hay nada que deshacer.' : 'Nothing to undo.',
                });
            }

            const ticket = await this.domain.getTicket(nodeId, undo.ticketId);
            if (!ticket || ticket.ownerId !== actor.id || !isEditable(ticket.lifecycleState)) {
                await this.commitSession(sessionHolder, (s) => {
                    s.lastUndoableAction = null;
                });
                return finish({
                    handled: true,
                    verdict: { decision: 'DENY', reasonCode: 'undo_unavailable', userMessage: 'Nothing to undo.' },
                    reply: lang === 'es' ? 'No hay nada que deshacer.' : 'Nothing to undo.',
                });
            }

            if (ticket.revision !== undo.postEditRevision) {
                await this.commitSession(sessionHolder, (s) => {
                    s.lastUndoableAction = null;
                });
                const staleMsg = lang === 'es'
                    ? `No se puede deshacer #${ticket.id} porque tuvo otro cambio posterior.`
                    : `Cannot undo #${ticket.id} because it was updated after that edit.`;
                return finish({
                    handled: true,
                    verdict: { decision: 'DENY', reasonCode: 'undo_revision_mismatch', userMessage: staleMsg },
                    reply: staleMsg,
                });
            }

            // Capture the pre-UNDO state so a follow-up "submit #35" / "resubmit" / "redo" can restore it.
            const undoneHours = ticket.hours;
            const undoneMediaRefs = [...ticket.mediaRefs];
            const undoneRawText = ticket.rawText;
            const undoneSummary = ticket.summary;
            const undoneLifecycleState = ticket.lifecycleState;
            const undoneScopeRef = ticket.scopeRef;
            const undoneProjectName = ticket.projectName;

            const restoredToNoHours = undo.previousHours === null && !ticket.isProgressOnly;
            ticket.hours = undo.previousHours;
            ticket.mediaRefs = [...undo.previousMediaRefs];
            if (typeof undo.previousRawText === 'string') ticket.rawText = undo.previousRawText;
            if (typeof undo.previousSummary === 'string') ticket.summary = undo.previousSummary;
            ticket.lifecycleState = restoredToNoHours ? 'PENDING_HOURS' : (undo.previousLifecycleState || 'ACTIVE_TODAY');
            ticket.revision += 1;
            ticket.updatedAt = nowIso;

            await this.domain.saveTicket(ticket);
            await this.domain.syncTimesheetForTicket(ticket, restoredToNoHours);

            const redoAction: CrewRedoAction = {
                kind: 'redo',
                ticketId: ticket.id,
                postUndoRevision: ticket.revision,
                restoredHours: undoneHours,
                restoredMediaRefs: undoneMediaRefs,
                restoredLifecycleState: undoneLifecycleState,
                restoredRawText: undoneRawText,
                restoredSummary: undoneSummary,
                restoredScopeRef: undoneScopeRef,
                restoredProjectName: undoneProjectName,
                expiresAt: new Date(now.getTime() + REDO_WINDOW_MS).toISOString(),
            };

            await this.commitSession(sessionHolder, (s) => {
                s.lastUndoableAction = null;
                s.recentTargets = setRedoAction(s.recentTargets, redoAction);
                s.shiftReconciled = false;
                if (restoredToNoHours && ticket.scopeRef) {
                    s.pendingTurn = {
                        kind: 'expectation',
                        expecting: 'HOURS',
                        targetTicketId: ticket.id,
                        targetRevision: ticket.revision,
                        scopeKind: 'project',
                        scopeRef: ticket.scopeRef,
                        expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                    } satisfies ArmedExpectation;
                }
            });

            let evidence: EvidenceEvent | null = null;
            if (ticket.scopeRef) {
                evidence = this.buildEvidenceEvent(ticket, source, actor.id, nowIso, correlationKey, restoredToNoHours);
                await this.storage.appendEvidence(evidence);
            }

            const reply = ticket.hours !== null
                ? (lang === 'es'
                    ? `Deshecho. #${ticket.id} restaurado a ${formatHours(ticket.hours)} horas.`
                    : `Undone. #${ticket.id} restored to ${formatHours(ticket.hours)} hours.`)
                : (lang === 'es'
                    ? `Listo. El ticket #${ticket.id} volvió a como estaba.`
                    : `Undone. Ticket #${ticket.id} is back to what it was.`);

            return finish({
                handled: true,
                reply,
                ticketId: ticket.id,
                revision: ticket.revision,
                lifecycleState: ticket.lifecycleState,
                verdict: { decision: 'ALLOW_FREEFORM' },
                evidence,
            });
        }

        // 2b. System 0 — Context-aware SUBMIT / RESUBMIT / REDO
        //     Restores a recently undone ticket (e.g. UNDO -> "submit #35" or "submit" / "redo"),
        //     commits an editable draft that already has hours + project, or confirms if already submitted.
        if (isResubmitCommand(text) && mediaRefs.length === 0) {
            const explicitSubmitId = ticketIdFromText(text);
            const redo = findRedoAction(sessionHolder.session.recentTargets);
            const redoFresh = redo !== null && Date.parse(redo.expiresAt) > now.getTime();
            const targetId = explicitSubmitId ?? (redoFresh ? redo!.ticketId : null);

            // Case A: Restore & resubmit a recently undone ticket
            if (redoFresh && redo && (explicitSubmitId === null || explicitSubmitId === redo.ticketId)) {
                const ticket = await this.domain.getTicket(nodeId, redo.ticketId);
                if (ticket && ticket.ownerId === actor.id && isEditable(ticket.lifecycleState) && ticket.revision === redo.postUndoRevision) {
                    const prevHours = ticket.hours;
                    const prevMediaRefs = [...ticket.mediaRefs];
                    const prevLifecycleState = ticket.lifecycleState;
                    const prevRawText = ticket.rawText;
                    const prevSummary = ticket.summary;

                    ticket.hours = redo.restoredHours;
                    ticket.mediaRefs = [...redo.restoredMediaRefs];
                    if (typeof redo.restoredRawText === 'string') ticket.rawText = redo.restoredRawText;
                    if (typeof redo.restoredSummary === 'string') ticket.summary = redo.restoredSummary;
                    if (redo.restoredScopeRef !== undefined) ticket.scopeRef = redo.restoredScopeRef;
                    if (redo.restoredProjectName !== undefined) ticket.projectName = redo.restoredProjectName;
                    ticket.lifecycleState = (ticket.scopeRef && (ticket.hours !== null || ticket.isProgressOnly))
                        ? 'ACTIVE_TODAY'
                        : redo.restoredLifecycleState;
                    ticket.revision += 1;
                    ticket.updatedAt = nowIso;

                    await this.domain.saveTicket(ticket);
                    if (ticket.lifecycleState === 'ACTIVE_TODAY') {
                        await this.domain.syncTimesheetForTicket(ticket);
                        if (ticket.scopeRef) {
                            await this.domain.updateMemberProjectCache(nodeId, actor.id, ticket.scopeRef, nowIso);
                        }
                    }

                    const undoAgain: CrewUndoAction = {
                        ticketId: ticket.id,
                        bucketId: ticket.id,
                        postEditRevision: ticket.revision,
                        previousHours: prevHours,
                        previousMediaRefs: prevMediaRefs,
                        previousLifecycleState: prevLifecycleState,
                        previousRawText: prevRawText,
                        previousSummary: prevSummary,
                        expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS).toISOString(),
                    };
                    await this.commitSession(sessionHolder, (s) => {
                        s.pendingTurn = null;
                        s.lastUndoableAction = undoAgain;
                        s.recentTargets = setRedoAction(s.recentTargets, null);
                        s.shiftReconciled = false;
                    });

                    let evidence: EvidenceEvent | null = null;
                    if (ticket.scopeRef) {
                        evidence = this.buildEvidenceEvent(ticket, source, actor.id, nowIso, correlationKey);
                        await this.storage.appendEvidence(evidence);
                    }

                    const where = ticket.projectName ? ` · ${ticket.projectName}` : '';
                    const hrsText = ticket.hours !== null ? `${formatHours(ticket.hours)}h ` : '';
                    const reply = lang === 'es'
                        ? `Reenviado. ${hrsText}en el ticket #${ticket.id}${where}. Responde UNDO para revertir.`
                        : `Resubmitted. ${hrsText}on ticket #${ticket.id}${where}. Reply UNDO to revert.`;
                    return finish({
                        handled: true,
                        reply,
                        ticketId: ticket.id,
                        revision: ticket.revision,
                        lifecycleState: ticket.lifecycleState,
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        evidence,
                    });
                }
            }

            // Case B/C: Explicit or latest editable ticket on "submit #35" / "submit"
            let candidate: CrewTicket | null = null;
            if (targetId !== null) {
                candidate = await this.domain.getTicket(nodeId, targetId);
            } else {
                const ownTickets = await this.domain.listMemberTickets(nodeId, actor.id);
                candidate = [...ownTickets]
                    .filter((t) => t.effectiveDate === localDate && t.status !== 'rejected' && t.status !== 'cancelled')
                    .sort((a, b) => b.id - a.id)[0] ?? null;
            }

            if (candidate && candidate.ownerId === actor.id) {
                if (candidate.lifecycleState === 'ACTIVE_TODAY') {
                    const where = candidate.projectName ? ` · ${candidate.projectName}` : '';
                    const hrs = candidate.hours !== null ? `${formatHours(candidate.hours)}h` : '';
                    const reply = lang === 'es'
                        ? `El ticket #${candidate.id} ya está enviado (${[hrs, candidate.projectName].filter(Boolean).join(' · ')}).`
                        : `Ticket #${candidate.id} is already submitted${hrs || where ? ` (${hrs}${where})` : ''}.`;
                    return finish({
                        handled: true,
                        reply,
                        ticketId: candidate.id,
                        revision: candidate.revision,
                        lifecycleState: candidate.lifecycleState,
                        verdict: { decision: 'ALLOW_FREEFORM' },
                    });
                }

                if (isEditable(candidate.lifecycleState) && candidate.scopeRef && (candidate.hours !== null || candidate.isProgressOnly)) {
                    candidate.lifecycleState = 'ACTIVE_TODAY';
                    candidate.revision += 1;
                    candidate.updatedAt = nowIso;
                    await this.domain.saveTicket(candidate);
                    await this.domain.syncTimesheetForTicket(candidate);
                    await this.domain.updateMemberProjectCache(nodeId, actor.id, candidate.scopeRef, nowIso);
                    await this.commitSession(sessionHolder, (s) => {
                        s.pendingTurn = null;
                        s.shiftReconciled = false;
                    });
                    const evidence = this.buildEvidenceEvent(candidate, source, actor.id, nowIso, correlationKey);
                    await this.storage.appendEvidence(evidence);
                    return finish({
                        handled: true,
                        reply: formatCommittedWorkReply(lang, candidate),
                        ticketId: candidate.id,
                        revision: candidate.revision,
                        lifecycleState: candidate.lifecycleState,
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        evidence,
                    });
                }
            }
        }

        // 3. System 0 — Nudge snooze ("stop", "busy", "driving")
        if (isSnoozeCommand(text) && mediaRefs.length === 0) {
            const snoozeUntil = new Date(now.getTime() + 8 * 60 * 60_000).toISOString();
            await this.commitSession(sessionHolder, (s) => {
                s.snoozeNudgesUntil = snoozeUntil;
            });
            return finish({
                handled: true,
                reply: lang === 'es'
                    ? 'Entendido. Pausaré los recordatorios por 8 horas.'
                    : 'Got it. Pausing reminders for 8 hours.',
            });
        }

        // 4. System 0 — Armed 3-minute photo announcement ("I'm about to send a photo for #11")
        const explicitTicketId = ticketIdFromText(text);
        if (isMediaAnnouncement(text) && mediaRefs.length === 0) {
            let targetId = explicitTicketId;
            if (targetId === null) {
                const ownTickets = await this.domain.listMemberTickets(nodeId, actor.id);
                const latestEditable = [...ownTickets].reverse().find((t) => isEditable(t.lifecycleState));
                targetId = latestEditable?.id ?? null;
            }
            if (targetId !== null) {
                const ticket = await this.domain.getTicket(nodeId, targetId);
                if (!ticket) {
                    return finish({
                        handled: true,
                        verdict: { decision: 'DENY', reasonCode: 'ticket_not_found', userMessage: `I can't find ticket #${targetId}.` },
                        reply: lang === 'es' ? `No encuentro el ticket #${targetId}.` : `I can't find ticket #${targetId}.`,
                    });
                }
                if (ticket.ownerId !== actor.id) {
                    const owner = await this.domain.getMember(nodeId, ticket.ownerId);
                    const denyMsg = formatOwnershipDenial(owner?.name, ticket.id, lang);
                    return finish({
                        handled: true,
                        verdict: { decision: 'DENY', reasonCode: 'not_ticket_owner', userMessage: denyMsg },
                        reply: denyMsg,
                    });
                }
                if (!isEditable(ticket.lifecycleState)) {
                    const sealedMsg = formatSealedDenial(lang, ticket.id);
                    return finish({
                        handled: true,
                        verdict: { decision: 'DENY', reasonCode: 'ticket_sealed', userMessage: sealedMsg },
                        reply: sealedMsg,
                    });
                }

                const expectation: ArmedExpectation = {
                    kind: 'expectation',
                    expecting: 'MEDIA',
                    targetTicketId: ticket.id,
                    targetRevision: ticket.revision,
                    scopeKind: 'project',
                    scopeRef: ticket.scopeRef ?? '',
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                };
                await this.commitSession(sessionHolder, (s) => {
                    s.pendingTurn = expectation;
                });
                return finish({
                    handled: true,
                    ticketId: ticket.id,
                    revision: ticket.revision,
                    lifecycleState: ticket.lifecycleState,
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    reply: lang === 'es'
                        ? `Listo. Manda la foto del ticket #${ticket.id}.`
                        : `Ready. Send the photo for ticket #${ticket.id}.`,
                });
            }
        }

        // 5. System 0 — Explicit #ticket reference OR active foreman #ticket relay context
        //    (e.g. Foreman asked "add details to #4" and worker replies with photo + "rebar, masonry")
        let targetTicketIdForStep5 = explicitTicketId;
        if (targetTicketIdForStep5 === null && turn.resolveActiveTicketRelay) {
            const pendingExp = asExpectation(sessionHolder.session.pendingTurn);
            const hasLiveExpectation = pendingExp !== null && Date.parse(pendingExp.expiresAt) > now.getTime();
            const hasHours = extractStatedHours(text) !== null || parseBareHours(text) !== null;
            const hasSubstantiveReply = mediaRefs.length > 0
                || (text.trim().length > 0 && !isGreetingMessage(text) && !isSilentFillerMessage(text));
            if (!hasLiveExpectation && !hasHours && hasSubstantiveReply) {
                const activeRelay = await turn.resolveActiveTicketRelay();
                if (activeRelay) {
                    targetTicketIdForStep5 = activeRelay.ticketId;
                }
            }
        }

        if (targetTicketIdForStep5 !== null) {
            const ticket = await this.domain.getTicket(nodeId, targetTicketIdForStep5);
            if (!ticket) {
                const msg = lang === 'es'
                    ? `No encuentro el ticket #${targetTicketIdForStep5}.`
                    : `I can't find ticket #${targetTicketIdForStep5}.`;
                return finish({
                    handled: true,
                    verdict: { decision: 'DENY', reasonCode: 'ticket_not_found', userMessage: msg },
                    reply: msg,
                });
            }

            if (ticket.ownerId !== actor.id) {
                const owner = await this.domain.getMember(nodeId, ticket.ownerId);
                const denyMsg = formatOwnershipDenial(owner?.name, ticket.id, lang);
                return finish({
                    handled: true,
                    verdict: { decision: 'DENY', reasonCode: 'not_ticket_owner', userMessage: denyMsg },
                    reply: denyMsg,
                });
            }

            const isRejected = ticket.status === 'rejected' || ticket.status === 'cancelled';
            if (isRejected) {
                const sealedMsg = formatSealedDenial(lang, ticket.id);
                return finish({
                    handled: true,
                    verdict: { decision: 'DENY', reasonCode: 'ticket_sealed', userMessage: sealedMsg },
                    reply: sealedMsg,
                });
            }

            const statedHours = trailingHours(text) ?? extractStatedHours(text);
            const looksLikeProjectMove = /^\s*(?:change|move|switch|put|add|assign|set|cambia|cambiar|mueve|mover|pon|poner|agrega|agregar)\b/i.test(text)
                || /\b(?:project|proyecto|site|sitio|obra|to|at|on|en|a)\b/i.test(text);
            const mentionedProject = looksLikeProjectMove
                ? await this.resolveProjectMention(nodeId, text, lang, projects, 'move')
                : matchProjectInText(text, projects);
            const blocker = extractBlockerSignal(text);
            const readiness = extractReadinessSignal(text);
            const isDraftMergeRequest = explicitTicketId !== null && (
                /\b(?:change|move|put|attach|apply|merge|add|assign|transfer|mueve|cambia|pon)\s+(?:that|those|this|it|eso|esos|esta|la\s+foto|the\s+(?:photo|details?|last\s+one))\b/i.test(text)
                || /\b(?:those|that|these|esos|esas)\s+(?:details?|photos?|ones?|detalles?|fotos?)\s+(?:are|belong|go|is|son|van|para)\b/i.test(text)
            );
            let mergedFromDraft: CrewTicket | null = null;
            if (isDraftMergeRequest) {
                const ownTickets = await this.domain.listMemberTickets(nodeId, actor.id);
                mergedFromDraft = [...ownTickets]
                    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.id - a.id)
                    .find(d =>
                        d.id !== ticket.id
                        && d.status !== 'rejected'
                        && d.status !== 'cancelled'
                        && (d.lifecycleState === 'DRAFTING' || d.lifecycleState === 'PENDING_HOURS' || d.lifecycleState === 'PENDING_PROJECT')
                        && now.getTime() - Date.parse(d.updatedAt) <= 15 * 60_000,
                    ) ?? null;
            }

            const rawDetailNote = mergedFromDraft
                ? (mergedFromDraft.rawText.trim() || (mergedFromDraft.summary && !/^(?:site photo|work|photo)$/i.test(mergedFromDraft.summary.trim()) ? mergedFromDraft.summary.trim() : ''))
                : extractTicketDetailNote(text, projects, mentionedProject);
            const detailNote = rawDetailNote;
            const mergedMediaRefs = mergedFromDraft
                ? Array.from(new Set([...mediaRefs, ...mergedFromDraft.mediaRefs]))
                : mediaRefs;
            const mergedAudioRefs = mergedFromDraft
                ? Array.from(new Set([...audioRefs, ...mergedFromDraft.audioRefs]))
                : audioRefs;

            // Guard against corrupting a ticket when a user asks a question or issues a non-edit command
            // mentioning #ticket (e.g. "translate #38 to english", "why was #38 flagged?", "show me #38",
            // "delete #38"). Let the conversational LLM tool router handle those instead!
            const looksLikeQuestionOrCommandOnTicket = explicitTicketId !== null
                && statedHours === null
                && !mentionedProject
                && mergedMediaRefs.length === 0
                && mergedAudioRefs.length === 0
                && !mergedFromDraft
                && !blocker
                && !readiness
                && (
                    /\?\s*$/.test(text.trim())
                    || /^\s*(?:translate|traduce|traducir|show|view|explain|why|what|who|when|where|how|is|was|did|can|could|check|status|delete|remove|cancel|ask|tell|send|help|por\s+qu[eé]|qu[eé]|qui[eé]n|c[oó]mo|d[oó]nde|cu[aá]ndo|muestra|ver|explica|borra|elimina|cancela)\b/i.test(text)
                );
            if (looksLikeQuestionOrCommandOnTicket) {
                return { handled: false, reply: '' };
            }

            // Guard against corrupting a ticket when the user clearly asked to change/move its project
            // (e.g. "Change the project on ticket 41 to." when Whisper clipped the site name, or an unknown site)
            // — prompt a 1-tap numbered project picker instead of appending "Change the project on to" as details!
            const isUnresolvedProjectChangeCommand = explicitTicketId !== null
                && statedHours === null
                && !mentionedProject
                && mergedMediaRefs.length === 0
                && !mergedFromDraft
                && !blocker
                && !readiness
                && (
                    /\b(?:change|move|switch|update|set|put|assign|transfer|cambia|cambiar|mueve|mover|asigna|asignar|pon|poner)\b[\s\S]*\b(?:project|proyecto|site|sitio|obra|job)\b/i.test(text)
                    || /^\s*(?:move|change|switch|transfer|mueve|mover|cambia|cambiar)\s+(?:ticket\s*)?#?\d+\s+(?:to|a)\b/i.test(text)
                );
            if (isUnresolvedProjectChangeCommand && isEditable(ticket.lifecycleState)) {
                if (projects.length === 0) {
                    return finish({
                        handled: true,
                        ticketId: ticket.id,
                        revision: ticket.revision,
                        lifecycleState: ticket.lifecycleState,
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        reply: lang === 'es'
                            ? 'No hay otras obras activas disponibles.'
                            : 'There are no active projects available to move this ticket to.',
                    });
                }
                const expectation: ArmedExpectation = {
                    kind: 'expectation',
                    expecting: 'PROJECT',
                    targetTicketId: ticket.id,
                    targetRevision: ticket.revision,
                    scopeKind: 'project',
                    scopeRef: ticket.scopeRef ?? '',
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                };
                await this.commitSession(sessionHolder, (s) => {
                    s.pendingTurn = expectation;
                });
                const numbered = projects.map((p, idx) => `${idx + 1}. ${p.name}`).join('\n');
                const promptReply = lang === 'es'
                    ? `¿A qué proyecto quieres mover el ticket #${ticket.id}?\n${numbered}\nResponde con el número o nombre del proyecto.`
                    : `Which project should I move ticket #${ticket.id} to?\n${numbered}\nReply with the project number or name.`;
                return finish({
                    handled: true,
                    ticketId: ticket.id,
                    revision: ticket.revision,
                    lifecycleState: ticket.lifecycleState,
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    reply: promptReply,
                });
            }

            const hoursAllowed = canWorkerModifyHoursDirectly(ticket, localDate);
            const wantsHoursChange = statedHours !== null && statedHours !== ticket.hours;

            // Sealed ticket with NO hours note, NO detail text, and NO media -> refuse as sealed
            if (!isEditable(ticket.lifecycleState) && !wantsHoursChange && !detailNote && mergedMediaRefs.length === 0) {
                const sealedMsg = formatSealedDenial(lang, ticket.id);
                return finish({
                    handled: true,
                    verdict: { decision: 'DENY', reasonCode: 'ticket_sealed', userMessage: sealedMsg },
                    reply: sealedMsg,
                });
            }

            const previousHours = ticket.hours;
            const previousMediaRefs = [...ticket.mediaRefs];
            const previousLifecycleState = ticket.lifecycleState;
            const previousRawText = ticket.rawText;
            const previousSummary = ticket.summary;

            let hoursLockedNote: { requestedHours: number; currentHours: number | null } | null = null;

            if (mergedMediaRefs.length > 0) {
                ticket.mediaRefs = Array.from(new Set([...ticket.mediaRefs, ...mergedMediaRefs]));
                ticket.missingPhoto = false;
            }
            if (mergedAudioRefs.length > 0) {
                ticket.audioRefs = Array.from(new Set([...ticket.audioRefs, ...mergedAudioRefs]));
            }
            if (detailNote) {
                ticket.rawText = [ticket.rawText, detailNote].filter(Boolean).join('\n');
                const genericCurrent = !ticket.summary
                    || /^(?:work|site photo|field photo|field work|photo|work update)$/i.test(ticket.summary.trim());
                if (genericCurrent) {
                    ticket.summary = detailNote.charAt(0).toUpperCase() + detailNote.slice(1);
                } else if (!ticket.summary.toLowerCase().includes(detailNote.toLowerCase())) {
                    ticket.summary = `${ticket.summary} — ${detailNote}`;
                }
            }
            if (mergedFromDraft) {
                // Close/discard the superseded duplicate draft so it no longer clutters Work Logs or open drafts.
                mergedFromDraft.lifecycleState = 'SEALED';
                mergedFromDraft.status = 'rejected';
                mergedFromDraft.updatedAt = nowIso;
                await this.domain.saveTicket(mergedFromDraft);
                await this.domain.syncTimesheetForTicket(mergedFromDraft, true);
            }
            if (statedHours !== null) {
                if (hoursAllowed) {
                    ticket.hours = statedHours;
                    ticket.isProgressOnly = false;
                } else if (wantsHoursChange) {
                    hoursLockedNote = { requestedHours: statedHours, currentHours: ticket.hours };
                    const currentLabel = ticket.hours !== null ? `${formatHours(ticket.hours)}h` : 'unset';
                    const requestedLabel = `${formatHours(statedHours)}h`;
                    const noteLine = `[Hours note from ${actor.name}: requested ${requestedLabel} (current: ${currentLabel}) — foreman/manager override required]`;
                    ticket.rawText = [ticket.rawText, noteLine].filter(Boolean).join('\n');
                    ticket.isFlagged = true;
                    ticket.flagType = 'hours_adjustment_note';
                    ticket.flagReason = `${actor.name} requested ${requestedLabel} (locked at ${currentLabel}). Review and override hours in Edit if approved.`;
                }
            }
            if (mentionedProject && isEditable(ticket.lifecycleState)) {
                ticket.scopeRef = mentionedProject.scopeRef;
                ticket.projectName = mentionedProject.name;
                await this.domain.updateMemberProjectCache(nodeId, actor.id, mentionedProject.scopeRef, nowIso);
            }
            if (blocker) ticket.blocker = blocker;
            if (readiness) ticket.readiness = readiness;
            if (turn.messageSid && !ticket.messageSids.includes(turn.messageSid)) {
                ticket.messageSids.push(turn.messageSid);
            }

            const buildForemanSummary = (): string => {
                const parts: string[] = [];
                if (detailNote) parts.push(`"${detailNote}"`);
                if (mergedMediaRefs.length > 0) parts.push(`+${mergedMediaRefs.length} ${mergedMediaRefs.length === 1 ? 'photo' : 'photos'}`);
                if (hoursLockedNote) {
                    const cur = hoursLockedNote.currentHours !== null ? `${formatHours(hoursLockedNote.currentHours)}h` : 'unset';
                    parts.push(`requested ${formatHours(hoursLockedNote.requestedHours)}h (locked at ${cur} — override in Work logs)`);
                } else if (statedHours !== null && hoursAllowed) {
                    parts.push(`${formatHours(statedHours)}h`);
                }
                if (mentionedProject) parts.push(`moved to ${mentionedProject.name}`);
                return `updated #${ticket.id}${parts.length > 0 ? `: ${parts.join(' · ')}` : ''}`;
            };
            const explicitUpdateInfo: ExplicitTicketUpdateInfo = {
                ticketId: ticket.id,
                detailNote: detailNote || null,
                addedMediaCount: mergedMediaRefs.length,
                hoursLockedNote,
                foremanSummary: buildForemanSummary(),
            };

            // If ticket was SEALED, save the attached note/photo without changing lifecycleState or hours.
            if (!isEditable(ticket.lifecycleState)) {
                ticket.updatedAt = nowIso;
                await this.domain.saveTicket(ticket);
                const reply = hoursLockedNote
                    ? (lang === 'es'
                        ? `Las horas del ticket #${ticket.id} están bloqueadas (${ticket.hours !== null ? `${formatHours(ticket.hours)}h` : 'sin horas'}). Agregué tu nota pidiendo ${formatHours(hoursLockedNote.requestedHours)}h para que el capataz la revise.`
                        : `Hours on ticket #${ticket.id} are locked (${ticket.hours !== null ? `${formatHours(ticket.hours)}h` : 'unset'}). Attached your note requesting ${formatHours(hoursLockedNote.requestedHours)}h for your foreman to review and override.`)
                    : (lang === 'es'
                        ? `Agregué tus detalles al ticket #${ticket.id}.`
                        : `Attached your details to ticket #${ticket.id}.`);
                return finish({
                    handled: true,
                    reply,
                    ticketId: ticket.id,
                    revision: ticket.revision,
                    lifecycleState: ticket.lifecycleState,
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    explicitTicketUpdate: explicitUpdateInfo,
                });
            }

            const wf = resolveWorkflow(this.config, 'work_log', ticket.workflow);
            const requiresPhoto = wf.template === 'work_log' && wf.additional_required_fields.includes('photo');
            ticket.missingPhoto = !ticket.isProgressOnly && requiresPhoto && ticket.mediaRefs.length === 0;

            const readyToCommit = Boolean(ticket.scopeRef)
                && (ticket.isProgressOnly || (ticket.hours !== null && !ticket.missingPhoto));

            if (readyToCommit) {
                const keepFlaggedState = ticket.lifecycleState === 'FLAGGED_REVIEW';
                if (!keepFlaggedState) {
                    ticket.lifecycleState = 'ACTIVE_TODAY';
                }
                ticket.revision += 1;
                ticket.updatedAt = nowIso;
                await this.domain.saveTicket(ticket);
                if (!keepFlaggedState) {
                    await this.domain.syncTimesheetForTicket(ticket);
                }

                const undoAction: CrewUndoAction = {
                    ticketId: ticket.id,
                    bucketId: ticket.id,
                    postEditRevision: ticket.revision,
                    previousHours,
                    previousMediaRefs,
                    previousLifecycleState,
                    previousRawText,
                    previousSummary,
                    expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS).toISOString(),
                };
                await this.commitSession(sessionHolder, (s) => {
                    s.lastUndoableAction = undoAction;
                    s.shiftReconciled = false;
                    const exp = asExpectation(s.pendingTurn);
                    if (!exp || exp.targetTicketId === ticket.id || (mergedFromDraft && exp.targetTicketId === mergedFromDraft.id)) {
                        s.pendingTurn = null;
                    }
                });

                const evidence = this.buildEvidenceEvent(ticket, source, actor.id, nowIso, correlationKey);
                await this.storage.appendEvidence(evidence);

                let reply: string;
                if (mergedFromDraft) {
                    reply = lang === 'es'
                        ? `Moví tu foto y detalles del borrador #${mergedFromDraft.id} al ticket #${ticket.id}.`
                        : `Moved your photo and details from draft #${mergedFromDraft.id} onto ticket #${ticket.id}.`;
                } else if (hoursLockedNote) {
                    const cur = hoursLockedNote.currentHours !== null ? `${formatHours(hoursLockedNote.currentHours)}h` : 'unset';
                    const req = `${formatHours(hoursLockedNote.requestedHours)}h`;
                    const extra = mergedMediaRefs.length > 0 && detailNote
                        ? (lang === 'es' ? ' (y guardé tu foto y detalles)' : ' (and saved your photo & details)')
                        : mergedMediaRefs.length > 0
                            ? (lang === 'es' ? ' (y guardé tu foto)' : ' (and saved your photo)')
                            : detailNote
                                ? (lang === 'es' ? ' (y guardé tus detalles)' : ' (and saved your details)')
                                : '';
                    reply = lang === 'es'
                        ? `Las horas del ticket #${ticket.id} están bloqueadas en ${cur}. Agregué una nota pidiendo ${req}${extra} para que el capataz la revise y ajuste.`
                        : `Hours on ticket #${ticket.id} are locked at ${cur}. Attached a note requesting ${req}${extra} for your foreman to review and override.`;
                } else if (mergedMediaRefs.length > 0 && detailNote && statedHours === null) {
                    reply = lang === 'es'
                        ? `Agregué tu foto y detalles al ticket #${ticket.id}. Responde UNDO para revertir.`
                        : `Added your photo and details to ticket #${ticket.id}. Reply UNDO to revert.`;
                } else if (mergedMediaRefs.length > 0 && statedHours === null) {
                    reply = lang === 'es'
                        ? `Foto agregada al ticket #${ticket.id}. Responde UNDO para quitarla.`
                        : `Added the photo to ticket #${ticket.id}. Reply UNDO to take it off.`;
                } else if (detailNote && statedHours === null && !mentionedProject) {
                    reply = lang === 'es'
                        ? `Detalles agregados al ticket #${ticket.id}. Responde UNDO para revertir.`
                        : `Added details to ticket #${ticket.id}. Reply UNDO to revert.`;
                } else if (mentionedProject && statedHours === null && mergedMediaRefs.length === 0) {
                    reply = lang === 'es'
                        ? `Moví el ticket #${ticket.id} a ${ticket.projectName}.`
                        : `Moved ticket #${ticket.id} to ${ticket.projectName}.`;
                } else {
                    reply = formatCommittedWorkReply(lang, ticket);
                }

                return finish({
                    handled: true,
                    reply,
                    ticketId: ticket.id,
                    revision: ticket.revision,
                    lifecycleState: ticket.lifecycleState,
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    evidence,
                    explicitTicketUpdate: explicitUpdateInfo,
                });
            }

            const stillNeedsHours = ticket.hours === null && !ticket.isProgressOnly;
            const stillNeedsProject = !ticket.scopeRef;
            if (stillNeedsHours) {
                ticket.lifecycleState = 'PENDING_HOURS';
            } else if (stillNeedsProject && !ticket.missingPhoto) {
                ticket.lifecycleState = 'PENDING_PROJECT';
            }
            ticket.updatedAt = nowIso;
            await this.domain.saveTicket(ticket);

            const nextExpecting: ArmedExpectation['expecting'] = stillNeedsHours
                ? 'HOURS'
                : (ticket.missingPhoto ? 'MEDIA' : 'PROJECT');
            await this.commitSession(sessionHolder, (s) => {
                s.pendingTurn = {
                    kind: 'expectation',
                    expecting: nextExpecting,
                    targetTicketId: ticket.id,
                    targetRevision: ticket.revision,
                    scopeKind: 'project',
                    scopeRef: ticket.scopeRef ?? '',
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                } satisfies ArmedExpectation;
            });

            const reply = stillNeedsHours
                ? formatMissingHoursPrompt(lang, ticket.projectName, ticket.id)
                : (ticket.missingPhoto
                    ? formatMissingPhotoPrompt(lang, ticket)
                    : formatProjectSelectPrompt(lang, ticket.summary, projects));

            return finish({
                handled: true,
                reply,
                ticketId: ticket.id,
                revision: ticket.revision,
                lifecycleState: ticket.lifecycleState,
                verdict: { decision: 'ALLOW_FREEFORM' },
                explicitTicketUpdate: explicitUpdateInfo,
            });
        }

        // 6. System 0 — Active photo burst window (< BURST_WINDOW_MS).
        //    Handles multi-photo WhatsApp albums AND split HD photo+caption deliveries where
        //    text arrives first (creating a ticket with mediaRefs = []) and the bare photo
        //    arrives seconds later. Strictly honors ticket status (unreviewed, unflagged,
        //    same-day, non-sealed) and uses an atomic conditional UPDATE (CAS) so concurrent
        //    manager approve/reject/flag actions cleanly fall back to opening a new draft.
        if (mediaRefs.length > 0 && isBurstContinuation(text, mediaRefs.length)) {
            const memberTickets = await this.domain.listMemberTickets(nodeId, actor.id);
            const latestTicket = [...memberTickets]
                .sort((a, b) => b.id - a.id)[0] ?? null;
            const activeBurst = latestTicket && canAutoAppendMedia(latestTicket, localDate) && (
                (latestTicket.mediaRefs.length === 0
                    && now.getTime() - Date.parse(latestTicket.createdAt) <= BURST_WINDOW_MS)
                || (latestTicket.mediaRefs.length > 0
                    && now.getTime() - Date.parse(latestTicket.updatedAt) <= BURST_WINDOW_MS
                    && now.getTime() - Date.parse(latestTicket.createdAt) <= BURST_WINDOW_MS * 2)
            )
                ? latestTicket
                : null;

            if (activeBurst) {
                activeBurst.mediaRefs = Array.from(new Set([...activeBurst.mediaRefs, ...mediaRefs]));
                if (audioRefs.length > 0) {
                    activeBurst.audioRefs = Array.from(new Set([...activeBurst.audioRefs, ...audioRefs]));
                }
                if (turn.messageSid && !activeBurst.messageSids.includes(turn.messageSid)) {
                    activeBurst.messageSids.push(turn.messageSid);
                }
                activeBurst.updatedAt = nowIso;

                const appended = this.domain.appendBurstMediaAtomic
                    ? await this.domain.appendBurstMediaAtomic(activeBurst, localDate)
                    : (await this.domain.saveTicket(activeBurst), true);

                if (appended) {
                    if (activeBurst.lifecycleState === 'ACTIVE_TODAY') {
                        await this.domain.syncTimesheetForTicket(activeBurst);
                    }

                    const photoCount = activeBurst.mediaRefs.length;
                    const reply = activeBurst.lifecycleState === 'DRAFTING'
                        ? (lang === 'es'
                            ? `Foto agregada al borrador #${activeBurst.id}.`
                            : `Added photo to draft #${activeBurst.id}.`)
                        : (lang === 'es'
                            ? (photoCount === 1
                                ? `Foto agregada al ticket #${activeBurst.id}.`
                                : `Foto agregada al ticket #${activeBurst.id} (${photoCount} fotos).`)
                            : (photoCount === 1
                                ? `Added photo to ticket #${activeBurst.id}.`
                                : `Added photo to ticket #${activeBurst.id} (${photoCount} photos).`));

                    return finish({
                        handled: true,
                        ticketId: activeBurst.id,
                        revision: activeBurst.revision,
                        lifecycleState: activeBurst.lifecycleState,
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        reply,
                    });
                }
                // CAS returned 0 rows (ticket was concurrently approved/flagged/sealed):
                // fall through cleanly to open a fresh draft for the incoming photo.
            }
        }

        // 6b. Out-of-order multi-photo burst: a bare photo arrived milliseconds earlier (opening
        //     a fresh bare DRAFTING ticket) and the captioned photo from the same album arrives now.
        if (mediaRefs.length > 0 && text.trim().length > 0) {
            const drafts = await this.domain.listDraftingTickets(nodeId, actor.id);
            const bareBurstDraft = [...drafts]
                .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.id - a.id)
                .find((d) =>
                    !d.missingPhoto
                    && d.hours === null
                    && !d.rawText.trim()
                    && d.mediaRefs.length > 0
                    && now.getTime() - Date.parse(d.updatedAt) <= BURST_WINDOW_MS
                );

            if (bareBurstDraft) {
                const burstHours = extractStatedHours(text);
                const burstBlocker = extractBlockerSignal(text);
                const burstReadiness = extractReadinessSignal(text);
                const burstSummary = extractWorkSummary(text, projects);
                const scopeRes = await this.resolveActorScope(nodeId, actor, text, projects, now);
                const resolvedScope = scopeRes.resolved
                    ?? (bareBurstDraft.scopeRef
                        ? { scopeRef: bareBurstDraft.scopeRef, name: bareBurstDraft.projectName ?? bareBurstDraft.scopeRef }
                        : null);

                bareBurstDraft.mediaRefs = Array.from(new Set([...bareBurstDraft.mediaRefs, ...mediaRefs]));
                if (audioRefs.length > 0) {
                    bareBurstDraft.audioRefs = Array.from(new Set([...bareBurstDraft.audioRefs, ...audioRefs]));
                }
                if (turn.messageSid && !bareBurstDraft.messageSids.includes(turn.messageSid)) {
                    bareBurstDraft.messageSids.push(turn.messageSid);
                }
                bareBurstDraft.rawText = text;
                bareBurstDraft.summary = burstSummary;
                if (burstBlocker) bareBurstDraft.blocker = burstBlocker;
                if (burstReadiness) bareBurstDraft.readiness = burstReadiness;
                if (resolvedScope) {
                    bareBurstDraft.scopeRef = resolvedScope.scopeRef;
                    bareBurstDraft.projectName = resolvedScope.name;
                }

                if (burstHours !== null) {
                    bareBurstDraft.hours = burstHours;
                    bareBurstDraft.isProgressOnly = false;
                    if (!bareBurstDraft.scopeRef) {
                        bareBurstDraft.lifecycleState = 'PENDING_PROJECT';
                        bareBurstDraft.updatedAt = nowIso;
                        await this.domain.saveTicket(bareBurstDraft);
                        await this.commitSession(sessionHolder, (s) => {
                            s.pendingTurn = {
                                kind: 'expectation',
                                expecting: 'PROJECT',
                                targetTicketId: bareBurstDraft.id,
                                targetRevision: bareBurstDraft.revision,
                                scopeKind: 'project',
                                scopeRef: '',
                                expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                            } satisfies ArmedExpectation;
                        });
                        return finish({
                            handled: true,
                            ticketId: bareBurstDraft.id,
                            revision: bareBurstDraft.revision,
                            lifecycleState: 'PENDING_PROJECT',
                            verdict: { decision: 'ALLOW_FREEFORM' },
                            reply: formatProjectSelectPrompt(lang, burstSummary, projects),
                        });
                    }

                    bareBurstDraft.lifecycleState = 'ACTIVE_TODAY';
                    bareBurstDraft.revision += 1;
                    bareBurstDraft.updatedAt = nowIso;
                    await this.domain.saveTicket(bareBurstDraft);
                    await this.domain.syncTimesheetForTicket(bareBurstDraft);
                    await this.domain.updateMemberProjectCache(nodeId, actor.id, bareBurstDraft.scopeRef, nowIso);

                    const undoAction: CrewUndoAction = {
                        ticketId: bareBurstDraft.id,
                        bucketId: bareBurstDraft.id,
                        postEditRevision: bareBurstDraft.revision,
                        previousHours: null,
                        previousMediaRefs: [],
                        previousLifecycleState: 'DRAFTING',
                        expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS).toISOString(),
                    };
                    await this.commitSession(sessionHolder, (s) => {
                        s.pendingTurn = null;
                        s.lastUndoableAction = undoAction;
                        s.shiftReconciled = false;
                    });

                    const evidence = this.buildEvidenceEvent(bareBurstDraft, source, actor.id, nowIso, correlationKey);
                    await this.storage.appendEvidence(evidence);

                    return finish({
                        handled: true,
                        ticketId: bareBurstDraft.id,
                        revision: bareBurstDraft.revision,
                        lifecycleState: 'ACTIVE_TODAY',
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        evidence,
                        reply: formatCommittedWorkReply(lang, bareBurstDraft),
                    });
                }

                // Captioned photo without stated hours -> stay in DRAFTING on the same burst ticket
                bareBurstDraft.updatedAt = nowIso;
                await this.domain.saveTicket(bareBurstDraft);
                if (bareBurstDraft.scopeRef) {
                    await this.domain.updateMemberProjectCache(nodeId, actor.id, bareBurstDraft.scopeRef, nowIso);
                }
                return finish({
                    handled: true,
                    ticketId: bareBurstDraft.id,
                    revision: bareBurstDraft.revision,
                    lifecycleState: 'DRAFTING',
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    reply: lang === 'es'
                        ? `Foto agregada al borrador #${bareBurstDraft.id}.`
                        : `Added photo to draft #${bareBurstDraft.id}.`,
                });
            }
        }

        // 7. System 0 — Armed pendingTurn expectation (3m MEDIA / HOURS / PROJECT) & open daily drafts
        const activeExpectation = asExpectation(sessionHolder.session.pendingTurn);
        const expectationValid = activeExpectation !== null && Date.parse(activeExpectation.expiresAt) > now.getTime();
        if (activeExpectation && !expectationValid) {
            await this.commitSession(sessionHolder, (s) => {
                s.pendingTurn = null;
            });
        }

        // 7a. Resolve incoming photo against armed MEDIA expectation or open missing-photo draft
        if (mediaRefs.length > 0) {
            let mediaTarget: CrewTicket | null = null;
            if (expectationValid && activeExpectation!.expecting === 'MEDIA') {
                const candidate = await this.domain.getTicket(nodeId, activeExpectation!.targetTicketId);
                if (candidate && candidate.ownerId === actor.id && isEditable(candidate.lifecycleState)) {
                    mediaTarget = candidate;
                }
            }
            if (!mediaTarget) {
                const memberTickets = await this.domain.listMemberTickets(nodeId, actor.id);
                mediaTarget = [...memberTickets]
                    .reverse()
                    .find((t) => t.effectiveDate === localDate && t.missingPhoto && isEditable(t.lifecycleState)) ?? null;
            }

            if (mediaTarget) {
                const previousHours = mediaTarget.hours;
                const previousMediaRefs = [...mediaTarget.mediaRefs];
                const previousLifecycleState = mediaTarget.lifecycleState;

                mediaTarget.mediaRefs = Array.from(new Set([...mediaTarget.mediaRefs, ...mediaRefs]));
                mediaTarget.missingPhoto = false;
                const inlineHours = extractStatedHours(text);
                if (inlineHours !== null) {
                    mediaTarget.hours = inlineHours;
                }
                const blocker = extractBlockerSignal(text);
                const readiness = extractReadinessSignal(text);
                if (blocker) mediaTarget.blocker = blocker;
                if (readiness) mediaTarget.readiness = readiness;
                if (turn.messageSid && !mediaTarget.messageSids.includes(turn.messageSid)) {
                    mediaTarget.messageSids.push(turn.messageSid);
                }

                if (mediaTarget.scopeRef && (mediaTarget.hours !== null || mediaTarget.isProgressOnly)) {
                    mediaTarget.lifecycleState = 'ACTIVE_TODAY';
                    mediaTarget.revision += 1;
                    mediaTarget.updatedAt = nowIso;
                    await this.domain.saveTicket(mediaTarget);
                    await this.domain.syncTimesheetForTicket(mediaTarget);

                    const undoAction: CrewUndoAction = {
                        ticketId: mediaTarget.id,
                        bucketId: mediaTarget.id,
                        postEditRevision: mediaTarget.revision,
                        previousHours,
                        previousMediaRefs,
                        previousLifecycleState,
                        expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS).toISOString(),
                    };
                    await this.commitSession(sessionHolder, (s) => {
                        s.pendingTurn = null;
                        s.lastUndoableAction = undoAction;
                        s.shiftReconciled = false;
                    });

                    const evidence = this.buildEvidenceEvent(mediaTarget, source, actor.id, nowIso, correlationKey);
                    await this.storage.appendEvidence(evidence);

                    const reply = previousLifecycleState === 'ACTIVE_TODAY'
                        ? (lang === 'es'
                            ? `Foto agregada al ticket #${mediaTarget.id}. Responde UNDO para quitarla.`
                            : `Added the photo to ticket #${mediaTarget.id}. Reply UNDO to take it off.`)
                        : formatCommittedWorkReply(lang, mediaTarget);

                    return finish({
                        handled: true,
                        reply,
                        ticketId: mediaTarget.id,
                        revision: mediaTarget.revision,
                        lifecycleState: mediaTarget.lifecycleState,
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        evidence,
                    });
                }

                mediaTarget.updatedAt = nowIso;
                await this.domain.saveTicket(mediaTarget);
                await this.commitSession(sessionHolder, (s) => {
                    s.pendingTurn = null;
                });
                return finish({
                    handled: true,
                    ticketId: mediaTarget.id,
                    revision: mediaTarget.revision,
                    lifecycleState: mediaTarget.lifecycleState,
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    reply: mediaTarget.scopeRef
                        ? formatMissingHoursPrompt(lang, mediaTarget.projectName, mediaTarget.id)
                        : formatProjectSelectPrompt(lang, mediaTarget.summary, projects),
                });
            }
        }

        // 7b. Resolve project selection reply against armed PROJECT expectation or open PENDING_PROJECT draft
        if (mediaRefs.length === 0 && projects.length > 0) {
            const memberTickets = await this.domain.listMemberTickets(nodeId, actor.id);
            let projectDraft: CrewTicket | null = null;
            if (expectationValid && activeExpectation!.expecting === 'PROJECT') {
                const candidate = await this.domain.getTicket(nodeId, activeExpectation!.targetTicketId);
                if (candidate && candidate.ownerId === actor.id && candidate.lifecycleState === 'PENDING_PROJECT') {
                    projectDraft = candidate;
                } else if (
                    candidate
                    && candidate.ownerId === actor.id
                    && isEditable(candidate.lifecycleState)
                    && extractStatedHours(text) === null
                ) {
                    // Armed project-move picker on an already-active ticket (e.g. "Change the project on ticket 41" -> "2")
                    const chosen = await this.resolveProjectMention(nodeId, text, lang, projects, 'picker');
                    if (chosen) {
                        const previousHours = candidate.hours;
                        const previousMediaRefs = [...candidate.mediaRefs];
                        const previousLifecycleState = candidate.lifecycleState;
                        const previousRawText = candidate.rawText;
                        const previousSummary = candidate.summary;
                        candidate.scopeRef = chosen.scopeRef;
                        candidate.projectName = chosen.name;
                        candidate.revision += 1;
                        candidate.updatedAt = nowIso;
                        await this.domain.saveTicket(candidate);
                        if (candidate.lifecycleState === 'ACTIVE_TODAY') {
                            await this.domain.syncTimesheetForTicket(candidate);
                        }
                        await this.domain.updateMemberProjectCache(nodeId, actor.id, chosen.scopeRef, nowIso);
                        await this.commitSession(sessionHolder, (s) => {
                            s.pendingTurn = null;
                            s.lastUndoableAction = {
                                ticketId: candidate.id,
                                bucketId: candidate.id,
                                postEditRevision: candidate.revision,
                                previousHours,
                                previousMediaRefs,
                                previousLifecycleState,
                                previousRawText,
                                previousSummary,
                                expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS).toISOString(),
                            };
                            s.shiftReconciled = false;
                        });
                        const evidence = this.buildEvidenceEvent(candidate, source, actor.id, nowIso, correlationKey);
                        await this.storage.appendEvidence(evidence);
                        return finish({
                            handled: true,
                            ticketId: candidate.id,
                            revision: candidate.revision,
                            lifecycleState: candidate.lifecycleState,
                            verdict: { decision: 'ALLOW_FREEFORM' },
                            evidence,
                            reply: lang === 'es'
                                ? `Moví el ticket #${candidate.id} a ${candidate.projectName}.`
                                : `Moved ticket #${candidate.id} to ${candidate.projectName}.`,
                        });
                    }
                }
            }
            if (!projectDraft) {
                projectDraft = [...memberTickets]
                    .reverse()
                    .find((t) => t.effectiveDate === localDate && t.lifecycleState === 'PENDING_PROJECT') ?? null;
            }

            if (projectDraft && extractStatedHours(text) === null) {
                const chosen = await this.resolveProjectMention(nodeId, text, lang, projects, 'picker');
                if (chosen) {
                    const transition = await this.resolvePendingProjectSelection({
                        nodeId,
                        actor,
                        ticketId: projectDraft.id,
                        scopeRef: chosen.scopeRef,
                        projectName: chosen.name,
                        source,
                        correlationKey,
                        now,
                    });
                    if (transition.resolved) {
                        return finish(transition.result);
                    }
                }
            }
        }

        // 7b-2. Implicit project move on the worker's latest ticket today
        //       (e.g. "add to westside project" / "move to RV Home" / "change to westside" without #id)
        if (
            mediaRefs.length === 0
            && projects.length > 0
            && extractStatedHours(text) === null
            && /^(?:change|move|switch|put|add|assign|set|cambia|cambiar|mueve|mover|pon|poner|agrega|agregar)\b/i.test(text)
        ) {
            const targetProject = await this.resolveProjectMention(nodeId, text, lang, projects, 'move');
            const remainingDetail = extractTicketDetailNote(text, projects, targetProject);
            if (targetProject && !remainingDetail) {
                const memberTickets = await this.domain.listMemberTickets(nodeId, actor.id);
                const latestEditable = [...memberTickets]
                    .filter((t) => t.effectiveDate === localDate && isEditable(t.lifecycleState) && t.lifecycleState !== 'PENDING_PROJECT')
                    .sort((a, b) => b.id - a.id)[0] ?? null;
                if (latestEditable) {
                    latestEditable.scopeRef = targetProject.scopeRef;
                    latestEditable.projectName = targetProject.name;
                    latestEditable.revision += 1;
                    latestEditable.updatedAt = nowIso;
                    await this.domain.saveTicket(latestEditable);
                    if (latestEditable.lifecycleState === 'ACTIVE_TODAY') {
                        await this.domain.syncTimesheetForTicket(latestEditable);
                    }
                    await this.domain.updateMemberProjectCache(nodeId, actor.id, targetProject.scopeRef, nowIso);
                    const evidence = this.buildEvidenceEvent(latestEditable, source, actor.id, nowIso, correlationKey);
                    await this.storage.appendEvidence(evidence);
                    return finish({
                        handled: true,
                        ticketId: latestEditable.id,
                        revision: latestEditable.revision,
                        lifecycleState: latestEditable.lifecycleState,
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        evidence,
                        reply: lang === 'es'
                            ? `Moví el ticket #${latestEditable.id} a ${latestEditable.projectName}.`
                            : `Moved ticket #${latestEditable.id} to ${latestEditable.projectName}.`,
                    });
                }
            }
        }

        // 7c. Resolve bare hours reply (or non-hour note while waiting on hours) against open PENDING_HOURS / DRAFTING
        const bareHours = mediaRefs.length === 0 ? parseBareHours(text) : null;
        if (mediaRefs.length === 0) {
            const memberTickets = await this.domain.listMemberTickets(nodeId, actor.id);
            const waitingHours = memberTickets.filter(
                (t) => t.effectiveDate === localDate
                    && !t.isProgressOnly
                    && t.hours === null
                    && (t.lifecycleState === 'PENDING_HOURS' || t.lifecycleState === 'DRAFTING'),
            );

            if (bareHours !== null && waitingHours.length > 0) {
                let chosenTicket: CrewTicket | null = null;
                if (expectationValid && activeExpectation!.expecting === 'HOURS') {
                    chosenTicket = waitingHours.find((t) => t.id === activeExpectation!.targetTicketId) ?? null;
                }
                if (!chosenTicket && waitingHours.length === 1) {
                    chosenTicket = waitingHours[0];
                }

                if (!chosenTicket && waitingHours.length > 1) {
                    const lines = waitingHours.map((t) => `• #${t.id} ${t.summary || t.projectName || ''}`.trim());
                    return finish({
                        handled: true,
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        reply: lang === 'es'
                            ? `Tienes ${waitingHours.length} tickets sin horas:\n${lines.join('\n')}\nResponde con el ticket, por ejemplo "#${waitingHours[0].id} ${formatHours(bareHours)} horas".`
                            : `You have ${waitingHours.length} tickets waiting on hours:\n${lines.join('\n')}\nReply with the ticket, like "#${waitingHours[0].id} ${formatHours(bareHours)} hours".`,
                    });
                }

                if (chosenTicket) {
                    const previousHours = chosenTicket.hours;
                    const previousMediaRefs = [...chosenTicket.mediaRefs];
                    const previousLifecycleState = chosenTicket.lifecycleState;

                    chosenTicket.hours = bareHours;
                    if (turn.messageSid && !chosenTicket.messageSids.includes(turn.messageSid)) {
                        chosenTicket.messageSids.push(turn.messageSid);
                    }

                    const wf = resolveWorkflow(this.config, 'work_log', chosenTicket.workflow);
                    const needsPhoto = wf.template === 'work_log'
                        && wf.additional_required_fields.includes('photo')
                        && chosenTicket.mediaRefs.length === 0;
                    chosenTicket.missingPhoto = needsPhoto;

                    if (!chosenTicket.scopeRef) {
                        chosenTicket.lifecycleState = 'PENDING_PROJECT';
                        chosenTicket.updatedAt = nowIso;
                        await this.domain.saveTicket(chosenTicket);
                        await this.commitSession(sessionHolder, (s) => {
                            s.pendingTurn = {
                                kind: 'expectation',
                                expecting: 'PROJECT',
                                targetTicketId: chosenTicket!.id,
                                targetRevision: chosenTicket!.revision,
                                scopeKind: 'project',
                                scopeRef: '',
                                expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                            } satisfies ArmedExpectation;
                        });
                        return finish({
                            handled: true,
                            ticketId: chosenTicket.id,
                            revision: chosenTicket.revision,
                            lifecycleState: 'PENDING_PROJECT',
                            verdict: { decision: 'ALLOW_FREEFORM' },
                            reply: formatProjectSelectPrompt(lang, chosenTicket.summary, projects),
                        });
                    }

                    if (needsPhoto) {
                        chosenTicket.updatedAt = nowIso;
                        await this.domain.saveTicket(chosenTicket);
                        await this.commitSession(sessionHolder, (s) => {
                            s.pendingTurn = {
                                kind: 'expectation',
                                expecting: 'MEDIA',
                                targetTicketId: chosenTicket!.id,
                                targetRevision: chosenTicket!.revision,
                                scopeKind: 'project',
                                scopeRef: chosenTicket!.scopeRef!,
                                expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                            } satisfies ArmedExpectation;
                        });
                        return finish({
                            handled: true,
                            ticketId: chosenTicket.id,
                            revision: chosenTicket.revision,
                            lifecycleState: chosenTicket.lifecycleState,
                            verdict: { decision: 'ALLOW_FREEFORM' },
                            reply: formatMissingPhotoPrompt(lang, chosenTicket),
                        });
                    }

                    chosenTicket.lifecycleState = 'ACTIVE_TODAY';
                    chosenTicket.revision += 1;
                    chosenTicket.updatedAt = nowIso;
                    await this.domain.saveTicket(chosenTicket);
                    await this.domain.syncTimesheetForTicket(chosenTicket);
                    if (chosenTicket.scopeRef) {
                        await this.domain.updateMemberProjectCache(nodeId, actor.id, chosenTicket.scopeRef, nowIso);
                    }

                    const undoAction: CrewUndoAction = {
                        ticketId: chosenTicket.id,
                        bucketId: chosenTicket.id,
                        postEditRevision: chosenTicket.revision,
                        previousHours,
                        previousMediaRefs,
                        previousLifecycleState,
                        expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS).toISOString(),
                    };
                    await this.commitSession(sessionHolder, (s) => {
                        s.pendingTurn = null;
                        s.lastUndoableAction = undoAction;
                        s.shiftReconciled = false;
                    });

                    const evidence = this.buildEvidenceEvent(chosenTicket, source, actor.id, nowIso, correlationKey);
                    await this.storage.appendEvidence(evidence);

                    return finish({
                        handled: true,
                        ticketId: chosenTicket.id,
                        revision: chosenTicket.revision,
                        lifecycleState: 'ACTIVE_TODAY',
                        verdict: { decision: 'ALLOW_FREEFORM' },
                        evidence,
                        reply: formatCommittedWorkReply(lang, chosenTicket),
                    });
                }
            }

            // Non-hour quantity note (e.g. "Used 3 brackets") while 1 ticket is actively waiting on hours
            if (bareHours === null && extractStatedHours(text) === null && waitingHours.length === 1 && !isProgressOnly(text)) {
                const openTicket = waitingHours[0];
                openTicket.rawText = [openTicket.rawText, text].filter(Boolean).join('\n');
                openTicket.updatedAt = nowIso;
                await this.domain.saveTicket(openTicket);
                return finish({
                    handled: true,
                    ticketId: openTicket.id,
                    revision: openTicket.revision,
                    lifecycleState: openTicket.lifecycleState,
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    reply: formatMissingHoursPrompt(lang, openTicket.projectName, openTicket.id),
                });
            }
        }

        // 8. Trivial non-work greetings with no media
        if (mediaRefs.length === 0 && isGreetingMessage(text)) {
            return { handled: false, reply: '' };
        }

        // An explicit answer can use a single open relay after pending work has had priority.
        if (!replyToProviderId && mediaRefs.length === 0 && audioRefs.length === 0
            && /^(?:yes|no|yep|nope|absolutely|sí|si|claro)[.!?]*$/i.test(text)) {
            const relay = await turn.tryBareRelayReply?.();
            if (relay) return relay;
        }

        // 9. New crew intake: progress-only report, photo burst start, or work_log
        const statedHours = extractStatedHours(text);
        const blocker = extractBlockerSignal(text);
        const readiness = extractReadinessSignal(text);
        const progressOnly = statedHours === null && mediaRefs.length === 0 && isProgressOnly(text);
        const summary = extractWorkSummary(text, projects);

        const scopeResolution = await this.resolveActorScope(nodeId, actor, text, projects, now);
        const resolvedScope = scopeResolution.resolved;

        const workflowPin = pinWorkflow(this.config, 'work_log');
        const workflowDef = resolveWorkflow(this.config, 'work_log', workflowPin);
        const requiresPhoto = !progressOnly
            && workflowDef.template === 'work_log'
            && workflowDef.additional_required_fields.includes('photo');
        const missingPhoto = requiresPhoto && mediaRefs.length === 0;

        // 9A. Progress-only report (zero labor hours on timesheet, hours: null on EvidenceEvent)
        if (progressOnly) {
            if (!resolvedScope) {
                const draft = await this.domain.createTicket({
                    nodeId,
                    ownerId: actor.id,
                    scopeRef: null,
                    projectName: null,
                    lifecycleState: 'PENDING_PROJECT',
                    revision: 0,
                    workflow: workflowPin,
                    summary,
                    rawText: text,
                    hours: null,
                    mediaRefs: [...mediaRefs],
                    audioRefs: [...audioRefs],
                    messageSids: turn.messageSid ? [turn.messageSid] : [],
                    effectiveDate: localDate,
                    isProgressOnly: true,
                    missingPhoto: false,
                    blocker,
                    readiness,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                });
                await this.commitSession(sessionHolder, (s) => {
                    s.pendingTurn = {
                        kind: 'expectation',
                        expecting: 'PROJECT',
                        targetTicketId: draft.id,
                        targetRevision: 0,
                        scopeKind: 'project',
                        scopeRef: '',
                        expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                    } satisfies ArmedExpectation;
                });
                return finish({
                    handled: true,
                    ticketId: draft.id,
                    revision: 0,
                    lifecycleState: 'PENDING_PROJECT',
                    verdict: { decision: 'ALLOW_FREEFORM' },
                    reply: formatProjectSelectPrompt(lang, summary, projects, scopeResolution.unmatchedSiteName),
                });
            }

            const committed = await this.domain.createTicket({
                nodeId,
                ownerId: actor.id,
                scopeRef: resolvedScope.scopeRef,
                projectName: resolvedScope.name,
                lifecycleState: 'ACTIVE_TODAY',
                revision: 1,
                workflow: workflowPin,
                summary,
                rawText: text,
                hours: null,
                mediaRefs: [...mediaRefs],
                audioRefs: [...audioRefs],
                messageSids: turn.messageSid ? [turn.messageSid] : [],
                effectiveDate: localDate,
                isProgressOnly: true,
                missingPhoto: false,
                blocker,
                readiness,
                createdAt: nowIso,
                updatedAt: nowIso,
            });
            await this.domain.syncTimesheetForTicket(committed);
            await this.domain.updateMemberProjectCache(nodeId, actor.id, resolvedScope.scopeRef, nowIso);

            const evidence = this.buildEvidenceEvent(committed, source, actor.id, nowIso, correlationKey);
            await this.storage.appendEvidence(evidence);

            return finish({
                handled: true,
                ticketId: committed.id,
                revision: 1,
                lifecycleState: 'ACTIVE_TODAY',
                verdict: { decision: 'ALLOW_FREEFORM' },
                evidence,
                reply: formatProgressReply(lang, committed),
            });
        }

        // 9B. Photo burst start (photo(s) with no stated hours -> open DRAFTING ticket)
        if (mediaRefs.length > 0 && statedHours === null) {
            const draft = await this.domain.createTicket({
                nodeId,
                ownerId: actor.id,
                scopeRef: resolvedScope?.scopeRef ?? null,
                projectName: resolvedScope?.name ?? null,
                lifecycleState: 'DRAFTING',
                revision: 0,
                workflow: workflowPin,
                summary,
                rawText: text,
                hours: null,
                mediaRefs: Array.from(new Set(mediaRefs)),
                audioRefs: [...audioRefs],
                messageSids: turn.messageSid ? [turn.messageSid] : [],
                effectiveDate: localDate,
                isProgressOnly: false,
                missingPhoto: false,
                blocker,
                readiness,
                createdAt: nowIso,
                updatedAt: nowIso,
            });
            if (resolvedScope) {
                await this.domain.updateMemberProjectCache(nodeId, actor.id, resolvedScope.scopeRef, nowIso);
            }

            return finish({
                handled: true,
                ticketId: draft.id,
                revision: 0,
                lifecycleState: 'DRAFTING',
                verdict: { decision: 'ALLOW_FREEFORM' },
                reply: lang === 'es'
                    ? `Foto recibida en borrador #${draft.id}.`
                    : `Photo saved on draft #${draft.id}.`,
            });
        }

        // 9B-guard. Allowlist gate: only create a work-log ticket when the turn has a concrete
        // deterministic work signal (stated hours, photo media, progress/blocker/readiness,
        // or a standalone voice note whose transcript actually describes field work / site)
        // OR Jev System 1 explicitly verified it as a field work report.
        const isStandaloneVoice = audioRefs.length > 0 && mediaRefs.length === 0;
        const voiceHasWorkSignal = isStandaloneVoice && (
            matchProjectInText(text, projects) !== null
            || STANDALONE_VOICE_WORK_RE.test(text)
        );
        const hasConcreteWorkSignal =
            statedHours !== null
            || mediaRefs.length > 0
            || progressOnly
            || voiceHasWorkSignal;
        if (!hasConcreteWorkSignal && turn.workLogVerified !== true) {
            if (!replyToProviderId && mediaRefs.length === 0 && audioRefs.length === 0) {
                const relay = await turn.tryBareRelayReply?.();
                if (relay) return relay;
            }
            return finish({
                handled: true,
                nonWorkChatter: true,
                verdict: { decision: 'ALLOW_FREEFORM' },
                reply: isStandaloneVoice ? formatUnrecognizedVoiceReply(lang, text) : formatNonWorkReply(lang),
            });
        }

        // 9C. Labor work_log missing project
        if (!resolvedScope) {
            const draft = await this.domain.createTicket({
                nodeId,
                ownerId: actor.id,
                scopeRef: null,
                projectName: null,
                lifecycleState: 'PENDING_PROJECT',
                revision: 0,
                workflow: workflowPin,
                summary,
                rawText: text,
                hours: statedHours,
                mediaRefs: Array.from(new Set(mediaRefs)),
                audioRefs: [...audioRefs],
                messageSids: turn.messageSid ? [turn.messageSid] : [],
                effectiveDate: localDate,
                isProgressOnly: false,
                missingPhoto,
                blocker,
                readiness,
                createdAt: nowIso,
                updatedAt: nowIso,
            });
            await this.commitSession(sessionHolder, (s) => {
                s.pendingTurn = {
                    kind: 'expectation',
                    expecting: 'PROJECT',
                    targetTicketId: draft.id,
                    targetRevision: 0,
                    scopeKind: 'project',
                    scopeRef: '',
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                } satisfies ArmedExpectation;
            });
            return finish({
                handled: true,
                ticketId: draft.id,
                revision: 0,
                lifecycleState: 'PENDING_PROJECT',
                verdict: { decision: 'ALLOW_FREEFORM' },
                reply: formatProjectSelectPrompt(lang, summary, projects, scopeResolution.unmatchedSiteName),
            });
        }

        // 9D. Labor work_log missing hours (never defaults to 8h)
        if (statedHours === null) {
            const draft = await this.domain.createTicket({
                nodeId,
                ownerId: actor.id,
                scopeRef: resolvedScope.scopeRef,
                projectName: resolvedScope.name,
                lifecycleState: 'PENDING_HOURS',
                revision: 0,
                workflow: workflowPin,
                summary,
                rawText: text,
                hours: null,
                mediaRefs: Array.from(new Set(mediaRefs)),
                audioRefs: [...audioRefs],
                messageSids: turn.messageSid ? [turn.messageSid] : [],
                effectiveDate: localDate,
                isProgressOnly: false,
                missingPhoto,
                blocker,
                readiness,
                createdAt: nowIso,
                updatedAt: nowIso,
            });
            await this.domain.updateMemberProjectCache(nodeId, actor.id, resolvedScope.scopeRef, nowIso);
            await this.commitSession(sessionHolder, (s) => {
                s.pendingTurn = {
                    kind: 'expectation',
                    expecting: 'HOURS',
                    targetTicketId: draft.id,
                    targetRevision: 0,
                    scopeKind: 'project',
                    scopeRef: resolvedScope.scopeRef,
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                } satisfies ArmedExpectation;
            });
            return finish({
                handled: true,
                ticketId: draft.id,
                revision: 0,
                lifecycleState: 'PENDING_HOURS',
                verdict: { decision: 'ALLOW_FREEFORM' },
                reply: formatMissingHoursPrompt(lang, resolvedScope.name, draft.id),
            });
        }

        // 9E. Labor work_log has hours + project, but pinned workflow requires a photo
        if (missingPhoto) {
            const draft = await this.domain.createTicket({
                nodeId,
                ownerId: actor.id,
                scopeRef: resolvedScope.scopeRef,
                projectName: resolvedScope.name,
                lifecycleState: 'DRAFTING',
                revision: 0,
                workflow: workflowPin,
                summary,
                rawText: text,
                hours: statedHours,
                mediaRefs: [],
                audioRefs: [...audioRefs],
                messageSids: turn.messageSid ? [turn.messageSid] : [],
                effectiveDate: localDate,
                isProgressOnly: false,
                missingPhoto: true,
                blocker,
                readiness,
                createdAt: nowIso,
                updatedAt: nowIso,
            });
            await this.domain.updateMemberProjectCache(nodeId, actor.id, resolvedScope.scopeRef, nowIso);
            await this.commitSession(sessionHolder, (s) => {
                s.pendingTurn = {
                    kind: 'expectation',
                    expecting: 'MEDIA',
                    targetTicketId: draft.id,
                    targetRevision: 0,
                    scopeKind: 'project',
                    scopeRef: resolvedScope.scopeRef,
                    expiresAt: new Date(now.getTime() + EXPECTATION_WINDOW_MS).toISOString(),
                } satisfies ArmedExpectation;
            });
            return finish({
                handled: true,
                ticketId: draft.id,
                revision: 0,
                lifecycleState: 'DRAFTING',
                verdict: { decision: 'ALLOW_FREEFORM' },
                reply: formatMissingPhotoPrompt(lang, draft),
            });
        }

        // 9F. Complete labor work_log -> commit ticket, timesheet entry, undo receipt, and EvidenceEvent
        const committed = await this.domain.createTicket({
            nodeId,
            ownerId: actor.id,
            scopeRef: resolvedScope.scopeRef,
            projectName: resolvedScope.name,
            lifecycleState: 'ACTIVE_TODAY',
            revision: 1,
            workflow: workflowPin,
            summary,
            rawText: text,
            hours: statedHours,
            mediaRefs: Array.from(new Set(mediaRefs)),
            audioRefs: [...audioRefs],
            messageSids: turn.messageSid ? [turn.messageSid] : [],
            effectiveDate: localDate,
            isProgressOnly: false,
            missingPhoto: false,
            blocker,
            readiness,
            createdAt: nowIso,
            updatedAt: nowIso,
        });
        await this.domain.syncTimesheetForTicket(committed);
        await this.domain.updateMemberProjectCache(nodeId, actor.id, resolvedScope.scopeRef, nowIso);

        const undoAction: CrewUndoAction = {
            ticketId: committed.id,
            bucketId: committed.id,
            postEditRevision: 1,
            previousHours: null,
            previousMediaRefs: [],
            previousLifecycleState: 'DRAFTING',
            expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS).toISOString(),
        };
        await this.commitSession(sessionHolder, (s) => {
            s.pendingTurn = null;
            s.lastUndoableAction = undoAction;
            s.shiftReconciled = false;
        });

        const evidence = this.buildEvidenceEvent(committed, source, actor.id, nowIso, correlationKey);
        await this.storage.appendEvidence(evidence);

        return finish({
            handled: true,
            ticketId: committed.id,
            revision: 1,
            lifecycleState: 'ACTIVE_TODAY',
            verdict: { decision: 'ALLOW_FREEFORM' },
            evidence,
            reply: formatCommittedWorkReply(lang, committed),
        });
    }
}

// ============================================================================
// POSTGRESQL WEBHOOK HANDLER FOR M5 (src/controllers/webhook.ts)
// ============================================================================

export interface CrewWebhookMember {
    id: number;
    company_id: number;
    full_name?: string | null;
    name?: string | null;
    phone_number?: string | null;
    role?: string | null;
    member_kind?: string | null;
    language_preference?: string | null;
    last_confirmed_project_id?: number | null;
    project_confirmed_at?: Date | string | null;
}

export interface CrewWebhookTurn {
    sql: Sql;
    storage?: HarnessStorage;
    member: CrewWebhookMember;
    text: string;
    imageUrls?: string[];
    audioUrls?: string[];
    transcripts?: string[];
    source?: 'whatsapp' | 'sms';
    sourceProvider?: SourceRef['provider'];
    accountId?: string;
    messageSid?: string | null;
    replyToProviderId?: string;
    correlationKey?: string;
    resolveActiveTicketRelay?: (sql: TransactionSql) => Promise<{ ticketId: number; question: string } | null>;
    tryRelayReply?: (sql: TransactionSql, receipt: InboundReceipt) => Promise<{ reply: string; effectKey: string; foremanName?: string } | null>;
    onTicketUpdated?: (
        sql: TransactionSql,
        receipt: InboundReceipt,
        info: ExplicitTicketUpdateInfo,
    ) => Promise<{ reply: string; effectKey: string; foremanName?: string } | null>;
    workLogVerified?: boolean;
    /** Pre-loaded node timezone from caller (avoids re-querying nodes.timezone in the same turn). */
    prefetchedTimeZone?: string | null;
    /** When true, caller already recorded the inbound receipt on `messageSid` in this turn. */
    receiptAlreadyRecorded?: boolean;
    /** When true, caller already loaded the authoritative active member row in this turn. */
    skipMemberRefetch?: boolean;
    publicBaseUrl?: string;
    resolveProjectWithJev?: ProjectJevMatcher;
    config?: ConstructionConfig;
    now?: Date;
}

export type CrewWebhookResult = CrewTurnResult;

let cachedMediaJobsTableExists: boolean | null = null;
let cachedLocationTokensTableExists: boolean | null = null;
const nodeGpsCache = new Map<number, { enabled: boolean; expiresAt: number }>();
const NODE_GPS_CACHE_TTL_MS = 60_000;

export function clearNodeGpsCache(nodeId?: number): void {
    if (nodeId === undefined) nodeGpsCache.clear();
    else nodeGpsCache.delete(nodeId);
}

/**
 * Webhook entry point for M5 (`src/controllers/webhook.ts`).
 *
 * Executes crew intake, session updates, `buckets`/`txns` mutations, `evidence_events`,
 * and `inbound_receipts` atomically via `PostgresHarnessStorage.processReceipt`.
 */
export async function handleCrewWebhookTurn(input: CrewWebhookTurn): Promise<CrewWebhookResult> {
    const now = input.now ?? new Date();
    const imageUrls = input.imageUrls ?? [];
    const audioUrls = input.audioUrls ?? [];
    const text = input.text.trim();
    const nodeId = input.member.company_id;

    if ((!text && imageUrls.length === 0 && audioUrls.length === 0)
        || (!input.replyToProviderId && imageUrls.length === 0 && audioUrls.length === 0 && isGreetingMessage(text))) {
        return { handled: false, reply: '' };
    }

    const actor: CrewMemberProfile = {
        id: input.member.id,
        nodeId,
        name: input.member.full_name ?? input.member.name ?? `Member #${input.member.id}`,
        role: input.member.member_kind ?? input.member.role ?? 'worker',
        language: langOf(input.member.language_preference),
        phone: input.member.phone_number ?? undefined,
        lastConfirmedScopeRef: input.member.last_confirmed_project_id != null
            ? String(input.member.last_confirmed_project_id)
            : null,
        projectConfirmedAt: input.member.project_confirmed_at
            ? new Date(input.member.project_confirmed_at).toISOString()
            : null,
    };

    const resolveProjectWithJev: ProjectJevMatcher | undefined = input.resolveProjectWithJev
        ?? (process.env.NODE_ENV !== 'test' ? matchProjectWithJev : undefined);

    if (input.storage) {
        const domain = new PostgresCrewDomainStore(input.sql, {
            source: input.source ?? 'whatsapp',
            fromPhone: actor.phone,
        });
        const coordinator = new CrewCoordinator({
            storage: input.storage,
            domain,
            config: input.config,
            resolveProjectWithJev,
        });
        return coordinator.processTurn({
            nodeId,
            actor,
            text,
            mediaRefs: imageUrls,
            audioRefs: audioUrls,
            messageSid: input.messageSid,
            source: input.messageSid
                ? { provider: input.sourceProvider ?? 'twilio', accountId: input.accountId ?? `node-${nodeId}`, eventId: input.messageSid }
                : undefined,
            replyToProviderId: input.replyToProviderId,
            correlationKey: input.correlationKey,
            workLogVerified: input.workLogVerified,
            now,
        });
    }

    const pgStorage = new PostgresHarnessStorage(input.sql);

    if (!input.messageSid) {
        return pgStorage.withTransaction(async (txStorage, tx) => {
            // Serialize concurrent turns (e.g. multi-photo WhatsApp bursts) per actor.
            await tx`SELECT pg_advisory_xact_lock(${nodeId}, ${actor.id})`;
            const domain = new PostgresCrewDomainStore(tx as unknown as Sql, {
                source: input.source ?? 'whatsapp',
                fromPhone: actor.phone,
            });
            const coordinator = new CrewCoordinator({
                storage: txStorage,
                domain,
                config: input.config,
                resolveProjectWithJev,
            });
            const result = await coordinator.processTurn({
                nodeId,
                actor,
                text,
                mediaRefs: imageUrls,
                audioRefs: audioUrls,
                replyToProviderId: input.replyToProviderId,
                correlationKey: input.correlationKey,
                workLogVerified: input.workLogVerified,
                now,
            });
            return maybeAttachLocationPrompt(tx as unknown as Sql, {
                nodeId,
                actor,
                result,
                text,
                publicBaseUrl: input.publicBaseUrl,
                now,
            });
        });
    }

    const tenant: Tenant = { nodeId, packId: 'construction' };
    const source: SourceRef = {
        provider: input.sourceProvider ?? 'twilio',
        accountId: input.accountId ?? `node-${nodeId}`,
        eventId: input.messageSid,
    };
    const receipt: InboundReceipt = {
        nodeId,
        packId: 'construction',
        version: 1,
        source,
        actorId: actor.id,
        receivedAt: now.toISOString(),
        text,
        mediaRefs: [...imageUrls],
        ...(input.replyToProviderId ? { replyToProviderId: input.replyToProviderId } : {}),
        ...(input.correlationKey ? { correlationKey: input.correlationKey } : {}),
    };

    if (!input.receiptAlreadyRecorded) {
        const recorded = await pgStorage.recordReceipt(receipt);
        if (recorded.state === 'processed') {
            return {
                handled: true,
                duplicate: true,
                reply: recorded.acknowledgement ?? '',
            };
        }
    }

    let capturedResult: CrewTurnResult | null = null;
    let mediaJobEnqueued = false;
    const processed = await pgStorage.processReceipt(tenant, source, async (lockedReceipt, txStorage, tx) => {
        // Serialize concurrent webhooks for the same worker (e.g. 3-photo WhatsApp bursts
        // delivered simultaneously) so follow-up photos always see the first photo's ticket.
        await tx`SELECT pg_advisory_xact_lock(${nodeId}, ${actor.id})`;
        // When the webhook records the receipt before voice transcription, lockedReceipt.text
        // may still be empty while `text` holds the normalized transcript for this turn.
        const effectiveReceipt: InboundReceipt =
            !lockedReceipt.text && text
                ? { ...lockedReceipt, text, mediaRefs: [...imageUrls] }
                : lockedReceipt;
        const finishRelayReply = async (): Promise<CrewTurnResult | null> => {
            const relay = await input.tryRelayReply?.(tx, effectiveReceipt);
            if (!relay) return null;
            const { reply, effectKey } = relay;
            await recordTurnCommitment(txStorage, {
                ...tenant, version: 1, source, actorId: actor.id, decidedBy: 'pack_handler',
                command: 'relay_reply', status: 'handled', reply, effectKeys: [effectKey], createdAt: effectiveReceipt.receivedAt,
            });
            return { handled: true, reply };
        };
        // Pure quote-replies (without an explicit #ticket update) forward straight to the foreman.
        // If the worker referenced a #ticket (e.g. "details on #2, added rebars" + photo), let
        // processTurn apply the ticket update first and then forward the update to the foreman below.
        if (effectiveReceipt.replyToProviderId && ticketIdFromText(effectiveReceipt.text) === null) {
            const relay = await finishRelayReply();
            if (relay) {
                capturedResult = relay;
                return relay.reply;
            }
        }
        const domain = new PostgresCrewDomainStore(tx as unknown as Sql, {
            source: input.source ?? 'whatsapp',
            fromPhone: actor.phone,
        });
        // Run turn against a proxy storage that skips re-recording/re-completing the outer locked receipt,
        // letting PostgresHarnessStorage.processReceipt complete it atomically at transaction commit.
        const innerStorage: HarnessStorage = {
            recordReceipt: async () => ({ receipt: effectiveReceipt, state: 'pending', acknowledgement: null }),
            completeReceipt: async () => true,
            appendEvidence: (ev) => txStorage.appendEvidence(ev),
            listEvidence: (sc) => txStorage.listEvidence(sc),
            listGoals: (sc) => txStorage.listGoals(sc),
            saveGoal: (g, exp) => txStorage.saveGoal(g, exp),
            getSession: (k) => txStorage.getSession(k),
            saveSession: (s, exp) => txStorage.saveSession(s, exp),
            enqueue: (intent) => txStorage.enqueue(intent),
            claimDueIntents: (t, n, l, lim, key) => txStorage.claimDueIntents(t, n, l, lim, key),
            completeIntent: (c, n, r, retry) => txStorage.completeIntent(c, n, r, retry),
            appendTurnCommitment: (commitment) => txStorage.appendTurnCommitment(commitment),
        };
        const coordinator = new CrewCoordinator({
            storage: innerStorage,
            domain,
            config: input.config,
            resolveProjectWithJev,
        });
        const tTurn = Date.now();
        capturedResult = await coordinator.processTurn({
            receipt: effectiveReceipt,
            actor,
            audioRefs: audioUrls,
            workLogVerified: input.workLogVerified,
            prefetchedTimeZone: input.prefetchedTimeZone,
            skipMemberRefetch: input.skipMemberRefetch,
            now: new Date(effectiveReceipt.receivedAt),
            tryBareRelayReply: input.tryRelayReply ? finishRelayReply : undefined,
            resolveActiveTicketRelay: input.resolveActiveTicketRelay
                ? () => input.resolveActiveTicketRelay!(tx)
                : undefined,
        });
        const turnMs = Date.now() - tTurn;
        if (capturedResult.handled && capturedResult.explicitTicketUpdate && input.onTicketUpdated) {
            const forwarded = await input.onTicketUpdated(tx, effectiveReceipt, capturedResult.explicitTicketUpdate);
            if (forwarded) {
                const boss = forwarded.foremanName || (actor.language === 'es' ? 'tu capataz' : 'your foreman');
                const suffix = actor.language === 'es'
                    ? ` También le avisé a ${boss}.`
                    : ` Also let ${boss} know.`;
                capturedResult = {
                    ...capturedResult,
                    reply: capturedResult.reply ? `${capturedResult.reply}${suffix}` : forwarded.reply,
                };
            }
        }
        const tMedia = Date.now();
        let prefetchedTicket: { project_id: number | null; raw_text: string | null; summary: string | null } | null = null;
        if (capturedResult.ticketId && input.transcripts && input.transcripts.length > 0) {
            const cleanTranscripts = input.transcripts.filter(Boolean);
            if (cleanTranscripts.length > 0) {
                const [updatedRow] = await tx<{ project_id: number | null; raw_text: string | null; summary: string | null }[]>`
                    UPDATE buckets
                    SET transcripts = (
                        SELECT COALESCE(jsonb_agg(DISTINCT val), '[]'::jsonb)::text
                        FROM jsonb_array_elements_text(
                            COALESCE(NULLIF(buckets.transcripts, '')::jsonb, '[]'::jsonb) || ${JSON.stringify(cleanTranscripts)}::jsonb
                        ) AS t(val)
                    ),
                    updated_at = NOW()
                    WHERE id = ${capturedResult.ticketId} AND node_id = ${nodeId}
                    RETURNING project_id, raw_text, summary
                `;
                prefetchedTicket = updatedRow ?? null;
            }
        }
        if (capturedResult.ticketId && (imageUrls.length > 0 || audioUrls.length > 0)) {
            if (cachedMediaJobsTableExists !== true) {
                const [mediaTable] = await tx<{ available: boolean }[]>`
                    SELECT to_regclass('public.media_jobs') IS NOT NULL AS available
                `;
                cachedMediaJobsTableExists = Boolean(mediaTable?.available);
            }
            if (cachedMediaJobsTableExists) {
                const ticket = prefetchedTicket
                    ? {
                        scopeRef: prefetchedTicket.project_id ? String(prefetchedTicket.project_id) : '0',
                        rawText: prefetchedTicket.raw_text,
                        summary: prefetchedTicket.summary,
                    }
                    : await domain.getTicket(nodeId, capturedResult.ticketId);
                mediaJobEnqueued = await new PostgresMediaJobQueue(tx).enqueue({
                    nodeId,
                    packId: 'construction',
                    scopeKind: 'project',
                    scopeRef: ticket?.scopeRef ?? '0',
                    source,
                    bucketId: capturedResult.ticketId,
                    actorId: actor.id,
                    rawText: (effectiveReceipt.text || ticket?.rawText || ticket?.summary || '').trim(),
                    imageUrls: [...imageUrls],
                    audioUrls: [...audioUrls],
                });
            }
        }
        const mediaMs = Date.now() - tMedia;
        const tGoal = Date.now();
        // When the Supabase `process-bucket` Edge Function will handle this ticket's media job,
        // let it run goal linking co-located with Postgres instead of calling the LLM inside this open tx.
        if (!(mediaJobEnqueued && process.env.NODE_ENV !== 'test' && isEdgeBucketProcessorEnabled())) {
            capturedResult = await reconcileBucketGoalLinkOnTurn(tx as unknown as Sql, {
                nodeId,
                actor,
                result: capturedResult,
                text: effectiveReceipt.text,
                now: new Date(effectiveReceipt.receivedAt),
            });
        }
        const goalMs = Date.now() - tGoal;
        const tLoc = Date.now();
        capturedResult = await maybeAttachLocationPrompt(tx as unknown as Sql, {
            nodeId,
            actor,
            result: capturedResult,
            text: effectiveReceipt.text,
            publicBaseUrl: input.publicBaseUrl,
            now: new Date(effectiveReceipt.receivedAt),
        });
        const locMs = Date.now() - tLoc;
        console.log(`[CREW TIMING] turn=${turnMs}ms media=${mediaMs}ms goal=${goalMs}ms loc=${locMs}ms edgeJob=${mediaJobEnqueued}`);
        return capturedResult.reply;
    });

    // Media copy, Whisper/Vision extraction, and goal linking run inside the Supabase
    // `process-bucket` Edge Function via the Postgres `AFTER INSERT` trigger.
    // Set MEDIA_JOBS_RUNNER=node to fall back to the in-process Node worker.
    if (mediaJobEnqueued && process.env.NODE_ENV !== 'test' && !isEdgeBucketProcessorEnabled()) {
        void processDueMediaJobsFromSql(input.sql, tenant, { limit: 3 }).catch((err) => {
            console.error('[HarnessMedia] Immediate post-intake media drain failed:', err);
        });
    }

    if (capturedResult) {
        return capturedResult;
    }
    return {
        handled: true,
        duplicate: true,
        reply: processed?.acknowledgement ?? '',
    };
}

async function applyLocationCarryForwardOnBucket(
    sql: Sql | TransactionSql,
    params: {
        nodeId: number;
        memberId: number;
        bucketId: number;
        projectId: number;
        localDate: string;
    },
): Promise<'inherited' | 'switched' | 'none'> {
    const [tbl] = await sql<{ available: boolean }[]>`
        SELECT to_regclass('public.location_check_tokens') IS NOT NULL AS available
    `;
    if (!tbl?.available) return 'none';

    const [memberRow] = await sql<{
        last_site_check_project_id: number | null;
        last_site_check_bucket_id: number | null;
        last_site_check_at: Date | string | null;
        last_site_check_date: string | null;
    }[]>`
        SELECT last_site_check_project_id, last_site_check_bucket_id, last_site_check_at, last_site_check_date
        FROM members
        WHERE id = ${params.memberId} AND company_id = ${params.nodeId}
        LIMIT 1
    `;
    if (!memberRow) return 'none';

    if (
        memberRow.last_site_check_project_id === params.projectId
        && memberRow.last_site_check_date === params.localDate
        && memberRow.last_site_check_bucket_id !== null
    ) {
        // Carry forward audit reference ONLY — never copy raw latitude/longitude onto inherited tickets.
        await sql`
            UPDATE buckets
            SET location_status = 'confirmed',
                location_source = 'inherited',
                location_inherited_from_bucket_id = ${memberRow.last_site_check_bucket_id},
                location_captured_at = ${memberRow.last_site_check_at},
                latitude = NULL,
                longitude = NULL
            WHERE id = ${params.bucketId}
              AND node_id = ${params.nodeId}
              AND COALESCE(location_status, 'not_confirmed') = 'not_confirmed'
              AND location_source IS NULL
        `;
        return 'inherited';
    }

    if (
        memberRow.last_site_check_project_id !== null
        && memberRow.last_site_check_project_id !== params.projectId
    ) {
        // Worker switched to a different job: clear the prior job's carry-forward pointer.
        await sql`
            UPDATE members
            SET last_site_check_project_id = NULL,
                last_site_check_bucket_id = NULL,
                last_site_check_at = NULL,
                last_site_check_date = NULL
            WHERE id = ${params.memberId} AND company_id = ${params.nodeId}
        `;
        return 'switched';
    }

    return 'none';
}

async function reconcileBucketGoalLinkOnTurn(
    sql: Sql,
    params: {
        nodeId: number;
        actor: CrewMemberProfile;
        result: CrewTurnResult;
        text: string;
        now: Date;
    },
): Promise<CrewTurnResult> {
    const { nodeId, actor, result, text, now } = params;
    if (!result.handled || result.duplicate || !result.ticketId) {
        return result;
    }

    try {
        if (isUndoMessage(text)) {
            await revertGoalEventsForBucket(sql, nodeId, result.ticketId);
            return result;
        }

        if (result.lifecycleState === 'PENDING_PROJECT') {
            return result;
        }

        const linked = await linkBucketToSiteGoals(
            sql,
            {
                nodeId,
                bucketId: result.ticketId,
                actorMemberId: actor.id,
            },
            { now },
        );

        if (!linked.matched || !linked.primaryMatch || !result.reply) {
            return result;
        }

        return {
            ...result,
            reply: decorateReplyWithGoalMatch(result.reply, linked.primaryMatch, langOf(actor.language)),
        };
    } catch (err) {
        console.warn('[GoalLinker] Turn reconciliation skipped:', err instanceof Error ? err.message : err);
        return result;
    }
}

async function maybeAttachLocationPrompt(
    sql: Sql | TransactionSql,
    params: {
        nodeId: number;
        actor: CrewMemberProfile;
        result: CrewTurnResult;
        text: string;
        publicBaseUrl?: string;
        now: Date;
    },
): Promise<CrewTurnResult> {
    const { nodeId, actor, result, text, publicBaseUrl, now } = params;
    if (
        !result.handled
        || result.duplicate
        || !result.ticketId
        || !result.reply
        || result.explicitTicketUpdate
        || isUndoMessage(text)
    ) {
        return result;
    }

    // Global opt-in kill-switch: GPS site checks are optional and off when explicitly disabled.
    const envGps = (process.env.GPS_SITE_CHECK_ENABLED ?? '').trim().toLowerCase();
    if (envGps === 'false' || envGps === '0' || envGps === 'off') return result;

    // Fast 0ms short-circuit when this company already has GPS site checks disabled.
    const cachedGps = nodeGpsCache.get(nodeId);
    if (cachedGps && cachedGps.expiresAt > Date.now() && !cachedGps.enabled) {
        return result;
    }

    if (cachedLocationTokensTableExists !== true) {
        const [tbl] = await sql<{ available: boolean }[]>`
            SELECT to_regclass('public.location_check_tokens') IS NOT NULL AS available
        `;
        cachedLocationTokensTableExists = Boolean(tbl?.available);
    }
    if (!cachedLocationTokensTableExists) return result;

    // Fetch node GPS flag, member consent state, and geocoded project check in a single round-trip.
    const [ctxRow] = await sql<{
        gps_site_check_enabled: boolean | null;
        timezone: string | null;
        location_consent_at: Date | string | null;
        location_consent_version: string | null;
        last_site_check_prompted_project_id: number | null;
        last_site_check_prompted_date: string | null;
    }[]>`
        SELECT
            n.gps_site_check_enabled,
            n.timezone,
            m.location_consent_at,
            m.location_consent_version,
            m.last_site_check_prompted_project_id,
            m.last_site_check_prompted_date
        FROM nodes n
        JOIN members m ON m.company_id = n.id AND m.id = ${actor.id}
        WHERE n.id = ${nodeId}
        LIMIT 1
    `;
    nodeGpsCache.set(nodeId, {
        enabled: Boolean(ctxRow?.gps_site_check_enabled),
        expiresAt: Date.now() + NODE_GPS_CACHE_TTL_MS,
    });
    if (!ctxRow?.gps_site_check_enabled) return result;
    const node = { gps_site_check_enabled: ctxRow.gps_site_check_enabled, timezone: ctxRow.timezone };
    const memberRow = ctxRow;
    // Respect explicit opt-out ('revoked'); active workers who have not opted out yet
    // receive the optional link and complete one-time consent directly on the /loc/:token page.
    if (memberRow.location_consent_version === 'revoked') return result;

    const geocodedProjects = await sql<{ id: number }[]>`
        SELECT id
        FROM projects
        WHERE node_id = ${nodeId}
          AND is_active = true
          AND latitude IS NOT NULL
          AND longitude IS NOT NULL
    `;
    if (geocodedProjects.length === 0) return result;

    const localDate = zonedDayBounds(node.timezone || 'UTC', now).label;
    const lang = langOf(actor.language);

    // Picker mode: PENDING_PROJECT draft with at least 1 geocoded job site
    if (result.lifecycleState === 'PENDING_PROJECT') {
        const minted = await mintLocationCheckToken(sql, {
            nodeId,
            memberId: actor.id,
            bucketId: result.ticketId,
            mode: 'picker',
            expectedProjectId: null,
            expectedTicketRevision: result.revision ?? 1,
            publicBaseUrl,
            now,
        });
        if (!minted) return result;

        await sql`
            UPDATE members
            SET last_site_check_prompted_date = ${localDate}
            WHERE id = ${actor.id} AND company_id = ${nodeId}
        `;
        return {
            ...result,
            reply: `${result.reply}\n${formatLocationPromptLine({ mode: 'picker', url: minted.url, language: lang })}`,
        };
    }

    // Confirm mode: newly committed ACTIVE_TODAY ticket on a geocoded site
    if (result.lifecycleState === 'ACTIVE_TODAY') {
        const [bucket] = await sql<{
            id: number;
            project_id: number | null;
            location_status: string | null;
            location_source: string | null;
        }[]>`
            SELECT id, project_id, location_status, location_source
            FROM buckets
            WHERE id = ${result.ticketId} AND node_id = ${nodeId}
            LIMIT 1
        `;
        if (!bucket || bucket.project_id === null) return result;

        // Ensure carry-forward / job-switch runs for tickets whose project was just resolved (e.g. WhatsApp "1").
        if ((bucket.location_status ?? 'not_confirmed') === 'not_confirmed' && !bucket.location_source) {
            const cf = await applyLocationCarryForwardOnBucket(sql, {
                nodeId,
                memberId: actor.id,
                bucketId: bucket.id,
                projectId: bucket.project_id,
                localDate,
            });
            if (cf === 'inherited') {
                return result;
            }
        } else if (bucket.location_status !== 'not_confirmed') {
            return result;
        }

        const isProjectGeocoded = geocodedProjects.some((p) => p.id === bucket.project_id);
        if (!isProjectGeocoded) return result;

        // Avoid double-prompting on a ticket that already received a picker GPS link
        // (e.g. worker replied "1" in WhatsApp instead of tapping the picker link).
        const [priorPicker] = await sql<{ token: string }[]>`
            SELECT token
            FROM location_check_tokens
            WHERE bucket_id = ${bucket.id} AND mode = 'picker'
            LIMIT 1
        `;
        if (priorPicker) {
            await sql`
                UPDATE members
                SET last_site_check_prompted_project_id = ${bucket.project_id},
                    last_site_check_prompted_date = ${localDate}
                WHERE id = ${actor.id} AND company_id = ${nodeId}
            `;
            return result;
        }

        // Anti-nag rule: never prompt again for the same project on the same day, even if skipped.
        if (
            memberRow.last_site_check_prompted_date === localDate
            && memberRow.last_site_check_prompted_project_id === bucket.project_id
        ) {
            return result;
        }

        const minted = await mintLocationCheckToken(sql, {
            nodeId,
            memberId: actor.id,
            bucketId: bucket.id,
            mode: 'confirm',
            expectedProjectId: bucket.project_id,
            expectedTicketRevision: result.revision ?? 1,
            publicBaseUrl,
            now,
        });
        if (!minted) return result;

        await sql`
            UPDATE members
            SET last_site_check_prompted_project_id = ${bucket.project_id},
                last_site_check_prompted_date = ${localDate}
            WHERE id = ${actor.id} AND company_id = ${nodeId}
        `;
        return {
            ...result,
            reply: `${result.reply}\n${formatLocationPromptLine({ mode: 'confirm', url: minted.url, language: lang })}`,
        };
    }

    return result;
}

export const handleCrewWebhook = handleCrewWebhookTurn;
