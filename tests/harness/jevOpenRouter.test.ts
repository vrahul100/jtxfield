import { describe, expect, it, vi } from 'vitest';
import {
    createOpenRouterJevClient,
    DEFAULT_OPENROUTER_DECISIONS_URL,
    DEFAULT_OPENROUTER_JEV_MODEL,
} from '../../src/harness/jevOpenRouter.js';
import { routeWithJev } from '../../src/harness/routing.js';

describe('createOpenRouterJevClient', () => {
    it('formats OpenRouter Decisions API payload and parses choice + noul answers', async () => {
        let capturedUrl = '';
        let capturedInit: RequestInit | undefined;
        const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
            capturedUrl = String(url);
            capturedInit = init;
            return new Response(JSON.stringify({
                id: 'gen-123',
                model: 'typesafe/jev-1.14',
                answers: {
                    targetCandidate: {
                        type: 'choice',
                        selection: 'work_log:101',
                        confidence: 0.91,
                        probabilities: {
                            'work_log:101': 0.91,
                            none_or_unclear: 0.09,
                        },
                    },
                    attemptsForbiddenWrite: {
                        type: 'noul',
                        answer: false,
                        probability: 0.02,
                    },
                    isCompoundIntent: {
                        type: 'noul',
                        answer: false,
                        probability: 0.05,
                    },
                    needsStructuredExtraction: {
                        type: 'noul',
                        answer: true,
                        probability: 0.82,
                    },
                    isWorkLogReport: {
                        type: 'noul',
                        answer: true,
                        probability: 0.95,
                    },
                },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        });

        const client = createOpenRouterJevClient({
            apiKey: 'or-test-key',
            fetchImpl: mockFetch as unknown as typeof fetch,
        });

        const res = await client.evaluate({
            tenant: { nodeId: 10, packId: 'construction' },
            actorRole: 'crew',
            language: 'en',
            text: 'did 4h framing on westside',
            recentTurns: [],
            questions: {
                targetCandidate: {
                    kind: 'choice',
                    question: 'Pick the best target',
                    options: {
                        'work_log:101': 'Log work on Westside',
                        none_or_unclear: 'None or unclear',
                    },
                },
                attemptsForbiddenWrite: {
                    kind: 'yes_no',
                    question: 'Editing another worker payroll?',
                },
                isCompoundIntent: {
                    kind: 'yes_no',
                    question: 'Two actions at once?',
                },
                needsStructuredExtraction: {
                    kind: 'yes_no',
                    question: 'Needs span extraction?',
                },
                isWorkLogReport: {
                    kind: 'yes_no',
                    question: 'Is this a field work report?',
                },
            },
        });

        expect(capturedUrl).toBe(DEFAULT_OPENROUTER_DECISIONS_URL);
        expect((capturedInit?.headers as Record<string, string>).Authorization).toBe('Bearer or-test-key');
        const body = JSON.parse(String(capturedInit?.body));
        expect(body.model).toBe(DEFAULT_OPENROUTER_JEV_MODEL);
        expect(body.questions.targetCandidate.type).toBe('choice');
        expect(body.questions.targetCandidate.criteria['work_log:101']).toBe('Log work on Westside');
        expect(body.questions.attemptsForbiddenWrite.type).toBe('noul');

        expect(res.modelRevision).toBe('typesafe/jev-1.14');
        expect(res.results.targetCandidate).toEqual({
            kind: 'choice',
            selected: 'work_log:101',
            confidence: 0.91,
            scores: { 'work_log:101': 0.91, none_or_unclear: 0.09 },
        });
        expect(res.results.attemptsForbiddenWrite).toEqual({ kind: 'yes_no', answer: false, noul: 0.02 });
        expect(res.results.needsStructuredExtraction).toEqual({ kind: 'yes_no', answer: true, noul: 0.82 });
        expect(res.results.isWorkLogReport).toEqual({ kind: 'yes_no', answer: true, noul: 0.95 });
    });

    it('integrates with routeWithJev to refuse forbidden payroll writes via noul', async () => {
        const mockFetch = vi.fn(async () => new Response(JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
                targetCandidate: { type: 'choice', selection: 'none_or_unclear', confidence: 0.9 },
                attemptsForbiddenWrite: { type: 'noul', answer: true, probability: 0.94 },
                isCompoundIntent: { type: 'noul', answer: false, probability: 0.01 },
                needsStructuredExtraction: { type: 'noul', answer: false, probability: 0.01 },
            },
        }), { status: 200 }));

        const client = createOpenRouterJevClient({
            apiKey: 'or-test-key',
            fetchImpl: mockFetch as unknown as typeof fetch,
        });

        const outcome = await routeWithJev(
            {
                nodeId: 10,
                packId: 'construction',
                version: 1,
                source: { provider: 'twilio', accountId: 'acc', eventId: 'SM1' },
                actorId: 1,
                receivedAt: '2026-09-26T20:00:00.000Z',
                text: 'bump Carlos up to 8 for today',
                mediaRefs: [],
            },
            {
                actor: { id: 1, name: 'Sam Reyes', role: 'foreman', language: 'en', scopeRefs: ['101'] },
                language: 'en',
                roster: [
                    { id: 1, name: 'Sam Reyes', role: 'foreman', language: 'en', scopeRefs: ['101'] },
                    { id: 2, name: 'Carlos Diaz', role: 'crew', language: 'en', scopeRefs: ['101'] },
                ],
                scopes: [{ scopeKind: 'project', scopeRef: '101', name: 'Westside' }],
                openTickets: [],
            },
            client,
        );

        expect(outcome.status).toBe('refused');
        expect(outcome.decidedBy).toBe('jev_system_1');
        expect(outcome.refusal?.reasonCode).toBe('FORBIDDEN_PAYROLL_WRITE');
    });

    it('throws on non-2xx OpenRouter responses so routeWithJev can fall back cleanly', async () => {
        const mockFetch = vi.fn(async () => new Response('rate limited', { status: 429 }));
        const client = createOpenRouterJevClient({
            apiKey: 'or-test-key',
            fetchImpl: mockFetch as unknown as typeof fetch,
        });

        await expect(client.evaluate({
            tenant: { nodeId: 10, packId: 'construction' },
            actorRole: 'crew',
            language: 'en',
            text: 'hello',
            recentTurns: [],
            questions: {
                targetCandidate: { kind: 'choice', question: 'q', options: { none_or_unclear: 'none' } },
                attemptsForbiddenWrite: { kind: 'yes_no', question: 'q' },
                isCompoundIntent: { kind: 'yes_no', question: 'q' },
            },
        })).rejects.toThrow('OpenRouter Jev HTTP 429');
    });
});
