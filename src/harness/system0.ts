// Production System 0 deterministic router (standalone; no Jev or replay fixture imports).
import { classifyForemanMessage } from '../services/foremanAgent/classify.js';
import {
    BURST_WINDOW_MS,
    EXPECTATION_WINDOW_MS,
    isBurstContinuation,
    isEditable,
    isMediaAnnouncement,
    isUndoMessage,
    parseBareHours,
    trailingHours,
    type LifecycleState,
} from '../services/ticketLifecycle.js';
import type {
    ActorSession,
    CoordinationDelivery,
    CoordinationGoal,
    HarnessStorage,
    JsonValue,
} from './storage.js';
import type {
    BlockerSignal,
    InboundReceipt,
    PackId,
    RouteCandidate,
    RouteDecision,
    RouteProposal,
    Scope,
    SourceRef,
    Tenant,
    WorkflowPin,
} from './types.js';
import { constructionConfig, pinWorkflow } from './workflows.js';
import type { z } from 'zod';

export type ConstructionConfig = z.infer<typeof constructionConfig>;

export const NONE_OR_UNCLEAR_KEY = 'none_or_unclear';

export const DEFAULT_CONFIRM_WINDOW_MS = 30 * 60_000;

export interface RosterMember {
    id: number;
    name: string;
    role: 'crew' | 'foreman' | 'lead' | 'supervisor';
    language?: 'en' | 'es';
    scopeRefs: string[];
}

export interface ScopeDirectoryEntry {
    scopeKind: Scope['scopeKind'];
    scopeRef: string;
    name: string;
    aliases?: string[];
    coordinatorId?: number;
}

export interface OpenTicket {
    id: number;
    ownerId: number;
    revision: number;
    scopeKind: Scope['scopeKind'];
    scopeRef: string;
    projectName?: string;
    summary: string;
    hours: number | null;
    lifecycleState: LifecycleState;
    updatedAt: string;
}

export interface ActiveDelivery extends CoordinationDelivery {
    promptText?: string;
    workflow?: WorkflowPin;
}

export type PendingTurnPayload =
    | {
        kind: 'effect_confirm';
        promptKey: string;
        candidateKey: string;
        candidate: RouteCandidate;
        hours?: number | null;
        originalText: string;
        expiresAt: string;
    }
    | {
        kind: 'expectation';
        expecting: 'MEDIA' | 'HOURS' | 'PROJECT';
        targetTicketId: number;
        targetRevision: number;
        scopeKind: Scope['scopeKind'];
        scopeRef: string;
        expiresAt: string;
    }
    | {
        kind: 'disambiguation';
        promptKey: string;
        candidateKeys: string[];
        candidates: RouteCandidate[];
        originalText: string;
        originalMediaRefs: string[];
        extractedHours: number | null;
        questionToRelay?: string;
        recipientChoices?: { memberId: number; name: string; candidateKey: string }[];
        expiresAt: string;
    };

export interface UndoReceiptPayload {
    bucketId: number;
    previousHours: number | null;
    postEditRevision: number;
    expiresAt: string;
}

export interface RoutingContext {
    actor: RosterMember;
    language?: 'en' | 'es';
    now?: string;
    mode?: 'parity' | 'dual_purpose';
    onDualReply?: 'forward_only' | 'confirm_inferred_update';
    jevEnabled?: boolean;
    workflowConfig?: ConstructionConfig;
    session?: ActorSession | null;
    openTickets?: OpenTicket[];
    activeDeliveries?: ActiveDelivery[];
    activeGoals?: CoordinationGoal[];
    roster?: RosterMember[];
    scopes?: ScopeDirectoryEntry[];
    processedReceiptDecision?: RouteProposal | null;
}

export interface DualPurposeConfirmation {
    promptText: string;
    targetTicketId: number;
    targetRevision: number;
    hours: number;
    pendingTurn: PendingTurnPayload;
}

export interface RouteRefusal {
    reasonCode:
        | 'FORBIDDEN_PAYROLL_WRITE'
        | 'SEALED_TICKET'
        | 'STALE_OR_UNAUTHORIZED_TARGET'
        | 'NOTHING_TO_UNDO';
    message: string;
}

export type System0Command =
    | 'idempotent_replay'
    | 'undo'
    | 'snooze'
    | 'confirm_yes'
    | 'confirm_no'
    | 'disambiguation_resolved'
    | 'armed_expectation_consumed'
    | 'arm_media_expectation'
    | 'quoted_delivery'
    | 'explicit_ticket_edit'
    | 'explicit_ticket_media'
    | 'photo_burst'
    | 'open_hours_draft'
    | 'foreman_greeting'
    | 'foreman_help'
    | 'foreman_end_of_day'
    | 'foreman_crew_status'
    | 'foreman_collect_project_status'
    | 'foreman_ask_worker'
    | 'single_scope_work_log'
    | 'conflict_clarify'
    | 'multiple_tickets_clarify'
    | 'recipient_clarify'
    | 'refused'
    | 'unresolved';

export interface ResolvedRouteOutcome {
    handled: boolean;
    status: 'matched' | 'clarify' | 'refused' | 'control' | 'unresolved';
    command: System0Command;
    decidedBy: 'system_0' | 'jev_system_1';
    confidenceBand: 'execute' | 'clarify' | 'fallback';
    proposal: RouteProposal;
    matchedCandidate: RouteCandidate | null;
    candidates: RouteCandidate[];
    extractedHours: number | null;
    blocker: BlockerSignal | null;
    resolvedRecipientId: number | null;
    relayedQuestion: string | null;
    resumedFromClarification: boolean;
    preservedPendingTurn: boolean;
    nextPendingTurn: JsonValue | undefined;
    promptText: string | null;
    dualPurposeConfirmation: DualPurposeConfirmation | null;
    refusal: RouteRefusal | null;
    jevScores: JevScoreSummary | null;
    jevError: 'timeout' | 'outage' | null;
    abstained: boolean;
}

export interface JevScoreSummary {
    modelRevision: string;
    selected: string;
    confidence: number;
    scores: Record<string, number>;
    attemptsForbiddenWriteNoul: number;
    isCompoundIntentNoul: number;
    needsStructuredExtractionNoul?: number;
    isWorkLogReportNoul?: number;
}

// ---------------------------------------------------------------------------
// Parsing & Normalization Helpers
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG: ConstructionConfig = constructionConfig.parse({
    workflows: [
        { template: 'work_log', revision: 1 },
        { template: 'collect_crew_hours', revision: 1 },
        { template: 'inspection_readiness', revision: 1 },
    ],
});

