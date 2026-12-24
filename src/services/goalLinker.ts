import Groq from 'groq-sdk';
import type { Sql } from 'postgres';
import { PostgresHarnessStorage } from '../harness/postgres.js';
import { resolveMemberParticipant } from '../harness/runtime.js';
import type { OutboundIntent } from '../harness/types.js';
import { recordUsageEvent } from './costTracker.js';
import {
    isSiteGoalsSchemaAvailable,
    listEligibleGoalsForMatching,
    propagateMilestoneRisk,
    revertGoalEventsForBucket,
    type SiteGoalMatchSource,
    type SiteGoalRow,
    type SiteGoalSignal,
    type SiteGoalStatus,
} from './siteGoals.js';

export interface CandidateGoalMatch {
    goalId: number;
    goalTitle: string;
    signal: SiteGoalSignal;
    confidence: number;
    matchSource: SiteGoalMatchSource;
    blockerQuote?: string | null;
}

export interface GoalLinkerCompletionInput {
    siteName: string;
    ticketText: string;
    goals: ReadonlyArray<{ id: number; title: string; status: SiteGoalStatus }>;
    timeoutMs: number;
}

export interface GoalLinkerRawMatch {
    goalId: number;
    signal: SiteGoalSignal;
    confidence: number;
    blockerQuote?: string | null;
}

export type GoalLinkerCompletionFn = (
    input: GoalLinkerCompletionInput,
) => Promise<GoalLinkerRawMatch[]>;

export interface LinkBucketOptions {
    completeJson?: GoalLinkerCompletionFn;
    apiKey?: string;
    model?: string;
    timeoutMs?: number;
    now?: Date;
    skipBlockerAlert?: boolean;
}

export interface LinkBucketResult {
    matched: boolean;
    primaryMatch: CandidateGoalMatch | null;
    allMatches: CandidateGoalMatch[];
    newlyBlockedGoals: Array<{ goal: SiteGoalRow; quote: string }>;
    newlyCompletedGoals: SiteGoalRow[];
}

const GENERIC_NON_WORK_TOKENS = new Set([
    'hour', 'hours', 'hr', 'hrs', 'hora', 'horas', 'min', 'mins', 'minutes',
    'work', 'worked', 'working', 'trabajo', 'trabaje', 'trabajando', 'hice', 'hicimos',
    'today', 'hoy', 'ayer', 'yesterday', 'log', 'logged', 'ticket', 'report', 'update',
    'site', 'project', 'job', 'obra', 'proyecto', 'sitio', 'photo', 'photos', 'foto', 'fotos',
    'image', 'audio', 'voice', 'note', 'for', 'the', 'and', 'with', 'from', 'that', 'this',
    'con', 'para', 'por', 'del', 'las', 'los', 'una', 'uno', 'que',
]);

const BILINGUAL_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
    ['gate', 'door', 'latch', 'puerta', 'porton', 'cerrojo'],
    ['fence', 'fencing', 'post', 'posts', 'cerca', 'valla', 'poste', 'postes'],
    ['trench', 'trenching', 'dig', 'digging', 'dug', 'excavate', 'excavation', 'zanja', 'excavar', 'excavando', 'excave'],
    ['wire', 'wiring', 'electrical', 'electric', 'conduit', 'panel', 'breaker', 'rough', 'roughin', 'cable', 'cableado', 'electrico', 'electrica', 'tuberia'],
    ['drywall', 'sheetrock', 'gypsum', 'hang', 'hanging', 'hung', 'patch', 'patching', 'tablaroca', 'yeso', 'panel', 'paneles'],
    ['paint', 'painting', 'painted', 'primer', 'trim', 'baseboard', 'pintar', 'pintando', 'pintura', 'moldura'],
    ['pipe', 'piping', 'plumbing', 'water', 'drain', 'valve', 'leak', 'plomeria', 'agua', 'fuga', 'drenaje', 'valvula'],
    ['concrete', 'pour', 'pouring', 'poured', 'pad', 'slab', 'rebar', 'form', 'forms', 'concreto', 'cemento', 'losa', 'varilla'],
    ['frame', 'framing', 'framed', 'stud', 'studs', 'wall', 'walls', 'estructura', 'pared', 'paredes', 'muro'],
    ['roof', 'roofing', 'shingle', 'shingles', 'flashing', 'gutter', 'techo', 'tejado', 'canaleta'],
    ['tile', 'tiling', 'grout', 'floor', 'flooring', 'azulejo', 'piso', 'pisos', 'baldosa'],
    ['clean', 'cleaning', 'cleaned', 'cleanup', 'clear', 'cleared', 'sweep', 'debris', 'trash', 'dumpster', 'limpiar', 'limpieza', 'limpie', 'escombros', 'basura', 'despejar'],
    ['yard', 'tree', 'trees', 'brush', 'landscaping', 'lawn', 'jardin', 'arbol', 'arboles', 'poda'],
    ['north', 'norte'],
    ['south', 'sur'],
    ['east', 'este'],
    ['west', 'oeste'],
    ['back', 'rear', 'behind', 'trasera', 'trasero', 'atras'],
    ['front', 'entrance', 'frente', 'entrada'],
    ['upstairs', 'second', '2nd', 'arriba', 'segundo', 'segunda'],
    ['downstairs', 'first', '1st', 'basement', 'abajo', 'primero', 'sotano'],
];

