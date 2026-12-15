import Groq from 'groq-sdk';
import { recordUsageEvent } from '../../costTracker.js';
import { actorLang, lookupOutboundMessage } from '../shared.js';
import type { ChatLanguage, ChatTool, ChatToolContext } from '../types.js';

export interface TranslateMatch {
    targetLanguage: ChatLanguage | 'auto';
    inlineText?: string;
}

let groqClient: Groq | null = null;
function getGroqClient(): Groq {
    if (!groqClient) {
        groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY });
    }
    return groqClient;
}

export function parseTranslateCommand(text: string): TranslateMatch | null {
    const raw = text.trim();
    if (!raw) return null;

    // 1. Bare / quote-reply translate: "translate", "translate to spanish", "traduce al inglés", "en español"
    const bareTranslate = raw.match(
        /^(?:please\s+)?(?:translate|traduce|traducir|trad[uú]celo)(?:\s+(?:this|that|it|message|esto|eso))?(?:\s+(?:to|into|in|a|al|en)\s+(spanish|espa[nñ]ol|english|ingl[eé]s))?[.!?]*$/i,
    );
    if (bareTranslate) {
        const target = bareTranslate[1]?.toLowerCase();
        if (!target) return { targetLanguage: 'auto' };
        return {
            targetLanguage: target.startsWith('span') || target.startsWith('espa') ? 'es' : 'en',
        };
    }

    if (/^(?:en\s+espa[nñ]ol|in\s+spanish)[.!?]*$/i.test(raw)) {
        return { targetLanguage: 'es' };
    }
    if (/^(?:en\s+ingl[eé]s|in\s+english)[.!?]*$/i.test(raw)) {
        return { targetLanguage: 'en' };
    }

    // 2. Inline translate: "translate: <text>", "translate to spanish: <text>", "traduce: <text>"
    const inlineTranslate = raw.match(
        /^(?:please\s+)?(?:translate|traduce|traducir)(?:\s+(?:to|into|a|al)\s+(spanish|espa[nñ]ol|english|ingl[eé]s))?\s*[:\-]\s*(.+)$/is,
    );
    if (inlineTranslate && inlineTranslate[2]?.trim()) {
        const target = inlineTranslate[1]?.toLowerCase();
        const targetLanguage: ChatLanguage | 'auto' = !target
            ? 'auto'
            : (target.startsWith('span') || target.startsWith('espa') ? 'es' : 'en');
        return { targetLanguage, inlineText: inlineTranslate[2].trim() };
    }

    // 3. Natural inline without colon: "translate to spanish <text>" / "traduce al inglés <text>"
    const inlineNatural = raw.match(
        /^(?:translate|traduce|traducir)\s+(?:to|into|a|al)\s+(spanish|espa[nñ]ol|english|ingl[eé]s)\s+(.+)$/is,
    );
    if (inlineNatural && inlineNatural[2]?.trim()) {
        const target = inlineNatural[1].toLowerCase();
        const targetLanguage: ChatLanguage = target.startsWith('span') || target.startsWith('espa') ? 'es' : 'en';
        const body = inlineNatural[2].trim();
        if (!/^(?:this|that|it|message|esto|eso)[.!?]*$/i.test(body)) {
            return { targetLanguage, inlineText: body };
        }
        return { targetLanguage };
    }

    return null;
}

export async function translateTextWithGroq(input: {
    text: string;
    targetLanguage: ChatLanguage | 'auto';
}): Promise<string> {
    const model = process.env.GENERAL_MODEL || 'openai/gpt-oss-20b';
    const targetInstruction = input.targetLanguage === 'es'
        ? 'Translate the following message into clear, natural Spanish suitable for a construction crew.'
        : input.targetLanguage === 'en'
            ? 'Translate the following message into clear, natural English suitable for a construction crew.'
            : 'If the message is primarily in English, translate it into natural Spanish. If it is primarily in Spanish, translate it into natural English.';

    const completion = await getGroqClient().chat.completions.create({
        model,
        temperature: 0.1,
        max_tokens: 450,
        messages: [
            {
                role: 'system',
                content: `${targetInstruction} Preserve ticket numbers (#12), project names, hours, URLs, and numbers exactly. Reply with ONLY the translated message, no preamble or quotes.`,
            },
            { role: 'user', content: input.text },
        ],
    });

    await recordUsageEvent({
        category: 'llm_general',
        provider: 'groq',
        modelOrChannel: model,
        inputUnits: completion.usage?.prompt_tokens ?? 0,
        outputUnits: completion.usage?.completion_tokens ?? 0,
        metadata: { purpose: 'chat_utility_translate', targetLanguage: input.targetLanguage },
    });

    const out = completion.choices[0]?.message?.content?.trim();
    if (!out) throw new Error('Empty translation response');
    return out;
}

export const translateTool: ChatTool<TranslateMatch> = {
    id: 'chat.translate',
    name: 'Translate',
    description: 'Quote-reply or inline EN ↔ ES translation via GENERAL_MODEL (metered).',
    riskTier: 'read',
    allowedRoles: ['worker', 'foreman'],
    priority: 20,

    match(ctx: ChatToolContext): TranslateMatch | null {
        if (ctx.hasMedia) return null;
        return parseTranslateCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext, matched: TranslateMatch) {
        const lang = actorLang(ctx.actor);
        const es = lang === 'es';
        const translate = ctx.translateFn ?? translateTextWithGroq;

        const sourceText = matched.inlineText
            ?? await lookupOutboundMessage(ctx.sql, ctx.actor.company_id, ctx.actor.id, ctx.replyToProviderId);

        if (!sourceText) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'translate',
                reply: es
                    ? 'Responde a un mensaje con "Traduce" o envía "Traduce al inglés: <texto>".'
                    : 'Reply to any message with "Translate to Spanish" or send "Translate to Spanish: <text>".',
            };
        }

        const effectiveTarget: ChatLanguage | 'auto' = matched.targetLanguage !== 'auto'
            ? matched.targetLanguage
            : (matched.inlineText ? 'auto' : (lang === 'es' ? 'es' : 'auto'));

        try {
            const translated = await translate({ text: sourceText, targetLanguage: effectiveTarget });
            return { handled: true, toolId: this.id, kind: 'translate', reply: translated };
        } catch (err) {
            console.warn('[ChatTools:translate] Translation failed:', err instanceof Error ? err.message : err);
            return {
                handled: true,
                toolId: this.id,
                kind: 'translate',
                reply: es
                    ? 'No pude traducir ese mensaje ahora mismo. Inténtalo de nuevo en un momento.'
                    : 'I couldn’t translate that right now. Please try again in a moment.',
            };
        }
    },
};