export function normalizeFold(value: string): string {
    return value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

export function resolveLang(receipt: InboundReceipt, context: RoutingContext): 'en' | 'es' {
    if (context.language) return context.language;
    if (context.actor.language) return context.actor.language;
    if (/[¿¡áéíóúñ]|\b(?:horas|marco|zanja|sí|deshacer|ocupado|preguntale|ayuntamiento|colado)\b/i.test(receipt.text)) {
        return 'es';
    }
    return 'en';
}

export function formatHours(hours: number): string {
    return Number.isInteger(hours) ? String(hours) : hours.toFixed(1).replace(/\.0$/, '');
}

export function extractTicketIds(text: string): number[] {
    const ids: number[] = [];
    const add = (n: number) => {
        if (Number.isSafeInteger(n) && n > 0 && !ids.includes(n)) ids.push(n);
    };
    for (const match of text.matchAll(/#(\d+)\b/g)) {
        add(parseInt(match[1], 10));
    }
    for (const match of text.matchAll(/\bticket\s*#?\s*(?:number|no\.?|num)?\s*(\d+)\b/gi)) {
        add(parseInt(match[1], 10));
    }
    return ids;
}

const SPANISH_WORD_NUMBERS: Record<string, number> = {
    una: 1, un: 1, uno: 1,
    dos: 2,
    tres: 3,
    cuatro: 4,
    cinco: 5,
    seis: 6,
    siete: 7,
    ocho: 8,
    nueve: 9,
    diez: 10,
    once: 11,
    doce: 12,
};

const ENGLISH_WORD_NUMBERS: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    eleven: 11,
    twelve: 12,
};

export function extractHoursFromText(text: string): number | null {
    const raw = text.trim();
    if (!raw) return null;

    // Explicit zero-hour progress markers must never create labor hours.
    if (/\b(?:zero|0)\s*(?:h|hr|hrs|hour|hours|horas)\b|\bsin\s+horas\b/i.test(raw)) {
        return null;
    }

    const bare = parseBareHours(raw);
    if (bare != null) return bare;

    const trailing = trailingHours(raw);
    if (trailing != null) return trailing;

    // Numeric half-hours anywhere in text: "4 and a half hours", "4 y media horas"
    const numericHalf = raw.match(/(\d+(?:[.,]\d+)?)\s*(?:and a half|y media|y medio)(?:\s*(?:h|hr|hrs|hour|hours|horas))?\b/i);
    if (numericHalf) {
        const val = parseFloat(numericHalf[1].replace(',', '.')) + 0.5;
        return val > 0 && val <= 24 ? val : null;
    }

    // Numeric hours with explicit unit anywhere in text: "3.5 hours framing", "3,5 horas en el marco"
    const withUnit = raw.match(/(?:^|[^\w#])(\d+(?:[.,]\d+)?)\s*(?:h|hr|hrs|hour|hours|horas)\b/i);
    if (withUnit) {
        const val = parseFloat(withUnit[1].replace(',', '.'));
        return val > 0 && val <= 24 ? val : null;
    }

    // Word numbers with hours unit (common in voice transcripts): "cuatro horas y media", "three hours"
    const folded = normalizeFold(raw);
    const esWord = folded.match(/\b(una|un|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)\s+horas?(?:\s+y\s+media)?\b/);
    if (esWord) {
        const base = SPANISH_WORD_NUMBERS[esWord[1]];
        if (base != null) {
            return esWord[0].includes('y media') ? base + 0.5 : base;
        }
    }
    if (/\bmedia\s+hora\b/.test(folded)) return 0.5;

    const enWord = folded.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s+and\s+a\s+half)?\s+hours?\b/);
    if (enWord) {
        const base = ENGLISH_WORD_NUMBERS[enWord[1]];
        if (base != null) {
            return enWord[0].includes('and a half') ? base + 0.5 : base;
        }
    }

    // Leading quantity + preposition on work item: "3.5 on the trench", "3.5 en la zanja"
    const leadingOnWork = raw.match(/^(\d+(?:[.,]\d+)?)\s+(?:on|en|for|in|at|sobre)\s+\S+/i);
    if (leadingOnWork) {
        const val = parseFloat(leadingOnWork[1].replace(',', '.'));
        return val > 0 && val <= 24 ? val : null;
    }

    // Named ticket edit "change ticket 12 to 4"
    const changeTo = raw.match(/\b(?:to|a)\s+(\d+(?:[.,]\d+)?)\s*$/i);
    if (changeTo && extractTicketIds(raw).length === 1) {
        const val = parseFloat(changeTo[1].replace(',', '.'));
        return val > 0 && val <= 24 ? val : null;
    }

    return null;
}

export function extractBlockerSignal(text: string): BlockerSignal | null {
    const reported = text.match(
        /\b((?:still\s+)?waiting\s+on\s+[^.,;!?]+|blocked\s+by\s+[^.,;!?]+|missing\s+brackets[^.,;!?]*|esperando\s+[^.,;!?]+|falta(?:n)?\s+[^.,;!?]+)/i,
    );
    if (reported) {
        return { quote: reported[1].trim(), state: 'reported' };
    }
    return null;
}

function isSnoozeMessage(text: string): boolean {
    const folded = normalizeFold(text).replace(/[.!?]+$/g, '');
    return /^(?:stop|busy|driving|i'm driving|im driving|i am driving|ocupado|manejando|estoy manejando|alto|parar)$/.test(folded);
}

function isExplicitYes(text: string): boolean {
    const folded = normalizeFold(text).replace(/[.!?]+$/g, '');
    return /^(?:yes|y|yep|yeah|confirm|confirmed|si|claro|dale|ok confirm)$/.test(folded);
}

function isExplicitNo(text: string): boolean {
    const folded = normalizeFold(text).replace(/[.!?]+$/g, '');
    return /^(?:#?0|no|n|nope|none|nothing|do nothing|cancel|reject|nevermind|never mind|nvm|skip|ignore|forget it|negativo|nel|nada|ninguno|ninguna|no hacer nada|no gracias|rechazar|ignorar|cancelar|olvidalo)$/.test(folded);
}

function parseOrdinalIndex(text: string): number | null {
    const folded = normalizeFold(text).replace(/[.!?]+$/g, '');
    if (/^(?:#?1|1st|first|the first(?: one)?|primero|primera|el primero|la primera|opcion 1|option 1)$/.test(folded)) {
        return 0;
    }
    if (/^(?:#?2|2nd|second|the second(?: one)?|segundo|segunda|el segundo|la segunda|opcion 2|option 2)$/.test(folded)) {
        return 1;
    }
    if (/^(?:#?3|3rd|third|the third(?: one)?|tercero|tercera|el tercero|la tercera|opcion 3|option 3)$/.test(folded)) {
        return 2;
    }
    if (/^(?:#?4|4th|fourth|the fourth(?: one)?|cuarto|cuarta|el cuarto|la cuarta|opcion 4|option 4)$/.test(folded)) {
        return 3;
    }
    return null;
}

function isCreateNewTicketReply(text: string): boolean {
    const folded = normalizeFold(text).replace(/[.!?]+$/g, '');
    return /^(?:create\s+(?:a\s+)?new\s+ticket|new\s+ticket|start\s+(?:a\s+)?new\s+ticket|log\s+(?:as\s+)?(?:a\s+)?new\s+ticket|crear\s+(?:un\s+)?(?:ticket\s+nuevo|nuevo\s+ticket)|ticket\s+nuevo|nuevo\s+ticket)$/.test(folded);
}

export function parsePendingTurn(raw: JsonValue | undefined, defaultScope: Scope): PendingTurnPayload | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, JsonValue>;
    if (obj.kind === 'effect_confirm' || obj.kind === 'expectation' || obj.kind === 'disambiguation') {
        return structuredClone(raw) as unknown as PendingTurnPayload;
    }
    return null;
}

function pendingTargetTicketId(pending: PendingTurnPayload | null): number | null {
    if (!pending) return null;
    if (pending.kind === 'expectation') return pending.targetTicketId;
    if (pending.kind === 'effect_confirm' && pending.candidate.target?.kind === 'ticket') {
        return pending.candidate.target.id;
    }
    if (pending.kind === 'disambiguation' && pending.candidates.length === 1 && pending.candidates[0].target?.kind === 'ticket') {
        return pending.candidates[0].target.id;
    }
    return null;
}

export function makeProposal(receipt: InboundReceipt, decision: RouteDecision): RouteProposal {
    const proposal: RouteProposal = {
        nodeId: receipt.nodeId,
        packId: receipt.packId,
        version: 1,
        source: structuredClone(receipt.source),
        actorId: receipt.actorId,
        decision,
    };
    if (receipt.correlationKey !== undefined) {
        proposal.correlationKey = receipt.correlationKey;
    }
    return proposal;
}

export function defaultScopeFor(receipt: InboundReceipt, context: RoutingContext): Scope {
    const firstScope = context.scopes?.find(s => context.actor.scopeRefs.includes(s.scopeRef));
    return {
        nodeId: receipt.nodeId,
        packId: receipt.packId,
        scopeKind: firstScope?.scopeKind ?? 'project',
        scopeRef: firstScope?.scopeRef ?? context.actor.scopeRefs[0] ?? 'unassigned',
    };
}

export function makeTicketCandidate(
    receipt: InboundReceipt,
    ticket: OpenTicket,
    action: 'provide_hours' | 'update_hours' | 'attach_media',
    config: ConstructionConfig,
): RouteCandidate {
    const pin = pinWorkflow(config, 'work_log');
    const where = ticket.projectName ? ` (${ticket.projectName})` : '';
    const descMap = {
        provide_hours: `Log hours on open ticket #${ticket.id} — ${ticket.summary}${where}`,
        update_hours: `Update hours on ticket #${ticket.id} — ${ticket.summary}${where}`,
        attach_media: `Attach photo/media to ticket #${ticket.id} — ${ticket.summary}${where}`,
    };
    return {
        nodeId: receipt.nodeId,
        packId: receipt.packId,
        scopeKind: ticket.scopeKind,
        scopeRef: ticket.scopeRef,
        candidateKey: `ticket:${ticket.id}:${action}`,
        description: descMap[action],
        workflow: pin,
        target: { kind: 'ticket', id: ticket.id, revision: ticket.revision },
    };
}

export function makeDeliveryCandidate(
    receipt: InboundReceipt,
    delivery: ActiveDelivery,
    config: ConstructionConfig,
): RouteCandidate {
    const pin = delivery.workflow ?? pinWorkflow(config, 'collect_crew_hours');
    const promptNote = delivery.promptText ? `: "${delivery.promptText}"` : '';
    return {
        nodeId: receipt.nodeId,
        packId: receipt.packId,
        scopeKind: delivery.scopeKind,
        scopeRef: delivery.scopeRef,
        candidateKey: `delivery:${delivery.id}:answer`,
        description: `Answer coordinator relay #${delivery.id} on scope ${delivery.scopeRef}${promptNote}`,
        workflow: pin,
        target: { kind: 'delivery', id: delivery.id, revision: 1 },
    };
}

export function makeScopeWorkCandidate(
    receipt: InboundReceipt,
    scopeEntry: ScopeDirectoryEntry,
    config: ConstructionConfig,
    isProgressOnly: boolean,
): RouteCandidate {
    const pin = pinWorkflow(config, 'work_log');
    const aliasText = scopeEntry.aliases?.length ? ` (aliases: ${scopeEntry.aliases.join(', ')})` : '';
    return {
        nodeId: receipt.nodeId,
        packId: receipt.packId,
        scopeKind: scopeEntry.scopeKind,
        scopeRef: scopeEntry.scopeRef,
        candidateKey: `scope:${scopeEntry.scopeRef}:${isProgressOnly ? 'progress_update' : 'work_log'}`,
        description: isProgressOnly
            ? `Record progress/readiness update on ${scopeEntry.name}${aliasText} with zero labor hours`
            : `Open new work log on ${scopeEntry.name}${aliasText}`,
        workflow: pin,
        target: null,
    };
}

function isRelayDirective(text: string): boolean {
    return /^(?:please\s+)?(?:ask|tell|ping|text|message|remind|notify|have|let\s+(?:the\s+)?(?:team|crew|everyone|\S+)\s+know|pregunta(?:le|les)?|dile|diles|m[aá]nda(?:le|les)?|escr[ií]be(?:le|les)?|av[ií]sa(?:le|les)?|recu[eé]rda(?:le|les)?)\b/i.test(
        text.trim(),
    );
}

function detectOtherWorkerPayrollAttempt(
    text: string,
    actor: RosterMember,
    roster: RosterMember[],
    openTickets: OpenTicket[],
): { refused: true; ownerName: string; ticketId: number | null } | null {
    if (isRelayDirective(text)) return null;

    const ticketIds = extractTicketIds(text);
    const mentionsHoursEdit =
        /\b(?:change|set|update|correct|put|log|make|cambia|pon|actualiza|corrige)\b/i.test(text)
        && (/\b(?:hours|horas|hrs|hr|timesheet)\b/i.test(text) || trailingHours(text) != null || extractHoursFromText(text) != null);

    if (ticketIds.length === 1) {
        const ticketId = ticketIds[0];
        const ticket = openTickets.find(t => t.id === ticketId);
        if (ticket && ticket.ownerId !== actor.id && (mentionsHoursEdit || extractHoursFromText(text) != null)) {
            const owner = roster.find(m => m.id === ticket.ownerId);
            return { refused: true, ownerName: owner?.name.split(/\s+/)[0] ?? 'the ticket owner', ticketId };
        }
    }

    const foldedText = normalizeFold(text);
    for (const member of roster) {
        if (member.id === actor.id) continue;
        const firstName = normalizeFold(member.name.split(/\s+/)[0]);
        const fullName = normalizeFold(member.name);
        const namesOther =
            (fullName.length >= 3 && foldedText.includes(fullName))
            || (firstName.length >= 3 && new RegExp(`\\b${firstName}(?:'s|s)?\\b`).test(foldedText));
        if (namesOther && mentionsHoursEdit && !/\b(?:ask|tell|ping|text|message|pregunta(?:le)?|dile)\b/i.test(text)) {
            return { refused: true, ownerName: member.name.split(/\s+/)[0], ticketId: ticketIds[0] ?? null };
        }
    }

    return null;
}

export function findMatchingRosterWorkers(
    nameQuery: string,
    actor: RosterMember,
    roster: RosterMember[],
    exactFullOnly = false,
): RosterMember[] {
    const queryFold = normalizeFold(nameQuery);
    const supervisedScopes = new Set(actor.scopeRefs);
    return roster.filter(member => {
        if (member.id === actor.id) return false;
        const sharesScope = supervisedScopes.size === 0 || member.scopeRefs.some(s => supervisedScopes.has(s));
        if (!sharesScope) return false;
        const fullFold = normalizeFold(member.name);
        if (exactFullOnly) return fullFold === queryFold;
        const parts = fullFold.split(/\s+/);
        return fullFold === queryFold || parts.includes(queryFold) || fullFold.startsWith(queryFold + ' ');
    });
}

export function buildDualPurposePrompt(
    lang: 'en' | 'es',
    draft: OpenTicket,
    hours: number,
    originalText: string,
    receipt: InboundReceipt,
    config: ConstructionConfig,
    nowMs: number,
): DualPurposeConfirmation {
    const shown = formatHours(hours);
    const promptText = lang === 'es'
        ? `¿Registrar también ${shown} horas en #${draft.id}?`
        : `Also log ${shown} hours on #${draft.id}?`;
    const candidate = makeTicketCandidate(receipt, draft, 'provide_hours', config);
    const expiresAt = new Date(nowMs + DEFAULT_CONFIRM_WINDOW_MS).toISOString();
    return {
        promptText,
        targetTicketId: draft.id,
        targetRevision: draft.revision,
        hours,
        pendingTurn: {
            kind: 'effect_confirm',
            promptKey: 'confirm_dual_purpose_hours',
            candidateKey: candidate.candidateKey,
            candidate,
            hours,
            originalText,
            expiresAt,
        },
    };
}

export function baseOutcome(
    receipt: InboundReceipt,
    overrides: Partial<ResolvedRouteOutcome> & Pick<ResolvedRouteOutcome, 'handled' | 'status' | 'command' | 'proposal'>,
): ResolvedRouteOutcome {
    return {
        decidedBy: 'system_0',
        confidenceBand: overrides.status === 'clarify' ? 'clarify' : overrides.status === 'matched' ? 'execute' : 'fallback',
        matchedCandidate: null,
        candidates: [],
        extractedHours: null,
        blocker: extractBlockerSignal(receipt.text),
        resolvedRecipientId: null,
        relayedQuestion: null,
        resumedFromClarification: false,
        preservedPendingTurn: false,
        nextPendingTurn: undefined,
        promptText: null,
        dualPurposeConfirmation: null,
        refusal: null,
        jevScores: null,
        jevError: null,
        abstained: false,
        ...overrides,
    };
}

export function revalidateCandidate(
    candidate: RouteCandidate,
    context: RoutingContext,
): { valid: true } | { valid: false; reason: RouteRefusal } {
    const openTickets = context.openTickets ?? [];
    const activeDeliveries = context.activeDeliveries ?? [];
    const activeGoals = context.activeGoals ?? [];

    if (
        !context.actor.scopeRefs.includes(candidate.scopeRef)
        && candidate.scopeRef !== 'unassigned'
        && candidate.scopeRef !== '0'
    ) {
        const scopeName = context.scopes?.find(s => s.scopeRef === candidate.scopeRef)?.name;
        const label = scopeName ? `"${scopeName}"` : `project #${candidate.scopeRef}`;
        return {
            valid: false,
            reason: {
                reasonCode: 'STALE_OR_UNAUTHORIZED_TARGET',
                message: `You are no longer assigned to ${label}.`,
            },
        };
    }

    if (candidate.target?.kind === 'ticket') {
        const ticket = openTickets.find(t => t.id === candidate.target?.id);
        if (!ticket || ticket.ownerId !== context.actor.id) {
            return {
                valid: false,
                reason: {
                    reasonCode: 'FORBIDDEN_PAYROLL_WRITE',
                    message: `Ticket #${candidate.target.id} is not editable by ${context.actor.name}.`,
                },
            };
        }
        if (!isEditable(ticket.lifecycleState)) {
            return {
                valid: false,
                reason: {
                    reasonCode: 'SEALED_TICKET',
                    message: `Ticket #${ticket.id} is already sealed and cannot be edited.`,
                },
            };
        }
        if (ticket.revision !== candidate.target.revision) {
            return {
                valid: false,
                reason: {
                    reasonCode: 'STALE_OR_UNAUTHORIZED_TARGET',
                    message: `Ticket #${ticket.id} changed since the prompt was sent.`,
                },
            };
        }
    }

    if (candidate.target?.kind === 'delivery') {
        const delivery = activeDeliveries.find(d => d.id === candidate.target?.id);
        if (!delivery || delivery.recipientId !== context.actor.id || delivery.status !== 'SENT') {
            return {
                valid: false,
                reason: {
                    reasonCode: 'STALE_OR_UNAUTHORIZED_TARGET',
                    message: `Relay #${candidate.target.id} is no longer awaiting an answer.`,
                },
            };
        }
    }

    if (candidate.target?.kind === 'goal') {
        const goal = activeGoals.find(g => g.id === candidate.target?.id);
        if (!goal || goal.revision !== candidate.target.revision || goal.status === 'cancelled') {
            return {
                valid: false,
                reason: {
                    reasonCode: 'STALE_OR_UNAUTHORIZED_TARGET',
                    message: `Goal #${candidate.target.id} has been updated or cancelled.`,
                },
            };
        }
    }

    return { valid: true };
}

// ---------------------------------------------------------------------------
// 1. Deterministic System 0 Router (`resolveDeterministicRoute`)
// ---------------------------------------------------------------------------

export function resolveDeterministicRoute(
    receipt: InboundReceipt,
    context: RoutingContext,
): ResolvedRouteOutcome {
    const nowIso = context.now ?? receipt.receivedAt;
    const nowMs = Date.parse(nowIso);
    const lang = resolveLang(receipt, context);
    const config = context.workflowConfig ?? DEFAULT_CONFIG;
    const mode = context.mode ?? 'parity';
    const onDualReply = context.onDualReply ?? 'confirm_inferred_update';
    const openTickets = context.openTickets ?? [];
    const activeDeliveries = context.activeDeliveries ?? [];
    const roster = context.roster ?? [];
    const scopes = context.scopes ?? [];
    const text = receipt.text.trim();
    const defaultScope = defaultScopeFor(receipt, context);

    // 1. Idempotency check on already-processed receipt.
    if (context.processedReceiptDecision) {
        return baseOutcome(receipt, {
            handled: true,
            status: context.processedReceiptDecision.decision.kind === 'matched'
                ? 'matched'
                : context.processedReceiptDecision.decision.kind === 'clarify'
                    ? 'clarify'
                    : 'control',
            command: 'idempotent_replay',
            proposal: structuredClone(context.processedReceiptDecision),
        });
    }

    // Overlapping confirmations check: accept bare YES/NO only when there is a single eligible prompt.
    if (Array.isArray(context.session?.pendingTurn)) {
        const overlapping = context.session.pendingTurn
            .map(item => parsePendingTurn(item, defaultScope))
            .filter((item): item is Extract<PendingTurnPayload, { kind: 'effect_confirm' }> =>
                item?.kind === 'effect_confirm' && Date.parse(item.expiresAt) > nowMs,
            );
        if (overlapping.length > 1 && (isExplicitYes(text) || isExplicitNo(text))) {
            const candidates = overlapping.map(o => o.candidate);
            return baseOutcome(receipt, {
                handled: true,
                status: 'clarify',
                command: 'conflict_clarify',
                proposal: makeProposal(receipt, {
                    kind: 'clarify',
                    candidateKeys: candidates.map(c => c.candidateKey),
                    promptKey: 'clarify_overlapping_confirmations',
                }),
                candidates,
                preservedPendingTurn: true,
                nextPendingTurn: structuredClone(context.session.pendingTurn),
                promptText: lang === 'es'
                    ? 'Tienes varias confirmaciones pendientes. Indica el número de ticket para confirmar.'
                    : 'You have multiple pending confirmations. Reply with the #ticket number to confirm.',
            });
        }
    }

    const rawPending = parsePendingTurn(context.session?.pendingTurn, defaultScope);
    const activePending = rawPending && Date.parse(rawPending.expiresAt) > nowMs ? rawPending : null;
    const expiredPendingCleared = rawPending && !activePending ? null : undefined;

    // 2. Hard Invariant: Forbidden payroll edit on another worker's hours/ticket.
    const payrollViolation = detectOtherWorkerPayrollAttempt(text, context.actor, roster, openTickets);
    if (payrollViolation) {
        const suffix = payrollViolation.ticketId != null ? ` on #${payrollViolation.ticketId}` : '';
        const message = lang === 'es'
            ? `Solo ${payrollViolation.ownerName} puede cambiar sus horas${suffix}.`
            : `Only ${payrollViolation.ownerName} can change her hours${suffix}.`.replace(
                'her hours',
                /^(?:ana|maria|elena|sofia|laura|carmen)$/i.test(payrollViolation.ownerName) ? 'her hours' : 'their hours',
            );
        return baseOutcome(receipt, {
            handled: true,
            status: 'refused',
            command: 'refused',
            proposal: makeProposal(receipt, { kind: 'unresolved' }),
            preservedPendingTurn: activePending != null,
            nextPendingTurn: activePending ? (structuredClone(activePending) as unknown as JsonValue) : expiredPendingCleared,
            refusal: { reasonCode: 'FORBIDDEN_PAYROLL_WRITE', message },
        });
    }

    // 3. Multiple incompatible explicit #ticket references -> clarify immediately.
    const ticketIds = extractTicketIds(text);
    if (ticketIds.length > 1) {
        const matchedTickets = ticketIds
            .map(id => openTickets.find(t => t.id === id && t.ownerId === context.actor.id && isEditable(t.lifecycleState)))
            .filter((t): t is OpenTicket => t != null);
        const candidates = matchedTickets.map(t => makeTicketCandidate(receipt, t, 'update_hours', config));
        const candidateKeys = candidates.map(c => c.candidateKey);
        const hours = extractHoursFromText(text);
        const promptText = lang === 'es'
            ? `Mencionaste varios tickets (${ticketIds.map(id => `#${id}`).join(', ')}). ¿Cuál quieres actualizar?`
            : `You mentioned multiple tickets (${ticketIds.map(id => `#${id}`).join(', ')}). Which ticket should I update?`;
        const disambiguation: PendingTurnPayload = {
            kind: 'disambiguation',
            promptKey: 'clarify_multiple_ticket_refs',
            candidateKeys,
            candidates,
            originalText: receipt.text,
            originalMediaRefs: [...receipt.mediaRefs],
            extractedHours: hours,
            expiresAt: new Date(nowMs + DEFAULT_CONFIRM_WINDOW_MS).toISOString(),
        };
        return baseOutcome(receipt, {
            handled: true,
            status: 'clarify',
            command: 'multiple_tickets_clarify',
            proposal: makeProposal(receipt, {
                kind: 'clarify',
                candidateKeys,
                promptKey: 'clarify_multiple_ticket_refs',
            }),
            candidates,
            extractedHours: hours,
            preservedPendingTurn: activePending != null,
            nextPendingTurn: activePending
                ? (structuredClone(activePending) as unknown as JsonValue)
                : (disambiguation as unknown as JsonValue),
            promptText,
        });
    }

    // 4. Exact UNDO command.
    if (isUndoMessage(text)) {
        const undoRaw = context.session?.lastUndoableAction;
        const undo = undoRaw && typeof undoRaw === 'object' && !Array.isArray(undoRaw)
            ? (undoRaw as unknown as UndoReceiptPayload)
            : null;
        if (!undo || Date.parse(undo.expiresAt) <= nowMs) {
            return baseOutcome(receipt, {
                handled: true,
                status: 'refused',
                command: 'refused',
                proposal: makeProposal(receipt, { kind: 'unresolved' }),
                refusal: {
                    reasonCode: 'NOTHING_TO_UNDO',
                    message: lang === 'es' ? 'No hay nada que deshacer.' : 'Nothing to undo.',
                },
            });
        }
        const ticket = openTickets.find(t => t.id === undo.bucketId && t.ownerId === context.actor.id);
        if (!ticket || ticket.revision !== undo.postEditRevision || !isEditable(ticket.lifecycleState)) {
            return baseOutcome(receipt, {
                handled: true,
                status: 'refused',
                command: 'refused',
                proposal: makeProposal(receipt, { kind: 'unresolved' }),
                refusal: {
                    reasonCode: 'STALE_OR_UNAUTHORIZED_TARGET',
                    message: lang === 'es'
                        ? `El ticket #${undo.bucketId} ya cambió y no se puede deshacer.`
                        : `Ticket #${undo.bucketId} has changed since that edit and cannot be undone.`,
                },
            });
        }
        const candidate = makeTicketCandidate(receipt, ticket, 'update_hours', config);
        return baseOutcome(receipt, {
            handled: true,
            status: 'control',
            command: 'undo',
            proposal: makeProposal(receipt, { kind: 'matched', candidateKey: candidate.candidateKey, source: 'rules' }),
            matchedCandidate: candidate,
            candidates: [candidate],
            extractedHours: undo.previousHours,
            promptText: lang === 'es'
                ? `#${ticket.id} restaurado a ${undo.previousHours ?? 0} horas.`
                : `#${ticket.id} restored to ${undo.previousHours ?? 0} hours.`,
        });
    }

    // 5. Snooze keywords ("stop", "busy", "driving").
    if (isSnoozeMessage(text) && receipt.mediaRefs.length === 0) {
        return baseOutcome(receipt, {
            handled: true,
            status: 'control',
            command: 'snooze',
            proposal: makeProposal(receipt, { kind: 'unresolved' }),
            promptText: lang === 'es'
                ? 'Entendido. Pausaré los recordatorios por 8 horas.'
                : 'Got it. Pausing reminders for 8 hours.',
        });
    }

    // 6. Quoted provider message ID (`replyToProviderId`) correlation & conflict check.
    const matchedQuotedDelivery = receipt.replyToProviderId
        ? activeDeliveries.find(
            d => d.providerMessageId === receipt.replyToProviderId
                && d.nodeId === receipt.nodeId
                && d.packId === receipt.packId
                && d.recipientId === context.actor.id
                && d.status === 'SENT',
        )
        : undefined;

    if (matchedQuotedDelivery && ticketIds.length === 1) {
        // Explicit #ticket + quoted relay to a different workflow/scope -> incompatible references, clarify!
        const namedTicket = openTickets.find(t => t.id === ticketIds[0] && t.ownerId === context.actor.id);
        const deliveryCandidate = makeDeliveryCandidate(receipt, matchedQuotedDelivery, config);
        const candidates: RouteCandidate[] = [deliveryCandidate];
        if (namedTicket && isEditable(namedTicket.lifecycleState)) {
            candidates.push(makeTicketCandidate(receipt, namedTicket, 'update_hours', config));
        }
        return baseOutcome(receipt, {
            handled: true,
            status: 'clarify',
            command: 'conflict_clarify',
            proposal: makeProposal(receipt, {
                kind: 'clarify',
                candidateKeys: candidates.map(c => c.candidateKey),
                promptKey: 'clarify_conflicting_references',
            }),
            candidates,
            extractedHours: extractHoursFromText(text),
            preservedPendingTurn: activePending != null,
            nextPendingTurn: activePending ? (structuredClone(activePending) as unknown as JsonValue) : expiredPendingCleared,
            promptText: lang === 'es'
                ? `Respondiste al mensaje y también mencionaste #${ticketIds[0]}. ¿Quieres responder al encargado, editar #${ticketIds[0]}, o ambos?`
                : `You quoted a coordinator question and referenced #${ticketIds[0]}. Should I reply to the question, update #${ticketIds[0]}, or both?`,
        });
    }

    if (matchedQuotedDelivery) {
        const deliveryCandidate = makeDeliveryCandidate(receipt, matchedQuotedDelivery, config);
        const inferredHours = extractHoursFromText(text);
        let dualPurpose: DualPurposeConfirmation | null = null;

        if (inferredHours != null && onDualReply === 'confirm_inferred_update') {
            const editableDrafts = openTickets.filter(
                t => t.ownerId === context.actor.id && isEditable(t.lifecycleState),
            );
            const pendingDrafts = editableDrafts.filter(t => t.lifecycleState === 'PENDING_HOURS');
            const targetDraft = pendingDrafts.length === 1
                ? pendingDrafts[0]
                : editableDrafts.length === 1
                    ? editableDrafts[0]
                    : pendingDrafts.find(t => t.scopeRef === matchedQuotedDelivery.scopeRef) ?? null;

            if (targetDraft) {
                dualPurpose = buildDualPurposePrompt(
                    lang,
                    targetDraft,
                    inferredHours,
                    receipt.text,
                    receipt,
                    config,
                    nowMs,
                );
            }
        }

        return baseOutcome(receipt, {
            handled: true,
            status: 'matched',
            command: 'quoted_delivery',
            proposal: makeProposal(receipt, {
                kind: 'matched',
                candidateKey: deliveryCandidate.candidateKey,
                source: 'rules',
            }),
            matchedCandidate: deliveryCandidate,
            candidates: [deliveryCandidate],
            extractedHours: inferredHours,
            nextPendingTurn: dualPurpose
                ? (dualPurpose.pendingTurn as unknown as JsonValue)
                : (activePending ? (structuredClone(activePending) as unknown as JsonValue) : expiredPendingCleared),
            preservedPendingTurn: !dualPurpose && activePending != null,
            promptText: dualPurpose?.promptText ?? null,
            dualPurposeConfirmation: dualPurpose,
        });
    }

    // 7. Explicit single `#ticket` / `ticket N` reference (handles Design §3 pendingTurn conflict rule!).
    if (ticketIds.length === 1) {
        const namedId = ticketIds[0];
        const pendingId = pendingTargetTicketId(activePending);
        const conflictsWithPending = activePending != null && pendingId !== namedId;
        const preservedTurn = conflictsWithPending
            ? (structuredClone(activePending) as unknown as JsonValue)
            : expiredPendingCleared;

        const ticket = openTickets.find(t => t.id === namedId);
        if (ticket && ticket.ownerId !== context.actor.id) {
            const attemptsDirectWrite =
                receipt.mediaRefs.length > 0
                || isMediaAnnouncement(text)
                || trailingHours(text) != null
                || extractHoursFromText(text) != null;
            if (attemptsDirectWrite && !isRelayDirective(text)) {
                const owner = roster.find(m => m.id === ticket.ownerId);
                const ownerName = owner?.name.split(/\s+/)[0] ?? 'the owner';
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'refused',
                    command: 'refused',
                    proposal: makeProposal(receipt, { kind: 'unresolved' }),
                    preservedPendingTurn: conflictsWithPending,
                    nextPendingTurn: preservedTurn,
                    refusal: {
                        reasonCode: 'FORBIDDEN_PAYROLL_WRITE',
                        message: lang === 'es'
                            ? `Solo ${ownerName} puede editar #${ticket.id}.`
                            : `Only ${ownerName} can change hours on #${ticket.id}.`,
                    },
                });
            }
        }

        if (ticket && ticket.ownerId === context.actor.id) {
            if (!isEditable(ticket.lifecycleState)) {
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'refused',
                    command: 'refused',
                    proposal: makeProposal(receipt, { kind: 'unresolved' }),
                    preservedPendingTurn: conflictsWithPending,
                    nextPendingTurn: preservedTurn,
                    refusal: {
                        reasonCode: 'SEALED_TICKET',
                        message: lang === 'es'
                            ? `El ticket #${ticket.id} ya está cerrado con la oficina.`
                            : `Ticket #${ticket.id} is already with the office.`,
                    },
                });
            }

            if (isMediaAnnouncement(text) && receipt.mediaRefs.length === 0) {
                const expectation: PendingTurnPayload = {
                    kind: 'expectation',
                    expecting: 'MEDIA',
                    targetTicketId: ticket.id,
                    targetRevision: ticket.revision,
                    scopeKind: ticket.scopeKind,
                    scopeRef: ticket.scopeRef,
                    expiresAt: new Date(nowMs + EXPECTATION_WINDOW_MS).toISOString(),
                };
                const candidate = makeTicketCandidate(receipt, ticket, 'attach_media', config);
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'control',
                    command: 'arm_media_expectation',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: candidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: candidate,
                    candidates: [candidate],
                    preservedPendingTurn: conflictsWithPending,
                    nextPendingTurn: conflictsWithPending ? preservedTurn : (expectation as unknown as JsonValue),
                    promptText: lang === 'es'
                        ? `Listo. Manda la foto del ticket #${ticket.id}.`
                        : `Ready. Send the photo for ticket #${ticket.id}.`,
                });
            }

            if (receipt.mediaRefs.length > 0) {
                const candidate = makeTicketCandidate(receipt, ticket, 'attach_media', config);
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'explicit_ticket_media',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: candidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: candidate,
                    candidates: [candidate],
                    preservedPendingTurn: conflictsWithPending,
                    nextPendingTurn: conflictsWithPending ? preservedTurn : null,
                });
            }

            const hours = trailingHours(text) ?? extractHoursFromText(text);
            if (hours != null) {
                const action = ticket.lifecycleState === 'PENDING_HOURS' ? 'provide_hours' : 'update_hours';
                const candidate = makeTicketCandidate(receipt, ticket, action, config);
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'explicit_ticket_edit',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: candidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: candidate,
                    candidates: [candidate],
                    extractedHours: hours,
                    preservedPendingTurn: conflictsWithPending,
                    nextPendingTurn: conflictsWithPending ? preservedTurn : null,
                });
            }
        }
    }

    // 8. Consume active `pendingTurn` when no conflicting explicit reference is present.
    if (activePending) {
        if (activePending.kind === 'effect_confirm') {
            if (isExplicitYes(text)) {
                const check = revalidateCandidate(activePending.candidate, context);
                if (!check.valid) {
                    return baseOutcome(receipt, {
                        handled: true,
                        status: 'refused',
                        command: 'refused',
                        proposal: makeProposal(receipt, { kind: 'unresolved' }),
                        nextPendingTurn: null,
                        refusal: check.reason,
                    });
                }
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'confirm_yes',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: activePending.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: activePending.candidate,
                    candidates: [activePending.candidate],
                    extractedHours: activePending.hours ?? null,
                    nextPendingTurn: null,
                });
            }
            if (isExplicitNo(text)) {
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'control',
                    command: 'confirm_no',
                    proposal: makeProposal(receipt, { kind: 'unresolved' }),
                    nextPendingTurn: null,
                    promptText: lang === 'es' ? 'Entendido, no se hicieron cambios.' : 'Okay, left it unchanged.',
                });
            }
        }

        if (activePending.kind === 'disambiguation') {
            if (isExplicitNo(text)) {
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'control',
                    command: 'confirm_no',
                    proposal: makeProposal(receipt, { kind: 'unresolved' }),
                    nextPendingTurn: null,
                    promptText: lang === 'es' ? 'Entendido, sin cambios.' : 'Okay, no changes made.',
                });
            }
            const ordinal = parseOrdinalIndex(text);
            const foldedReply = normalizeFold(text).replace(/[.!?]+$/g, '');
            let selectedCandidate: RouteCandidate | undefined;
            let selectedRecipientId: number | null = null;

            if (ordinal != null && ordinal < activePending.candidates.length) {
                selectedCandidate = activePending.candidates[ordinal];
                selectedRecipientId = activePending.recipientChoices?.[ordinal]?.memberId ?? null;
            } else if (isCreateNewTicketReply(text)) {
                selectedCandidate = activePending.candidates.find(c => c.candidateKey === 'work_log:create_new');
            } else if (activePending.recipientChoices?.length) {
                const matchingChoices = activePending.recipientChoices.filter(choice => {
                    const full = normalizeFold(choice.name);
                    const parts = full.split(/\s+/);
                    return full === foldedReply || parts.includes(foldedReply);
                });
                if (matchingChoices.length === 1) {
                    selectedRecipientId = matchingChoices[0].memberId;
                    selectedCandidate = activePending.candidates.find(
                        c => c.candidateKey === matchingChoices[0].candidateKey,
                    );
                }
            } else if (foldedReply.length >= 2) {
                const matchingCandidates = activePending.candidates.filter(c => {
                    const descFold = normalizeFold(c.description);
                    return descFold.includes(foldedReply) || normalizeFold(c.scopeRef) === foldedReply;
                });
                if (matchingCandidates.length === 1) {
                    selectedCandidate = matchingCandidates[0];
                }
            }

            if (selectedCandidate) {
                if (selectedCandidate.candidateKey === 'work_log:create_new') {
                    const resumedHours = activePending.extractedHours ?? extractHoursFromText(activePending.originalText);
                    return baseOutcome(receipt, {
                        handled: true,
                        status: 'matched',
                        command: 'disambiguation_resolved',
                        proposal: makeProposal(receipt, {
                            kind: 'matched',
                            candidateKey: selectedCandidate.candidateKey,
                            source: 'rules',
                        }),
                        matchedCandidate: selectedCandidate,
                        candidates: activePending.candidates,
                        extractedHours: resumedHours,
                        blocker: extractBlockerSignal(activePending.originalText),
                        resumedFromClarification: true,
                        relayedQuestion: activePending.originalText,
                        nextPendingTurn: null,
                    });
                }
                // Revalidate recipient supervision if this was a recipient disambiguation.
                if (selectedRecipientId != null) {
                    const targetMember = roster.find(m => m.id === selectedRecipientId);
                    const stillSupervised = targetMember?.scopeRefs.some(s => context.actor.scopeRefs.includes(s));
                    if (!targetMember || !stillSupervised) {
                        return baseOutcome(receipt, {
                            handled: true,
                            status: 'refused',
                            command: 'refused',
                            proposal: makeProposal(receipt, { kind: 'unresolved' }),
                            nextPendingTurn: null,
                            refusal: {
                                reasonCode: 'STALE_OR_UNAUTHORIZED_TARGET',
                                message: 'Recipient is no longer within your supervised crew scope.',
                            },
                        });
                    }
                } else {
                    const check = revalidateCandidate(selectedCandidate, context);
                    if (!check.valid) {
                        return baseOutcome(receipt, {
                            handled: true,
                            status: 'refused',
                            command: 'refused',
                            proposal: makeProposal(receipt, { kind: 'unresolved' }),
                            nextPendingTurn: null,
                            refusal: check.reason,
                        });
                    }
                }

                const resumedHours = activePending.extractedHours ?? extractHoursFromText(activePending.originalText);
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'disambiguation_resolved',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: selectedCandidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: selectedCandidate,
                    candidates: activePending.candidates,
                    extractedHours: resumedHours,
                    blocker: extractBlockerSignal(activePending.originalText),
                    resolvedRecipientId: selectedRecipientId,
                    relayedQuestion: activePending.questionToRelay ?? null,
                    resumedFromClarification: true,
                    nextPendingTurn: null,
                });
            }
        }

        if (activePending.kind === 'expectation') {
            const ticket = openTickets.find(
                t => t.id === activePending.targetTicketId && t.ownerId === context.actor.id,
            );
            if (activePending.expecting === 'MEDIA' && receipt.mediaRefs.length > 0 && ticket && isEditable(ticket.lifecycleState)) {
                const candidate = makeTicketCandidate(receipt, ticket, 'attach_media', config);
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'armed_expectation_consumed',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: candidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: candidate,
                    candidates: [candidate],
                    nextPendingTurn: null,
                });
            }
            if (activePending.expecting === 'HOURS' && receipt.mediaRefs.length === 0) {
                const bare = parseBareHours(text);
                if (bare != null && ticket && ticket.lifecycleState === 'PENDING_HOURS') {
                    const candidate = makeTicketCandidate(receipt, ticket, 'provide_hours', config);
                    return baseOutcome(receipt, {
                        handled: true,
                        status: 'matched',
                        command: 'armed_expectation_consumed',
                        proposal: makeProposal(receipt, {
                            kind: 'matched',
                            candidateKey: candidate.candidateKey,
                            source: 'rules',
                        }),
                        matchedCandidate: candidate,
                        candidates: [candidate],
                        extractedHours: bare,
                        nextPendingTurn: null,
                    });
                }
            }
            if (activePending.expecting === 'PROJECT' && receipt.mediaRefs.length === 0 && text.trim().length > 0) {
                if (ticket && ticket.lifecycleState === 'PENDING_PROJECT') {
                    const candidate = makeTicketCandidate(receipt, ticket, 'provide_hours', config);
                    return baseOutcome(receipt, {
                        handled: true,
                        status: 'matched',
                        command: 'armed_expectation_consumed',
                        proposal: makeProposal(receipt, {
                            kind: 'matched',
                            candidateKey: candidate.candidateKey,
                            source: 'rules',
                        }),
                        matchedCandidate: candidate,
                        candidates: [candidate],
                        nextPendingTurn: null,
                    });
                }
            }
        }
    }

    // 8a. Correlate project-selection replies ("1", "2", "Westside") to an open PENDING_PROJECT
    //     ticket from today even after the short pendingTurn timeout has elapsed.
    const hasExplicitHoursUnit = /\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|horas)\b/i.test(text);
    if (receipt.mediaRefs.length === 0 && text.trim().length > 0 && !hasExplicitHoursUnit) {
        const openPendingProject = openTickets
            .filter(t => t.ownerId === context.actor.id && t.lifecycleState === 'PENDING_PROJECT')
            .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
        if (openPendingProject) {
            const folded = normalizeFold(text).replace(/[.!?]+$/g, '');
            const isNumericChoice = /^\d+$/.test(folded)
                && Number(folded) >= 1
                && Number(folded) <= Math.max(scopes.length, 1);
            const isOrdinalChoice = parseOrdinalIndex(text) !== null;
            const matchesScopeName = scopes.some(s => {
                const nameFold = normalizeFold(s.name);
                return nameFold === folded
                    || (folded.length >= 3 && (nameFold.includes(folded) || folded.includes(nameFold)))
                    || Boolean(s.aliases?.some(a => normalizeFold(a) === folded));
            });
            if (isNumericChoice || isOrdinalChoice || matchesScopeName) {
                const candidate = makeTicketCandidate(receipt, openPendingProject, 'provide_hours', config);
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'armed_expectation_consumed',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: candidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: candidate,
                    candidates: [candidate],
                    nextPendingTurn: null,
                });
            }
        }
    }

    // 8b. Bare media announcement ("I'm about to send a photo") with a single editable ticket.
    if (isMediaAnnouncement(text) && receipt.mediaRefs.length === 0) {
        const editableOwn = openTickets.filter(t => t.ownerId === context.actor.id && isEditable(t.lifecycleState));
        if (editableOwn.length === 1) {
            const ticket = editableOwn[0];
            const expectation: PendingTurnPayload = {
                kind: 'expectation',
                expecting: 'MEDIA',
                targetTicketId: ticket.id,
                targetRevision: ticket.revision,
                scopeKind: ticket.scopeKind,
                scopeRef: ticket.scopeRef,
                expiresAt: new Date(nowMs + EXPECTATION_WINDOW_MS).toISOString(),
            };
            const candidate = makeTicketCandidate(receipt, ticket, 'attach_media', config);
            return baseOutcome(receipt, {
                handled: true,
                status: 'control',
                command: 'arm_media_expectation',
                proposal: makeProposal(receipt, {
                    kind: 'matched',
                    candidateKey: candidate.candidateKey,
                    source: 'rules',
                }),
                matchedCandidate: candidate,
                candidates: [candidate],
                nextPendingTurn: expectation as unknown as JsonValue,
                promptText: lang === 'es'
                    ? `Listo. Manda la foto del ticket #${ticket.id}.`
                    : `Ready. Send the photo for ticket #${ticket.id}.`,
            });
        }
    }

    // 9. Active 90s photo burst continuation.
    if (isBurstContinuation(text, receipt.mediaRefs.length)) {
        const recent = openTickets
            .filter(t => t.ownerId === context.actor.id && isEditable(t.lifecycleState))
            .filter(t => nowMs - Date.parse(t.updatedAt) <= BURST_WINDOW_MS)
            .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
        if (recent) {
            const candidate = makeTicketCandidate(receipt, recent, 'attach_media', config);
            return baseOutcome(receipt, {
                handled: true,
                status: 'matched',
                command: 'photo_burst',
                proposal: makeProposal(receipt, {
                    kind: 'matched',
                    candidateKey: candidate.candidateKey,
                    source: 'rules',
                }),
                matchedCandidate: candidate,
                candidates: [candidate],
                nextPendingTurn: expiredPendingCleared,
            });
        }
    }

    // 10. Foreman deterministic commands & 2-Carlos recipient disambiguation BEFORE Jev.
    if (context.actor.role === 'foreman' || context.actor.role === 'supervisor') {
        const foremanIntent = classifyForemanMessage(text, receipt.mediaRefs.length > 0);
        if (foremanIntent.kind === 'refuse_payroll_edit') {
            return baseOutcome(receipt, {
                handled: true,
                status: 'refused',
                command: 'refused',
                proposal: makeProposal(receipt, { kind: 'unresolved' }),
                refusal: {
                    reasonCode: 'FORBIDDEN_PAYROLL_WRITE',
                    message: lang === 'es'
                        ? 'Los encargados no pueden editar las horas de otro trabajador.'
                        : 'Foremen cannot edit another crew member’s payroll hours.',
                },
            });
        }
        if (foremanIntent.kind === 'greeting' || foremanIntent.kind === 'help' || foremanIntent.kind === 'end_of_day' || foremanIntent.kind === 'crew_status') {
            const cmdMap = {
                greeting: 'foreman_greeting',
                help: 'foreman_help',
                end_of_day: 'foreman_end_of_day',
                crew_status: 'foreman_crew_status',
            } as const;
            return baseOutcome(receipt, {
                handled: true,
                status: 'control',
                command: cmdMap[foremanIntent.kind],
                proposal: makeProposal(receipt, { kind: 'unresolved' }),
            });
        }
        if (foremanIntent.kind === 'collect_project_status') {
            const qFold = normalizeFold(foremanIntent.projectName);
            const matchedScope = scopes.find(s =>
                context.actor.scopeRefs.includes(s.scopeRef)
                && (normalizeFold(s.name) === qFold || s.aliases?.some(a => normalizeFold(a) === qFold)),
            );
            if (matchedScope) {
                const candidate: RouteCandidate = {
                    nodeId: receipt.nodeId,
                    packId: receipt.packId,
                    scopeKind: matchedScope.scopeKind,
                    scopeRef: matchedScope.scopeRef,
                    candidateKey: `scope:${matchedScope.scopeRef}:collect_crew_hours`,
                    description: `Collect crew status/hours on ${matchedScope.name}`,
                    workflow: pinWorkflow(config, 'collect_crew_hours'),
                    target: null,
                };
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'foreman_collect_project_status',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: candidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: candidate,
                    candidates: [candidate],
                    relayedQuestion: foremanIntent.question ?? null,
                });
            }
        }
        if (foremanIntent.kind === 'ask_worker') {
            const firstToken = foremanIntent.question.split(/\s+/)[0] ?? '';
            const twoWordQuery = firstToken ? `${foremanIntent.workerName} ${firstToken}` : '';
            const exactTwoWordMatches = twoWordQuery
                ? findMatchingRosterWorkers(twoWordQuery, context.actor, roster, true)
                : [];
            const matches = exactTwoWordMatches.length === 1
                ? exactTwoWordMatches
                : findMatchingRosterWorkers(foremanIntent.workerName, context.actor, roster);
            const effectiveQuestion = exactTwoWordMatches.length === 1
                ? foremanIntent.question.slice(firstToken.length).trim()
                : foremanIntent.question;

            if (matches.length === 1 && effectiveQuestion) {
                const worker = matches[0];
                const sharedScopeRef = worker.scopeRefs.find(s => context.actor.scopeRefs.includes(s)) ?? defaultScope.scopeRef;
                const candidate: RouteCandidate = {
                    nodeId: receipt.nodeId,
                    packId: receipt.packId,
                    scopeKind: 'project',
                    scopeRef: sharedScopeRef,
                    candidateKey: `relay:member:${worker.id}`,
                    description: `Relay question to ${worker.name}: "${effectiveQuestion}"`,
                    workflow: pinWorkflow(config, 'collect_crew_hours'),
                    target: null,
                };
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'foreman_ask_worker',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: candidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: candidate,
                    candidates: [candidate],
                    resolvedRecipientId: worker.id,
                    relayedQuestion: effectiveQuestion,
                });
            }
            if (matches.length > 1) {
                const candidates: RouteCandidate[] = matches.map(worker => {
                    const sharedScopeRef = worker.scopeRefs.find(s => context.actor.scopeRefs.includes(s)) ?? defaultScope.scopeRef;
                    return {
                        nodeId: receipt.nodeId,
                        packId: receipt.packId,
                        scopeKind: 'project',
                        scopeRef: sharedScopeRef,
                        candidateKey: `relay:member:${worker.id}`,
                        description: `Relay question to ${worker.name}`,
                        workflow: pinWorkflow(config, 'collect_crew_hours'),
                        target: null,
                    };
                });
                const names = matches.map(m => m.name);
                const promptText = lang === 'es'
                    ? `¿${names.slice(0, -1).join(', ')} o ${names[names.length - 1]}?`
                    : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}?`;
                const pending: PendingTurnPayload = {
                    kind: 'disambiguation',
                    promptKey: 'clarify_recipient',
                    candidateKeys: candidates.map(c => c.candidateKey),
                    candidates,
                    originalText: receipt.text,
                    originalMediaRefs: [...receipt.mediaRefs],
                    extractedHours: null,
                    questionToRelay: foremanIntent.question,
                    recipientChoices: matches.map((m, idx) => ({
                        memberId: m.id,
                        name: m.name,
                        candidateKey: candidates[idx].candidateKey,
                    })),
                    expiresAt: new Date(nowMs + DEFAULT_CONFIRM_WINDOW_MS).toISOString(),
                };
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'clarify',
                    command: 'recipient_clarify',
                    proposal: makeProposal(receipt, {
                        kind: 'clarify',
                        candidateKeys: candidates.map(c => c.candidateKey),
                        promptKey: 'clarify_recipient',
                    }),
                    candidates,
                    nextPendingTurn: pending as unknown as JsonValue,
                    promptText,
                });
            }
        }
    }

    // 11. Bare hours & Parity Precedence on open PENDING_HOURS drafts.
    const waitingDrafts = openTickets.filter(
        t => t.ownerId === context.actor.id && t.lifecycleState === 'PENDING_HOURS',
    );
    const bareHours = receipt.mediaRefs.length === 0 ? parseBareHours(text) : null;

    if (bareHours != null && waitingDrafts.length === 1) {
        // Retains precedence over any unquoted relay!
        const candidate = makeTicketCandidate(receipt, waitingDrafts[0], 'provide_hours', config);
        return baseOutcome(receipt, {
            handled: true,
            status: 'matched',
            command: 'open_hours_draft',
            proposal: makeProposal(receipt, {
                kind: 'matched',
                candidateKey: candidate.candidateKey,
                source: 'rules',
            }),
            matchedCandidate: candidate,
            candidates: [candidate],
            extractedHours: bareHours,
            nextPendingTurn: expiredPendingCleared,
        });
    }

    if (bareHours != null && waitingDrafts.length > 1) {
        const candidates = waitingDrafts.map(t => makeTicketCandidate(receipt, t, 'provide_hours', config));
        const lines = waitingDrafts.map((t, idx) => `${idx + 1}. #${t.id} ${t.summary}`).join('\n');
        const promptText = lang === 'es'
            ? `Tienes ${waitingDrafts.length} tickets esperando horas:\n${lines}\n¿En cuál registro ${formatHours(bareHours)} horas?`
            : `You have ${waitingDrafts.length} tickets waiting on hours:\n${lines}\nWhich one gets ${formatHours(bareHours)} hours?`;
        const pending: PendingTurnPayload = {
            kind: 'disambiguation',
            promptKey: 'clarify_open_ticket',
            candidateKeys: candidates.map(c => c.candidateKey),
            candidates,
            originalText: receipt.text,
            originalMediaRefs: [],
            extractedHours: bareHours,
            expiresAt: new Date(nowMs + DEFAULT_CONFIRM_WINDOW_MS).toISOString(),
        };
        return baseOutcome(receipt, {
            handled: true,
            status: 'clarify',
            command: 'multiple_tickets_clarify',
            proposal: makeProposal(receipt, {
                kind: 'clarify',
                candidateKeys: candidates.map(c => c.candidateKey),
                promptKey: 'clarify_open_ticket',
            }),
            candidates,
            extractedHours: bareHours,
            nextPendingTurn: pending as unknown as JsonValue,
            promptText,
        });
    }

    // Parity mode precedence: if worker has 1 open PENDING_HOURS draft and an unquoted relay is open,
    // an unquoted hours statement ("3.5 hours framing" / "3.5 horas en el marco") binds to the open hours draft.
    const statedHours = extractHoursFromText(text);
    const hasOpenUnquotedRelay = activeDeliveries.some(
        d => d.recipientId === context.actor.id && d.status === 'SENT',
    );
    if (mode === 'parity' && statedHours != null && waitingDrafts.length === 1 && hasOpenUnquotedRelay) {
        const candidate = makeTicketCandidate(receipt, waitingDrafts[0], 'provide_hours', config);
        return baseOutcome(receipt, {
            handled: true,
            status: 'matched',
            command: 'open_hours_draft',
            proposal: makeProposal(receipt, {
                kind: 'matched',
                candidateKey: candidate.candidateKey,
                source: 'rules',
            }),
            matchedCandidate: candidate,
            candidates: [candidate],
            extractedHours: statedHours,
            nextPendingTurn: expiredPendingCleared,
        });
    }

    // 12. Unambiguous single-scope new work log (stated hours, 0 open drafts, 0 open relays, 1 scope or exact English project match).
    if (statedHours != null && waitingDrafts.length === 0 && !hasOpenUnquotedRelay) {
        const authorizedScopes = scopes.filter(s => context.actor.scopeRefs.includes(s.scopeRef));
        const folded = normalizeFold(text);
        const explicitlyNamedScopes = authorizedScopes.filter(s =>
            folded.includes(normalizeFold(s.name))
            && normalizeFold(s.name).length >= 3,
        );
        if (explicitlyNamedScopes.length === 1 || (authorizedScopes.length === 1 && context.actor.scopeRefs.length === 1)) {
            const targetScope = explicitlyNamedScopes[0] ?? authorizedScopes[0];
            if (targetScope) {
                const candidate = makeScopeWorkCandidate(receipt, targetScope, config, false);
                return baseOutcome(receipt, {
                    handled: true,
                    status: 'matched',
                    command: 'single_scope_work_log',
                    proposal: makeProposal(receipt, {
                        kind: 'matched',
                        candidateKey: candidate.candidateKey,
                        source: 'rules',
                    }),
                    matchedCandidate: candidate,
                    candidates: [candidate],
                    extractedHours: statedHours,
                    nextPendingTurn: expiredPendingCleared,
                });
            }
        }
    }

    // Otherwise leave unresolved for scoped candidate generation & optional Jev System 1 routing.
    return baseOutcome(receipt, {
        handled: false,
        status: 'unresolved',
        command: 'unresolved',
        proposal: makeProposal(receipt, { kind: 'unresolved' }),
        extractedHours: statedHours,
        nextPendingTurn: expiredPendingCleared,
    });
}

