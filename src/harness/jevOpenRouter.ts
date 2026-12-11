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
