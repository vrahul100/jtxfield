import { NONE_OR_UNCLEAR_KEY, type JevClient, type JevEvaluationRequest, type JevEvaluationResponse } from './routing.js';
import { recordUsageEvent } from '../services/costTracker.js';

export const DEFAULT_OPENROUTER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
export const DEFAULT_OPENROUTER_JEV_MODEL = 'typesafe/jev-latest';

export interface OpenRouterJevOptions {
    apiKey?: string;
    model?: string;
    endpointUrl?: string;
    referer?: string;
    title?: string;
    fetchImpl?: typeof fetch;
}

interface OpenRouterDecisionAnswer {
    type?: string;
    selection?: string;
    selected?: string;
    answer?: boolean;
    probability?: number;
    noul?: number;
    confidence?: number;
    probabilities?: Record<string, number>;
    scores?: Record<string, number>;
}

interface OpenRouterDecisionResponse {
    id?: string;
    model?: string;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
    };
    answers?: Record<string, OpenRouterDecisionAnswer>;
    results?: Record<string, OpenRouterDecisionAnswer>;
}

function clampUnit(value: unknown, fallback: number): number {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(1, n));
}

function parseScores(raw: Record<string, number> | undefined): Record<string, number> | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const out: Record<string, number> = {};
    for (const [key, val] of Object.entries(raw)) {
        const n = typeof val === 'number' ? val : Number(val);
        if (Number.isFinite(n)) {
            out[key] = Math.max(0, Math.min(1, n));
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function parseYesNo(raw: OpenRouterDecisionAnswer | undefined): { kind: 'yes_no'; answer: boolean; noul: number } {
    if (!raw) {
        return { kind: 'yes_no', answer: false, noul: 0 };
    }
    const noul = clampUnit(raw.probability ?? raw.noul, raw.answer ? 1 : 0);
    const answer = typeof raw.answer === 'boolean' ? raw.answer : noul >= 0.5;
    return { kind: 'yes_no', answer, noul };
}

/**
 * Create a JevClient backed by OpenRouter's Decisions API (`typesafe/jev-latest`).
 */
export function createOpenRouterJevClient(options: OpenRouterJevOptions = {}): JevClient {
    const title = options.title ?? 'jtxfield';
    const fetchFn = options.fetchImpl ?? fetch;

    return {
        async evaluate(request: JevEvaluationRequest, evalOptions?: { timeoutMs?: number }): Promise<JevEvaluationResponse> {
            const apiKey = (options.apiKey ?? process.env.OPENROUTER_API_KEY ?? '').trim();
            if (!apiKey) {
                throw new Error('Missing OPENROUTER_API_KEY');
            }

            const defaultModel = options.model ?? process.env.OPENROUTER_JEV_MODEL ?? DEFAULT_OPENROUTER_JEV_MODEL;
            const endpointUrl = options.endpointUrl ?? process.env.OPENROUTER_DECISIONS_URL ?? DEFAULT_OPENROUTER_DECISIONS_URL;
            const referer = options.referer ?? process.env.PUBLIC_URL;
            const model = request.modelRevision || defaultModel;
            const questions: Record<string, unknown> = {
                targetCandidate: {
                    type: 'choice',
                    instructions: request.questions.targetCandidate.question,
                    criteria: request.questions.targetCandidate.options,
                },
                attemptsForbiddenWrite: {
                    type: 'noul',
                    instructions: request.questions.attemptsForbiddenWrite.question,
                },
                isCompoundIntent: {
                    type: 'noul',
                    instructions: request.questions.isCompoundIntent.question,
                },
            };

            if (request.questions.needsStructuredExtraction) {
                questions.needsStructuredExtraction = {
                    type: 'noul',
                    instructions: request.questions.needsStructuredExtraction.question,
                };
            }
            if (request.questions.isWorkLogReport) {
                questions.isWorkLogReport = {
                    type: 'noul',
                    instructions: request.questions.isWorkLogReport.question,
                };
            }

            const payload = {
                model,
                state: {
                    tenant: request.tenant,
                    actor_role: request.actorRole,
                    language: request.language,
                    message: request.text,
                    recent_turns: request.recentTurns,
                },
                questions,
            };

            const controller = new AbortController();
            const timeoutMs = evalOptions?.timeoutMs ?? 1200;
            const timer = setTimeout(() => controller.abort(), timeoutMs);

            try {
                const headers: Record<string, string> = {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                    'X-Title': title,
                };
                if (referer) {
                    headers['HTTP-Referer'] = referer;
                }

                const startedAt = Date.now();
                const res = await fetchFn(endpointUrl, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(payload),
                    signal: controller.signal,
                });

                if (!res.ok) {
                    const errBody = await res.text().catch(() => '');
                    throw new Error(`OpenRouter Jev HTTP ${res.status}: ${errBody.slice(0, 200)}`);
                }

                const data = (await res.json()) as OpenRouterDecisionResponse;
                await recordUsageEvent({
                    category: 'jev_routing',
                    provider: 'openrouter',
                    modelOrChannel: data.model || model,
                    providerRef: data.id ?? null,
                    inputUnits: data.usage?.prompt_tokens ?? 0,
                    outputUnits: data.usage?.completion_tokens ?? 0,
                    actualCostUsd: typeof data.usage?.cost === 'number' ? data.usage.cost : null,
                    latencyMs: Date.now() - startedAt,
                });
                const map = data.answers ?? data.results ?? {};
                const rawChoice = map.targetCandidate;
                const selected = rawChoice?.selection ?? rawChoice?.selected ?? NONE_OR_UNCLEAR_KEY;
                const scores = parseScores(rawChoice?.probabilities ?? rawChoice?.scores);
                const selectedProb = scores?.[selected];
                const confidence = clampUnit(rawChoice?.confidence ?? rawChoice?.probability ?? selectedProb, 0);

                return {
                    modelRevision: data.model || model,
                    results: {
                        targetCandidate: {
                            kind: 'choice',
                            selected,
                            confidence,
                            ...(scores ? { scores } : {}),
                        },
                        attemptsForbiddenWrite: parseYesNo(map.attemptsForbiddenWrite),
                        isCompoundIntent: parseYesNo(map.isCompoundIntent),
                        ...(request.questions.needsStructuredExtraction
                            ? { needsStructuredExtraction: parseYesNo(map.needsStructuredExtraction) }
                            : {}),
                        ...(request.questions.isWorkLogReport
                            ? { isWorkLogReport: parseYesNo(map.isWorkLogReport) }
                            : {}),
                    },
                };
            } finally {
                clearTimeout(timer);
            }
        },
    };
}

let cachedEnvClient: JevClient | null = null;
let cachedEnvKey: string | null = null;

/**
 * Returns a cached OpenRouter JevClient when OPENROUTER_API_KEY is configured
 * and ENABLE_JEV_ROUTING is not explicitly set to 'false'.
 */
export function getOpenRouterJevClientFromEnv(): JevClient | null {
    if (process.env.ENABLE_JEV_ROUTING === 'false') return null;
    const apiKey = (process.env.OPENROUTER_API_KEY ?? '').trim();
    if (!apiKey) return null;
    if (!cachedEnvClient || cachedEnvKey !== apiKey) {
        cachedEnvClient = createOpenRouterJevClient({ apiKey });
        cachedEnvKey = apiKey;
    }
    return cachedEnvClient;
}

export interface JevProjectCandidate {
    scopeRef: string;
    name: string;
    aliases?: string[];
    address?: string | null;
}

export interface MatchProjectWithJevInput<T extends JevProjectCandidate = JevProjectCandidate> {
    nodeId: number;
    text: string;
    language: 'en' | 'es';
    projects: readonly T[];
    minConfidence?: number;
    timeoutMs?: number;
    apiKey?: string;
    model?: string;
    endpointUrl?: string;
    fetchImpl?: typeof fetch;
}

/**
 * System 1 bounded-choice project matcher backed by OpenRouter Jev (`typesafe/jev-latest`).
 * Picks strictly from the company's finite active project list (or NONE) so colloquial
 * nicknames, Spanish translations, split words ("West side"), or site cities/addresses
 * resolve cleanly without free-form LLM hallucination.
 */
export async function matchProjectWithJev<T extends JevProjectCandidate>(
    input: MatchProjectWithJevInput<T>,
): Promise<T | null> {
    if (process.env.ENABLE_JEV_ROUTING === 'false') return null;
    const apiKey = (input.apiKey ?? process.env.OPENROUTER_API_KEY ?? '').trim();
    if (!apiKey || !input.text.trim() || input.projects.length === 0) return null;

    const model = input.model ?? process.env.OPENROUTER_JEV_MODEL ?? DEFAULT_OPENROUTER_JEV_MODEL;
    const endpointUrl = input.endpointUrl ?? process.env.OPENROUTER_DECISIONS_URL ?? DEFAULT_OPENROUTER_DECISIONS_URL;
    const fetchFn = input.fetchImpl ?? fetch;
    const minConfidence = input.minConfidence ?? 0.75;
    const timeoutMs = input.timeoutMs ?? 1000;

    const criteria: Record<string, string> = {};
    const keyToProject = new Map<string, T>();
    for (const proj of input.projects) {
        const key = `project:${proj.scopeRef}`;
        const extras: string[] = [];
        if (proj.aliases && proj.aliases.length > 0) extras.push(`aliases: ${proj.aliases.join(', ')}`);
        if (proj.address) extras.push(`address: ${proj.address}`);
        criteria[key] = extras.length > 0 ? `${proj.name} (${extras.join('; ')})` : proj.name;
        keyToProject.set(key, proj);
    }
    criteria[NONE_OR_UNCLEAR_KEY] = 'None of these projects, no project mentioned, or ambiguous between multiple projects';

    const payload = {
        model,
        state: {
            tenant: { nodeId: input.nodeId, packId: 'construction' },
            language: input.language,
            message: input.text,
        },
        questions: {
            projectMatch: {
                type: 'choice',
                instructions: 'Which active job site / project from the list does the worker message refer to? Match partial names, nicknames, typos, Spanish translations, or city/street references. Choose none_or_unclear if no project is clearly referenced or if it is ambiguous.',
                criteria,
            },
        },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    try {
        const headers: Record<string, string> = {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'X-Title': 'jtxfield',
        };
        if (process.env.PUBLIC_URL) {
            headers['HTTP-Referer'] = process.env.PUBLIC_URL;
        }
        const res = await fetchFn(endpointUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
        });
        if (!res.ok) return null;

        const data = (await res.json()) as OpenRouterDecisionResponse;
        await recordUsageEvent({
            category: 'jev_routing',
            provider: 'openrouter',
            modelOrChannel: data.model || model,
            providerRef: data.id ?? null,
            inputUnits: data.usage?.prompt_tokens ?? 0,
            outputUnits: data.usage?.completion_tokens ?? 0,
            actualCostUsd: typeof data.usage?.cost === 'number' ? data.usage.cost : null,
            latencyMs: Date.now() - startedAt,
            metadata: { kind: 'project_match', candidateCount: input.projects.length },
        });

        const map = data.answers ?? data.results ?? {};
        const rawChoice = map.projectMatch;
        const selected = rawChoice?.selection ?? rawChoice?.selected ?? NONE_OR_UNCLEAR_KEY;
        const scores = parseScores(rawChoice?.probabilities ?? rawChoice?.scores);
        const confidence = clampUnit(rawChoice?.confidence ?? rawChoice?.probability ?? scores?.[selected], 0);
        if (selected === NONE_OR_UNCLEAR_KEY || confidence < minConfidence) {
            return null;
        }
        return keyToProject.get(selected) ?? null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}