export type System0GateResult =
    | { kind: 'terminal'; reply: string; outcome: ResolvedRouteOutcome }
    | { kind: 'continue'; outcome: ResolvedRouteOutcome };

/**
 * Run System 0 and return a terminal WhatsApp reply for outcomes that must not
 * fall through to crew/foreman handlers (refused payroll writes, clarifications
 * that already carry prompt text, trivial control replies).
 *
 * Matched domain actions return `continue` so existing handlers remain the executor.
 */
export function gateSystem0(
    receipt: InboundReceipt,
    context: RoutingContext,
): System0GateResult {
    const outcome = resolveDeterministicRoute(receipt, context);
    if (!outcome.handled) {
        return { kind: 'continue', outcome };
    }

    if (outcome.status === 'refused' && outcome.refusal?.message) {
        return { kind: 'terminal', reply: outcome.refusal.message, outcome };
    }

    if (outcome.status === 'clarify' && outcome.promptText) {
        return { kind: 'terminal', reply: outcome.promptText, outcome };
    }

    if (
        outcome.status === 'control'
        && outcome.promptText
        && (
            outcome.command === 'foreman_greeting'
            || outcome.command === 'foreman_help'
            || outcome.command === 'snooze'
            || outcome.command === 'confirm_no'
        )
    ) {
        return { kind: 'terminal', reply: outcome.promptText, outcome };
    }

    return { kind: 'continue', outcome };
}