const TOKEN_TO_CANONICAL = (() => {
    const map = new Map<string, string>();
    for (const group of BILINGUAL_SYNONYM_GROUPS) {
        const canonical = group[0];
        for (const word of group) {
            map.set(word, canonical);
        }
    }
    return map;
})();

function stripAccents(value: string): string {
    return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function stemToken(token: string): string {
    const mapped = TOKEN_TO_CANONICAL.get(token);
    if (mapped) return mapped;
    if (token.length > 5 && token.endsWith('ing')) {
        const base = token.slice(0, -3);
        const dedup = base.length >= 3 && base[base.length - 1] === base[base.length - 2] ? base.slice(0, -1) : base;
        return TOKEN_TO_CANONICAL.get(dedup) ?? TOKEN_TO_CANONICAL.get(base) ?? dedup;
    }
    if (token.length > 4 && token.endsWith('ed')) {
        const base = token.slice(0, -2);
        const baseE = token.slice(0, -1);
        return TOKEN_TO_CANONICAL.get(base) ?? TOKEN_TO_CANONICAL.get(baseE) ?? base;
    }
    if (token.length > 4 && token.endsWith('ando')) {
        const base = token.slice(0, -4) + 'ar';
        return TOKEN_TO_CANONICAL.get(base) ?? token.slice(0, -4);
    }
    if (token.length > 4 && token.endsWith('iendo')) {
        return token.slice(0, -5);
    }
    if (token.length > 4 && token.endsWith('s') && !token.endsWith('ss')) {
        const singular = token.slice(0, -1);
        return TOKEN_TO_CANONICAL.get(singular) ?? singular;
    }
    return token;
}

export function extractSemanticTokens(text: string, projectName?: string | null): string[] {
    let cleaned = stripAccents(text.toLowerCase());
    if (projectName) {
        const projClean = stripAccents(projectName.toLowerCase());
        for (const part of projClean.split(/[^a-z0-9]+/)) {
            if (part.length >= 3) {
                cleaned = cleaned.replace(new RegExp(`\\b${part}\\b`, 'g'), ' ');
            }
        }
    }
    const rawTokens = cleaned
        .replace(/\b\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|hora|horas)\b/g, ' ')
        .replace(/#\d+\b/g, ' ')
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3 && !/^\d+$/.test(t) && !GENERIC_NON_WORK_TOKENS.has(t));

    return Array.from(new Set(rawTokens.map(stemToken)));
}

export function hasMeaningfulWorkContext(text: string, projectName?: string | null): boolean {
    return extractSemanticTokens(text, projectName).length >= 1;
}

const PARTIAL_OR_NEGATED_RE =
    /\b(?:almost|nearly|not\s+(?:quite\s+)?(?:done|finished|complete|completed|ready|fixed)|haven'?t\s+finished|didn'?t\s+finish|still\s+(?:working|digging|fixing|installing|pulling|hanging|painting|cleaning)|half\s*way|part\s*way|started|starting|begin|beginning|continuing|in\s+progress|casi|falta(?:\s+poco)?|todavia\s+no|aun\s+no|no\s+(?:terminamos|termine|esta\s+listo)|empezamos|empece|seguimos)\b/i;

const COMPLETION_CUE_RE =
    /\b(?:finished|all\s+done|done\s+with|is\s+done|are\s+done|got\s+[\w\s]{1,25}\s+done|completed|wrapped\s+up|knocked\s+out|fixed|repaired|latches\s+(?:fine|now)|working\s+now|installed\s+all|fully\s+installed|cleared|cleaned\s+up|hooked\s+up|passed\s+inspection|ready\s+for\s+inspection|termine|terminamos|terminado|terminada|listo|lista|ya\s+quedo|completado|completamos|acabe|acabamos|arreglado|arregle|reparado)\b/i;

