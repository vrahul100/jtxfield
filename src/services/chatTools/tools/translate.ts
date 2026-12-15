import Groq from 'groq-sdk';
import { recordUsageEvent } from '../../costTracker.js';
import { actorLang, actorRole, lookupOutboundMessage } from '../shared.js';
import type { ChatLanguage, ChatTool, ChatToolContext } from '../types.js';

export interface TranslateMatch {
    targetLanguage: ChatLanguage | 'auto';
    inlineText?: string;
    ticketId?: number;
}

let groqClient: Groq | null = null;
function getGroqClient(): Groq {
    if (!groqClient) {
        groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY });
    }
    return groqClient;
}

function parseTargetLanguage(rawTarget?: string): ChatLanguage | 'auto' {
    if (!rawTarget) return 'auto';
    const lower = rawTarget.toLowerCase();
    if (lower.startsWith('span') || lower.startsWith('espa')) return 'es';
    if (lower.startsWith('eng') || lower.startsWith('ingl')) return 'en';
    return 'auto';
}

export function parseTranslateCommand(text: string): TranslateMatch | null {
    const raw = text.trim();
    if (!raw) return null;

    // 1. Ticket translation: "translate #38 to english", "translate ticket 38", "traduce #38 al inglés"
    const ticketFirst = raw.match(
        /^(?:please\s+)?(?:translate|traduce|traducir|trad[uú]celo)\s+(?:ticket\s*)?#?(\d+)(?:\s+(?:to|into|in|a|al|en)\s+(spanish|espa[nñ]ol|english|ingl[eé]s))?[.!?]*$/i,
    );
    if (ticketFirst) {
        const ticketId = parseInt(ticketFirst[1], 10);
        if (Number.isFinite(ticketId) && ticketId > 0) {
            return {
                ticketId,
                targetLanguage: parseTargetLanguage(ticketFirst[2]),
            };
        }
    }

    const ticketAfterLang = raw.match(
        /^(?:please\s+)?(?:translate|traduce|traducir)\s+(?:to|into|in|a|al|en)\s+(spanish|espa[nñ]ol|english|ingl[eé]s)\s+(?:ticket\s*)?#(\d+)[.!?]*$/i,
    );
    if (ticketAfterLang) {
        const ticketId = parseInt(ticketAfterLang[2], 10);
        if (Number.isFinite(ticketId) && ticketId > 0) {
            return {
                ticketId,
                targetLanguage: parseTargetLanguage(ticketAfterLang[1]),
            };
        }
    }

    // 2. Bare / quote-reply translate: "translate", "translate to spanish", "traduce al inglés", "en español"
    const bareTranslate = raw.match(
        /^(?:please\s+)?(?:translate|traduce|traducir|trad[uú]celo)(?:\s+(?:this|that|it|message|last\s+(?:message|ticket)|esto|eso))?(?:\s+(?:to|into|in|a|al|en)\s+(spanish|espa[nñ]ol|english|ingl[eé]s))?[.!?]*$/i,
    );
    if (bareTranslate) {
        return { targetLanguage: parseTargetLanguage(bareTranslate[1]) };
    }

    if (/^(?:en\s+espa[nñ]ol|in\s+spanish)[.!?]*$/i.test(raw)) {
        return { targetLanguage: 'es' };
    }
    if (/^(?:en\s+ingl[eé]s|in\s+english)[.!?]*$/i.test(raw)) {
        return { targetLanguage: 'en' };
    }

    // 3. Inline translate: "translate: <text>", "translate to spanish: <text>", "traduce: <text>"
    const inlineTranslate = raw.match(
        /^(?:please\s+)?(?:translate|traduce|traducir)(?:\s+(?:to|into|a|al)\s+(spanish|espa[nñ]ol|english|ingl[eé]s))?\s*[:\-]\s*(.+)$/is,
    );
    if (inlineTranslate && inlineTranslate[2]?.trim()) {
        return {
            targetLanguage: parseTargetLanguage(inlineTranslate[1]),
            inlineText: inlineTranslate[2].trim(),
        };
    }

    // 4. Natural inline without colon: "translate to spanish <text>" / "traduce al inglés <text>"
    const inlineNatural = raw.match(
        /^(?:translate|traduce|traducir)\s+(?:to|into|a|al)\s+(spanish|espa[nñ]ol|english|ingl[eé]s)\s+(.+)$/is,
    );
    if (inlineNatural && inlineNatural[2]?.trim()) {
        const targetLanguage = parseTargetLanguage(inlineNatural[1]);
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

async function fetchTicketTextForTranslation(
    ctx: ChatToolContext,
    ticketId: number,
): Promise<{ id: number; text: string; projectName: string | null } | null> {
    const isForeman = actorRole(ctx.actor) === 'foreman';
    const [row] = await ctx.sql<{
        id: number;
        member_id: number;
        raw_text: string | null;
        summary: string | null;
        project_name: string | null;
    }[]>`
        SELECT b.id, b.member_id, b.raw_text, b.summary, p.name AS project_name
        FROM buckets b
        LEFT JOIN projects p ON p.id = b.project_id
        WHERE b.id = ${ticketId}
          AND b.node_id = ${ctx.actor.company_id}
        LIMIT 1
    `;
    if (!row || (!isForeman && Number(row.member_id) !== ctx.actor.id)) return null;
    const text = (row.raw_text || row.summary || '').trim();
    if (!text) return null;
    return { id: Number(row.id), text, projectName: row.project_name };
}

export const translateTool: ChatTool<TranslateMatch> = {
    id: 'chat.translate',
    name: 'Translate',
    description: 'Translates a ticket (#38), quote-replied message, or inline text EN ↔ ES via GENERAL_MODEL.',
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

        // 1. Explicit ticket translation ("translate #38 to english")
        if (matched.ticketId) {
            const ticket = await fetchTicketTextForTranslation(ctx, matched.ticketId);
            if (!ticket) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'translate_ticket',
                    reply: es
                        ? `No encontré contenido para traducir en el ticket #${matched.ticketId}.`
                        : `I couldn’t find text to translate on ticket #${matched.ticketId}.`,
                };
            }
            const effectiveTarget: ChatLanguage | 'auto' = matched.targetLanguage !== 'auto'
                ? matched.targetLanguage
                : (lang === 'es' ? 'en' : 'es');
            try {
                const translated = await translate({ text: ticket.text, targetLanguage: effectiveTarget });
                const tag = effectiveTarget === 'en' ? 'EN' : effectiveTarget === 'es' ? 'ES' : '';
                const header = tag ? `🌐 *Ticket #${ticket.id}* (${tag}):` : `🌐 *Ticket #${ticket.id}*:`;
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'translate_ticket',
                    reply: `${header}\n${translated}`,
                };
            } catch (err) {
                console.warn('[ChatTools:translate] Ticket translation failed:', err instanceof Error ? err.message : err);
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'translate_ticket',
                    reply: es
                        ? 'No pude traducir ese ticket ahora mismo. Inténtalo de nuevo en un momento.'
                        : 'I couldn’t translate that ticket right now. Please try again in a moment.',
                };
            }
        }

        // 2. Inline or quote-reply / recent-message translation
        let sourceText = matched.inlineText
            ?? await lookupOutboundMessage(ctx.sql, ctx.actor.company_id, ctx.actor.id, ctx.replyToProviderId);

        // Smart fallback: if the user did NOT quote-reply and asked "translate to english" right after
        // receiving a short English receipt like "Got it. 4h on ticket #38 ...", translate ticket #38's
        // actual work text instead of rewording our own English receipt!
        if (
            !matched.inlineText
            && !ctx.replyToProviderId
            && matched.targetLanguage === 'en'
            && sourceText
            && /^(?:Got it\.|Added details to ticket|Photo saved on)/i.test(sourceText)
        ) {
            const refMatch = sourceText.match(/ticket\s*#(\d+)/i);
            if (refMatch) {
                const ticket = await fetchTicketTextForTranslation(ctx, parseInt(refMatch[1], 10));
                if (ticket) {
                    try {
                        const translated = await translate({ text: ticket.text, targetLanguage: 'en' });
                        return {
                            handled: true,
                            toolId: this.id,
                            kind: 'translate_ticket',
                            reply: `🌐 *Ticket #${ticket.id}* (EN):\n${translated}`,
                        };
                    } catch {
                        // Fall through to standard translation below
                    }
                }
            }
        }

        if (!sourceText) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'translate',
                reply: es
                    ? 'Responde a un mensaje con "Traduce", escribe "Traduce #38 al inglés" o "Traduce: <texto>".'
                    : 'Reply to any message with "Translate to Spanish", send "Translate #38 to English", or "Translate: <text>".',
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
