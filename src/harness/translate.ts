import Groq from 'groq-sdk';
import { recordUsageEvent } from '../services/costTracker.js';

export interface TranslateCompletionRequest {
    system: string;
    user: string;
    timeoutMs: number;
}

export type TranslateCompletionFn = (request: TranslateCompletionRequest) => Promise<string>;

export interface TranslateOptions {
    apiKey?: string;
    model?: string;
    timeoutMs?: number;
    complete?: TranslateCompletionFn;
}

export interface TranslateTextResult {
    text: string;
    originalText: string;
    sourceLang: string;
    targetLang: string;
    translated: boolean;
    degraded: boolean;
}

export interface InboundReplyTranslationInput {
    senderName: string;
    question?: string | null;
    replyText: string;
    sourceLang?: string | null;
    targetLang?: string | null;
}

export interface InboundReplyTranslationResult extends TranslateTextResult {
    formatted: string;
}

export interface Translator {
    translateOutbound(
        body: string,
        sourceLang: string | null | undefined,
        targetLang: string | null | undefined,
    ): Promise<TranslateTextResult>;
    translateInboundReply(input: InboundReplyTranslationInput): Promise<InboundReplyTranslationResult>;
}

const LANGUAGE_NAMES: Record<string, string> = {
    en: 'English',
    es: 'Spanish',
    pt: 'Portuguese',
    fr: 'French',
};

export function normalizeLanguage(lang: string | null | undefined): string {
    if (!lang) return 'en';
    const base = lang.trim().toLowerCase().split(/[-_]/)[0];
    return base || 'en';
}

function languageLabel(code: string): string {
    return LANGUAGE_NAMES[code] ?? code;
}

function extractTicketRefs(text: string): string[] {
    return [...new Set(text.match(/#\d+\b/g) ?? [])];
}

function parseCompletionOutput(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed) as { translation?: unknown; translated?: unknown; text?: unknown };
            const candidate = parsed.translation ?? parsed.translated ?? parsed.text;
            if (typeof candidate === 'string') return candidate.trim();
        } catch {
            // Fall through to plain text handling if the model returned non-JSON.
        }
    }
    return trimmed;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            onTimeout?.();
            reject(new Error(`Translation timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
}

function createGroqCompletion(options: TranslateOptions): TranslateCompletionFn {
    let cachedClient: Groq | null = null;
    let cachedKey: string | null = null;

    return async ({ system, user, timeoutMs }) => {
        const apiKey = options.apiKey ?? process.env.GROQ_API_KEY ?? '';
        if (!apiKey.trim()) {
            throw new Error('Missing GROQ_API_KEY');
        }
        if (!cachedClient || cachedKey !== apiKey) {
            cachedClient = new Groq({ apiKey });
            cachedKey = apiKey;
        }
        const controller = new AbortController();
        const model = options.model || process.env.TRANSLATION_MODEL || process.env.GENERAL_MODEL || 'openai/gpt-oss-20b';
        const startedAt = Date.now();
        const call = cachedClient.chat.completions.create(
            {
                model,
                temperature: 0.1,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: system },
                    { role: 'user', content: user },
                ],
            },
            { signal: controller.signal },
        );
        const completion = await withTimeout(call, timeoutMs, () => controller.abort());
        await recordUsageEvent({
            category: 'translation',
            provider: 'groq',
            modelOrChannel: model,
            providerRef: completion.id ?? null,
            inputUnits: completion.usage?.prompt_tokens ?? 0,
            outputUnits: completion.usage?.completion_tokens ?? 0,
            latencyMs: Date.now() - startedAt,
        });
        return completion.choices[0]?.message?.content ?? '';
    };
}

export async function translateText(
    text: string,
    sourceLangInput: string | null | undefined,
    targetLangInput: string | null | undefined,
    options: TranslateOptions = {},
): Promise<TranslateTextResult> {
    const sourceLang = normalizeLanguage(sourceLangInput);
    const targetLang = normalizeLanguage(targetLangInput);

    if (sourceLang === targetLang || !text.trim()) {
        return {
            text,
            originalText: text,
            sourceLang,
            targetLang,
            translated: false,
            degraded: false,
        };
    }

    const timeoutMs = options.timeoutMs ?? 4_000;
    const complete = options.complete ?? createGroqCompletion(options);
    const system = [
        `You are a precise operational translator translating from ${languageLabel(sourceLang)} (${sourceLang}) to ${languageLabel(targetLang)} (${targetLang}).`,
        'Rules:',
        '1. Preserve proper nouns, person names, project/site/stage/zone names, measurements, numbers, and #ticket IDs (like #11) verbatim.',
        '2. Keep the tone concise and natural for field messaging.',
        '3. Output strictly JSON: {"translation": "<translated text>"}.',
    ].join('\n');

    try {
        const rawOutput = await withTimeout(complete({ system, user: text, timeoutMs }), timeoutMs);
        const candidate = parseCompletionOutput(rawOutput);
        if (!candidate) {
            return { text, originalText: text, sourceLang, targetLang, translated: false, degraded: true };
        }
        const requiredTickets = extractTicketRefs(text);
        if (requiredTickets.some(ref => !candidate.includes(ref))) {
            return { text, originalText: text, sourceLang, targetLang, translated: false, degraded: true };
        }
        return {
            text: candidate,
            originalText: text,
            sourceLang,
            targetLang,
            translated: true,
            degraded: false,
        };
    } catch {
        return {
            text,
            originalText: text,
            sourceLang,
            targetLang,
            translated: false,
            degraded: true,
        };
    }
}

export async function translateOutbound(
    body: string,
    sourceLang: string | null | undefined,
    targetLang: string | null | undefined,
    options: TranslateOptions = {},
): Promise<TranslateTextResult> {
    return translateText(body, sourceLang, targetLang, options);
}

export async function translateInboundReply(
    input: InboundReplyTranslationInput,
    options: TranslateOptions = {},
): Promise<InboundReplyTranslationResult> {
    const raw = input.replyText.trim();
    const sender = input.senderName.trim() || 'Worker';
    const question = input.question?.trim() || null;
    const result = await translateText(raw, input.sourceLang, input.targetLang, options);

    const header = question
        ? `${sender} replied to "${question}":`
        : `${sender} replied:`;
    const quoteLine = result.translated
        ? `"${result.text}" (orig: "${raw}")`
        : `"${raw}"`;

    return {
        ...result,
        originalText: raw,
        formatted: `${header}\n${quoteLine}`,
    };
}

export function createTranslator(options: TranslateOptions = {}): Translator {
    return {
        translateOutbound: (body, sourceLang, targetLang) => translateOutbound(body, sourceLang, targetLang, options),
        translateInboundReply: (input) => translateInboundReply(input, options),
    };
}