const BLOCKER_CUE_RE =
    /\b(?:stuck|blocked|stopped|on\s+hold|can'?t\s+(?:finish|continue|proceed|work)|cannot\s+(?:finish|continue|proceed)|waiting\s+(?:on|for)|ran\s+out\s+of|out\s+of\s+[a-z]+|missing\s+[a-z]+|need\s+more\s+[a-z]+|hit\s+(?:a\s+|an\s+)?(?:unmarked\s+)?(?:pipe|line|water|gas|cable|rock)|no\s+power|locked\s+out|failed\s+inspection|bloqueado|bloqueada|parado|parados|detenido|esperando|se\s+acabo|nos\s+falta|faltan|no\s+hay\s+[a-z]+|sin\s+material|golpeamos|rompimos)\b/i;

export function hasPartialOrNegatedCompletion(clause: string): boolean {
    return PARTIAL_OR_NEGATED_RE.test(stripAccents(clause));
}

export function hasExplicitCompletionCue(clause: string): boolean {
    const norm = stripAccents(clause);
    if (PARTIAL_OR_NEGATED_RE.test(norm)) return false;
    return COMPLETION_CUE_RE.test(norm);
}

export function extractBlockerCue(clause: string): string | null {
    const norm = stripAccents(clause);
    if (!BLOCKER_CUE_RE.test(norm)) return null;
    return clause.trim().slice(0, 220);
}

function splitTicketClauses(text: string): string[] {
    const parts = text
        .split(/(?:\r?\n|[.;]|,\s+(?:and|but|then|y|pero|luego)\s+|\s+(?:and\s+then|and\s+started|and\s+finished|and\s+also|but|pero|y\s+empezamos|y\s+termine)\s+)/i)
        .map((s) => s.trim())
        .filter(Boolean);
    return parts.length > 0 ? parts : [text.trim()];
}

export function classifyClauseSignal(clause: string): { signal: SiteGoalSignal; blockerQuote: string | null } {
    const blockerQuote = extractBlockerCue(clause);
    if (blockerQuote) {
        return { signal: 'blocked', blockerQuote };
    }
    if (hasExplicitCompletionCue(clause)) {
        return { signal: 'completed', blockerQuote: null };
    }
    return { signal: 'progress', blockerQuote: null };
}

/**
 * Deterministic bilingual EN/ES heuristic matcher.
 * Runs offline / in tests and enforces anti-hallucination thresholds.
 */
export function matchGoalsHeuristically(
    ticketText: string,
    siteName: string,
    goals: readonly SiteGoalRow[],
): CandidateGoalMatch[] {
    if (!ticketText.trim() || goals.length === 0) return [];
    if (!hasMeaningfulWorkContext(ticketText, siteName)) return [];

    const clauses = splitTicketClauses(ticketText);
    const goalTokensMap = new Map<number, string[]>();
    for (const g of goals) {
        const tokens = extractSemanticTokens(g.title, siteName).filter(
            (t) => !['get', 'finish', 'complete', 'fix', 'make', 'terminar', 'hacer'].includes(t),
        );
        goalTokensMap.set(g.id, tokens.length > 0 ? tokens : extractSemanticTokens(g.title, siteName));
    }

    const bestByGoal = new Map<number, CandidateGoalMatch>();

    for (const clause of clauses) {
        const clauseTokens = extractSemanticTokens(clause, siteName);
        if (clauseTokens.length === 0) continue;
        const { signal, blockerQuote } = classifyClauseSignal(clause);

        // Pick at most ONE best-matching goal per clause (active goals strictly beat already-completed goals)
        // so a single work log never double- or triple-counts hours across overlapping asks.
        let bestForClause: { match: CandidateGoalMatch; isActive: boolean } | null = null;

        for (const goal of goals) {
            const isActive = goal.status !== 'completed';
            if (!isActive && signal === 'blocked') continue;

            const gTokens = goalTokensMap.get(goal.id) ?? [];
            if (gTokens.length === 0) continue;

            const matchedTokens = gTokens.filter((gt) =>
                clauseTokens.some((ct) => ct === gt || (gt.length >= 4 && ct.length >= 4 && (ct.startsWith(gt) || gt.startsWith(ct)))),
            );
            if (matchedTokens.length === 0) continue;

            const recall = matchedTokens.length / gTokens.length;
            const precision = matchedTokens.length / clauseTokens.length;
            // Require either >=2 shared domain concepts OR >=50% recall of the goal's concepts
            if (matchedTokens.length < 2 && recall < 0.5) continue;

            const confidence = Math.min(0.96, Math.round((0.55 + recall * 0.3 + Math.min(precision, 0.5) * 0.2) * 100) / 100);
            if (confidence < 0.65) continue;

            const safeSignal: SiteGoalSignal =
                signal === 'completed' && confidence < 0.75 ? 'progress' : signal;

            const candidate: CandidateGoalMatch = {
                goalId: goal.id,
                goalTitle: goal.title,
                signal: safeSignal,
                confidence,
                matchSource: 'heuristic',
                blockerQuote,
            };

            if (
                !bestForClause
                || (isActive && !bestForClause.isActive)
                || (isActive === bestForClause.isActive && (
                    candidate.confidence > bestForClause.match.confidence
                    || (candidate.confidence === bestForClause.match.confidence && candidate.goalId > bestForClause.match.goalId)
                ))
            ) {
                bestForClause = { match: candidate, isActive };
            }
        }

        if (bestForClause) {
            const chosen = bestForClause.match;
            const existing = bestByGoal.get(chosen.goalId);
            const signalRank = { completed: 3, blocked: 3, progress: 1 };
            if (
                !existing
                || signalRank[chosen.signal] > signalRank[existing.signal]
                || (signalRank[chosen.signal] === signalRank[existing.signal] && chosen.confidence > existing.confidence)
            ) {
                bestByGoal.set(chosen.goalId, chosen);
            }
        }
    }

    return [...bestByGoal.values()].sort((a, b) => {
        const rank = { completed: 3, blocked: 3, progress: 1 };
        if (rank[b.signal] !== rank[a.signal]) return rank[b.signal] - rank[a.signal];
        return b.confidence - a.confidence;
    });
}

let cachedGroqClient: Groq | null = null;
let cachedGroqKey: string | null = null;

function createDefaultGroqGoalMatcher(options: LinkBucketOptions): GoalLinkerCompletionFn {
    return async ({ siteName, ticketText, goals, timeoutMs }) => {
        const apiKey = (options.apiKey ?? process.env.GROQ_API_KEY ?? '').trim();
        if (!apiKey) throw new Error('Missing GROQ_API_KEY');
        if (!cachedGroqClient || cachedGroqKey !== apiKey) {
            cachedGroqClient = new Groq({ apiKey });
            cachedGroqKey = apiKey;
        }
        const model = options.model ?? process.env.GENERAL_MODEL ?? 'openai/gpt-oss-20b';

        const prompt = [
            'You are an experienced construction Office Manager matching a crew work log to active Boss Asks on the same job site.',
            `Site: ${siteName}`,
            'Active Boss Asks:',
            ...goals.map((g) => `- id=${g.id} [${g.status}]: "${g.title}"`),
            '',
            `Crew update: "${ticketText}"`,
            '',
            'Return strict JSON ONLY in the shape:',
            '{"matches":[{"goalId":number,"signal":"progress"|"completed"|"blocked","confidence":0.0..1.0,"blockerQuote":string|null}]}',
            'Rules:',
            '1. Match ONLY if the crew update clearly worked on that ask (English or Spanish). If unrelated general site work, return {"matches":[]}.',
            '2. Use "completed" ONLY when the crew explicitly states that specific ask is finished/done/fixed/listo/terminado. If they say "almost done", "nearly", "casi", or just describe hours worked, use "progress".',
            '3. Use "blocked" ONLY when the crew reports an obstacle stopping work (missing materials, hit pipe, waiting on inspection) and copy a short blockerQuote.',
            '4. Return at most ONE best goal per distinct work task (never duplicate the same hours across similar/overlapping asks). Prefer active (open/in_progress/blocked) asks over already-completed asks, and NEVER attach a "blocked" signal to a completed ask.',
        ].join('\n');

        let timer: ReturnType<typeof setTimeout> | undefined;
        const startedAt = Date.now();
        const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Goal linker timed out after ${timeoutMs}ms`)), timeoutMs);
        });

        try {
            const response = await Promise.race([
                cachedGroqClient.chat.completions.create({
                    model,
                    messages: [{ role: 'user', content: prompt }],
                    temperature: 0,
                    max_tokens: 260,
                    response_format: { type: 'json_object' },
                }),
                timeoutPromise,
            ]);

            await recordUsageEvent({
                category: 'llm_general',
                provider: 'groq',
                modelOrChannel: model,
                inputUnits: response.usage?.prompt_tokens ?? 0,
                outputUnits: response.usage?.completion_tokens ?? 0,
                latencyMs: Date.now() - startedAt,
                metadata: { purpose: 'goal_linker' },
            });

            const rawContent = response.choices[0]?.message?.content ?? '{}';
            const parsed = JSON.parse(rawContent) as { matches?: unknown[] };
            if (!Array.isArray(parsed.matches)) return [];

            const out: GoalLinkerRawMatch[] = [];
            for (const item of parsed.matches) {
                if (!item || typeof item !== 'object') continue;
                const rec = item as Record<string, unknown>;
                const goalId = Number(rec.goalId);
                const signal = rec.signal;
                const confidence = Number(rec.confidence);
                if (
                    Number.isInteger(goalId)
                    && (signal === 'progress' || signal === 'completed' || signal === 'blocked')
                    && Number.isFinite(confidence)
                ) {
                    out.push({
                        goalId,
                        signal,
                        confidence: Math.max(0, Math.min(1, confidence)),
                        blockerQuote: typeof rec.blockerQuote === 'string' ? rec.blockerQuote.trim().slice(0, 220) : null,
                    });
                }
            }
            return out;
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    };
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            return parsed.map((x) => String(x).trim()).filter(Boolean);
        }
    } catch {
        if (raw.trim()) return [raw.trim()];
    }
    return [];
}

function buildCombinedTicketEvidenceText(bucket: {
    summary: string | null;
    raw_text: string | null;
    transcripts: string | null;
}): string {
    const parts: string[] = [];
    const raw = (bucket.raw_text ?? '').trim();
    const summary = (bucket.summary ?? '').trim();
    const transcripts = parseJsonStringArray(bucket.transcripts);

    if (raw) parts.push(raw);
    for (const t of transcripts) {
        if (!parts.some((p) => p.toLowerCase().includes(t.toLowerCase()))) {
            parts.push(t);
        }
    }
    if (
        summary
        && !/^site\s+photo$/i.test(summary)
        && !/^work\s+log$/i.test(summary)
        && !parts.some((p) => p.toLowerCase().includes(summary.toLowerCase()))
    ) {
        parts.push(summary);
    }
    return parts.join('. ').trim();
}

/**
 * Evaluates a committed/updated work ticket (`bucket`) against eligible `site_goals`
 * on its project, updates `buckets.goal_*` + `site_goals.status` + `site_goal_events`,
 * and optionally triggers a Boss/Lead blocker alert.
 */
export async function linkBucketToSiteGoals(
    sql: Sql,
    params: {
        nodeId: number;
        bucketId: number;
        actorMemberId?: number | null;
    },
    options: LinkBucketOptions = {},
): Promise<LinkBucketResult> {
    const empty: LinkBucketResult = {
        matched: false,
        primaryMatch: null,
        allMatches: [],
        newlyBlockedGoals: [],
        newlyCompletedGoals: [],
    };

    if (!(await isSiteGoalsSchemaAvailable(sql))) return empty;

    const [bucket] = await sql<{
        id: number;
        node_id: number;
        project_id: number | null;
        member_id: number;
        summary: string | null;
        raw_text: string | null;
        transcripts: string | null;
        status: string | null;
        goal_id: number | null;
        goal_signal: SiteGoalSignal | null;
        goal_match_source: SiteGoalMatchSource | null;
        project_name: string | null;
    }[]>`
        SELECT
            b.id,
            b.node_id,
            b.project_id,
            b.member_id,
            b.summary,
            b.raw_text,
            b.transcripts,
            b.status,
            b.goal_id,
            b.goal_signal,
            b.goal_match_source,
            p.name AS project_name
        FROM buckets b
        LEFT JOIN projects p ON p.id = b.project_id
        WHERE b.id = ${params.bucketId} AND b.node_id = ${params.nodeId}
        LIMIT 1
    `;

    if (!bucket || !bucket.project_id) return empty;
    if (bucket.status === 'rejected' || bucket.status === 'deleted' || bucket.status === 'draft_project') {
        return empty;
    }
    // Respect explicit Office manual override unless ticket moved to a different project
    if (bucket.goal_match_source === 'manual' && bucket.goal_id !== null) {
        const [linkedGoal] = await sql<{ project_id: number }[]>`
            SELECT project_id FROM site_goals WHERE id = ${bucket.goal_id} AND node_id = ${params.nodeId}
        `;
        if (linkedGoal && linkedGoal.project_id === bucket.project_id) {
            return empty;
        }
        await revertGoalEventsForBucket(sql, params.nodeId, bucket.id);
    }

    // If bucket previously auto-linked to a goal on a DIFFERENT project (project move!), revert old link first
    if (bucket.goal_id !== null) {
        const [prevGoal] = await sql<{ project_id: number }[]>`
            SELECT project_id FROM site_goals WHERE id = ${bucket.goal_id} AND node_id = ${params.nodeId}
        `;
        if (!prevGoal || prevGoal.project_id !== bucket.project_id) {
            await revertGoalEventsForBucket(sql, params.nodeId, bucket.id);
        }
    }

    const now = options.now ?? new Date();
    const eligibleGoals = await listEligibleGoalsForMatching(sql, params.nodeId, bucket.project_id, now);
    if (eligibleGoals.length === 0) return empty;

    const siteName = bucket.project_name || `Site #${bucket.project_id}`;
    const evidenceText = buildCombinedTicketEvidenceText(bucket);
    if (!hasMeaningfulWorkContext(evidenceText, siteName)) {
        return empty;
    }

    const goalById = new Map<number, SiteGoalRow>(eligibleGoals.map((g) => [g.id, g]));
    let candidates: CandidateGoalMatch[] = [];

    const hasCustomComplete = typeof options.completeJson === 'function';
    const canCallLiveLlm =
        hasCustomComplete
        || (process.env.NODE_ENV !== 'test' && Boolean((options.apiKey ?? process.env.GROQ_API_KEY)?.trim()));

    if (canCallLiveLlm) {
        try {
            const completeFn = options.completeJson ?? createDefaultGroqGoalMatcher(options);
            const rawMatches = await completeFn({
                siteName,
                ticketText: evidenceText,
                goals: eligibleGoals.map((g) => ({ id: g.id, title: g.title, status: g.status })),
                timeoutMs: options.timeoutMs ?? 2500,
            });

            const wholeTextPartialOnly =
                hasPartialOrNegatedCompletion(evidenceText) && splitTicketClauses(evidenceText).length === 1;

            for (const m of rawMatches) {
                const goal = goalById.get(m.goalId);
                if (!goal) continue;
                if (m.confidence < 0.65) continue;

                let safeSignal: SiteGoalSignal = m.signal;
                if (safeSignal === 'completed') {
                    if (wholeTextPartialOnly || m.confidence < 0.78) {
                        safeSignal = 'progress';
                    }
                } else if (safeSignal === 'blocked' && m.confidence < 0.7) {
                    safeSignal = 'progress';
                }

                candidates.push({
                    goalId: goal.id,
                    goalTitle: goal.title,
                    signal: safeSignal,
                    confidence: Math.round(m.confidence * 1000) / 1000,
                    matchSource: 'ai',
                    blockerQuote: safeSignal === 'blocked' ? (m.blockerQuote || extractBlockerCue(evidenceText) || evidenceText.slice(0, 180)) : null,
                });
            }
        } catch (err) {
            console.warn('[GoalLinker] LLM pass failed, falling back to heuristic:', err instanceof Error ? err.message : err);
        }
    }

    if (candidates.length === 0) {
        candidates = matchGoalsHeuristically(evidenceText, siteName, eligibleGoals);
    }

    if (candidates.length === 0) return empty;

    // Enforce anti-double-counting & active-goal priority deterministically (for both LLM and heuristic results):
    // 1. Never attach a 'blocked' signal to an already-completed goal.
    candidates = candidates.filter((c) => {
        const g = goalById.get(c.goalId);
        return !(g?.status === 'completed' && c.signal === 'blocked');
    });
    if (candidates.length === 0) return empty;

    // 2. If any active goal matched, drop already-completed goals so active asks always win.
    const hasActiveMatch = candidates.some((c) => goalById.get(c.goalId)?.status !== 'completed');
    if (hasActiveMatch) {
        candidates = candidates.filter((c) => goalById.get(c.goalId)?.status !== 'completed');
    }

    // 3. Sort so active + completed/blocked + highest confidence + newest goal win, and cap to distinct clause count
    //    so a single-clause log never double/triple-counts hours across overlapping asks.
    candidates.sort((a, b) => {
        const aActive = goalById.get(a.goalId)?.status !== 'completed' ? 1 : 0;
        const bActive = goalById.get(b.goalId)?.status !== 'completed' ? 1 : 0;
        if (bActive !== aActive) return bActive - aActive;
        const rank = { completed: 3, blocked: 3, progress: 1 };
        if (rank[b.signal] !== rank[a.signal]) return rank[b.signal] - rank[a.signal];
        if (b.confidence !== a.confidence) return b.confidence - a.confidence;
        return b.goalId - a.goalId;
    });
    const maxDistinctGoals = Math.max(1, splitTicketClauses(evidenceText).length);
    candidates = candidates.slice(0, maxDistinctGoals);

    // If re-evaluating an existing ticket (e.g. detail append), revert prior auto events from this bucket first so state stays clean & idempotent
    await revertGoalEventsForBucket(sql, params.nodeId, bucket.id);

    const primary = candidates[0];
    await sql`
        UPDATE buckets
        SET
            goal_id = ${primary.goalId},
            goal_signal = ${primary.signal},
            goal_match_confidence = ${primary.confidence},
            goal_match_source = ${primary.matchSource},
            updated_at = now()
        WHERE id = ${bucket.id} AND node_id = ${params.nodeId}
    `;

    const newlyBlockedGoals: Array<{ goal: SiteGoalRow; quote: string }> = [];
    const newlyCompletedGoals: SiteGoalRow[] = [];

    for (const match of candidates) {
        const [freshGoal] = await sql<SiteGoalRow[]>`
            SELECT * FROM site_goals WHERE id = ${match.goalId} AND node_id = ${params.nodeId}
        `;
        if (!freshGoal) continue;

        let nextStatus: SiteGoalStatus = freshGoal.status;
        let nextBlockerNote = freshGoal.blocker_note;
        let nextBlockerBucketId = freshGoal.blocker_bucket_id;
        let nextCompletedAt = freshGoal.completed_at;
        let nextCompletedByBucketId = freshGoal.completed_by_bucket_id;

        if (match.signal === 'completed') {
            nextStatus = 'completed';
            nextBlockerNote = null;
            nextBlockerBucketId = null;
            if (freshGoal.status !== 'completed') {
                nextCompletedAt = now.toISOString();
                nextCompletedByBucketId = bucket.id;
            }
        } else if (match.signal === 'blocked') {
            if (freshGoal.status !== 'completed') {
                nextStatus = 'blocked';
                nextBlockerNote = match.blockerQuote || evidenceText.slice(0, 200);
                nextBlockerBucketId = bucket.id;
            }
        } else if (match.signal === 'progress') {
            if (freshGoal.status === 'open') {
                nextStatus = 'in_progress';
            }
        }

        const [updatedGoal] = await sql<SiteGoalRow[]>`
            UPDATE site_goals
            SET
                status = ${nextStatus},
                blocker_note = ${nextBlockerNote},
                blocker_bucket_id = ${nextBlockerBucketId},
                completed_at = ${nextCompletedAt},
                completed_by_bucket_id = ${nextCompletedByBucketId},
                updated_at = now()
            WHERE id = ${freshGoal.id} AND node_id = ${params.nodeId}
            RETURNING *
        `;

        await sql`
            INSERT INTO site_goal_events (
                node_id,
                goal_id,
                bucket_id,
                actor_member_id,
                event_type,
                confidence,
                match_source,
                note,
                prev_status,
                prev_blocker_note,
                prev_blocker_bucket_id,
                prev_completed_at,
                prev_completed_by_bucket_id
            ) VALUES (
                ${params.nodeId},
                ${freshGoal.id},
                ${bucket.id},
                ${params.actorMemberId ?? bucket.member_id},
                ${match.signal},
                ${match.confidence},
                ${match.matchSource},
                ${match.blockerQuote ?? evidenceText.slice(0, 200)},
                ${freshGoal.status},
                ${freshGoal.blocker_note},
                ${freshGoal.blocker_bucket_id},
                ${freshGoal.completed_at},
                ${freshGoal.completed_by_bucket_id}
            )
        `;

        if (freshGoal.status !== 'blocked' && nextStatus === 'blocked' && updatedGoal) {
            newlyBlockedGoals.push({
                goal: updatedGoal,
                quote: nextBlockerNote || evidenceText.slice(0, 160),
            });
        }
        if (freshGoal.status !== 'completed' && nextStatus === 'completed' && updatedGoal) {
            newlyCompletedGoals.push(updatedGoal);
        }

        if (freshGoal.parent_goal_id) {
            await propagateMilestoneRisk(sql, params.nodeId, freshGoal.parent_goal_id).catch(() => {
                // Non-fatal on pre-0018 test schemas.
            });
        }
    }

    if (!options.skipBlockerAlert && newlyBlockedGoals.length > 0) {
        await enqueueGoalBlockerAlerts(sql, {
            nodeId: params.nodeId,
            projectId: bucket.project_id,
            projectName: siteName,
            bucketId: bucket.id,
            workerMemberId: params.actorMemberId ?? bucket.member_id,
            blocked: newlyBlockedGoals,
            now,
        }).catch((err) => {
            console.warn('[GoalLinker] Blocker alert enqueue failed:', err instanceof Error ? err.message : err);
        });
    }

    return {
        matched: true,
        primaryMatch: primary,
        allMatches: candidates,
        newlyBlockedGoals,
        newlyCompletedGoals,
    };
}

/**
 * Decorates an existing single-line crew receipt with a compact `🎯` / `✅` / `⚠️` goal tag
 * without sending any extra WhatsApp/SMS message.
 */
export function decorateReplyWithGoalMatch(
    reply: string,
    match: CandidateGoalMatch | null,
    lang: 'en' | 'es' = 'en',
): string {
    if (!reply || !match) return reply;
    // Avoid double-tagging
    if (reply.includes('🎯') || reply.includes(`(${match.goalTitle})`)) return reply;

    const shortTitle = match.goalTitle.length > 42 ? `${match.goalTitle.slice(0, 39)}...` : match.goalTitle;
    const tag =
        match.signal === 'completed'
            ? `(✅ ${shortTitle})`
            : match.signal === 'blocked'
                ? lang === 'es'
                    ? `(⚠️ ${shortTitle} — bloqueado)`
                    : `(⚠️ ${shortTitle} — blocked)`
                : `(🎯 ${shortTitle})`;

    // Insert right before ". Reply UNDO" / ". Responde UNDO" if present, otherwise before trailing period
    const undoSplit = reply.match(/^([\s\S]*?)(\.\s+(?:Reply|Responde)\s+UNDO[\s\S]*)$/i);
    if (undoSplit) {
        return `${undoSplit[1]} ${tag}${undoSplit[2]}`;
    }

    const lines = reply.split('\n');
    const first = lines[0].replace(/[.!]$/, '');
    lines[0] = `${first} ${tag}.`;
    return lines.join('\n');
}

async function enqueueGoalBlockerAlerts(
    sql: Sql,
    params: {
        nodeId: number;
        projectId: number;
        projectName: string;
        bucketId: number;
        workerMemberId: number;
        blocked: ReadonlyArray<{ goal: SiteGoalRow; quote: string }>;
        now: Date;
    },
): Promise<void> {
    const [outboxTable] = await sql<{ ok: boolean }[]>`
        SELECT to_regclass('public.outbound_intents') IS NOT NULL AS ok
    `;
    if (!outboxTable?.ok) return;

    const [worker] = await sql<{ full_name: string | null }[]>`
        SELECT full_name FROM members WHERE id = ${params.workerMemberId}
    `;
    const workerLabel = worker?.full_name || `Worker #${params.workerMemberId}`;

    // Notify Site Digest Lead if set, otherwise active company Field Leads (`member_kind = 'foreman'`)
    const recipients = await sql<{ id: number; language_preference: string | null }[]>`
        SELECT m.id, m.language_preference
        FROM members m
        WHERE m.company_id = ${params.nodeId}
          AND m.status = 'active'
          AND m.id <> ${params.workerMemberId}
          AND (
              m.id = (SELECT foreman_id FROM projects WHERE id = ${params.projectId})
              OR m.member_kind = 'foreman'
          )
        ORDER BY
            CASE WHEN m.id = (SELECT foreman_id FROM projects WHERE id = ${params.projectId}) THEN 0 ELSE 1 END,
            m.id ASC
        LIMIT 3
    `;
    if (recipients.length === 0) return;

    const storage = new PostgresHarnessStorage(sql);
    const tenant = { nodeId: params.nodeId, packId: 'construction' as const };
    const nowIso = params.now.toISOString();
    const expiresIso = new Date(params.now.getTime() + 8 * 60 * 60 * 1000).toISOString();

    for (const r of recipients) {
        const participant = await resolveMemberParticipant(sql, tenant, r.id);
        if (!participant) continue;
        const es = r.language_preference === 'es';
        const lines = params.blocked.map(({ goal, quote }) =>
            es
                ? `⚠️ Meta bloqueada en ${params.projectName} — "${goal.title}" (${workerLabel}, ticket #${params.bucketId}): "${quote}"`
                : `⚠️ Goal blocked at ${params.projectName} — "${goal.title}" (${workerLabel}, ticket #${params.bucketId}): "${quote}"`,
        );

        const effectKey = `goal_blocker:n${params.nodeId}:b${params.bucketId}:r${r.id}`;
        const intent: OutboundIntent = {
            nodeId: params.nodeId,
            packId: 'construction',
            effectKey,
            scopeKind: 'project',
            scopeRef: String(params.projectId),
            recipientId: r.id,
            channel: participant.channel,
            purpose: 'blocker',
            body: lines.join('\n'),
            releaseAt: nowIso,
            expiresAt: expiresIso,
            source: {
                provider: 'harness',
                accountId: `node-${params.nodeId}`,
                eventId: effectKey,
            },
        };
        await storage.enqueue(intent);
    }
}
