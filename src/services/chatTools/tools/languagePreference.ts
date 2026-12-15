import type { ChatLanguage, ChatTool, ChatToolContext } from '../types.js';

export interface LanguagePreferenceMatch {
    language: ChatLanguage;
}

export function parseLanguagePreferenceCommand(text: string): LanguagePreferenceMatch | null {
    const raw = text.trim();
    if (!raw) return null;

    if (/^(?:speak\s+spanish|switch\s+to\s+spanish|use\s+spanish|spanish\s+please|habla\s+espa[nñ]ol|cambia\s+a\s+espa[nñ]ol|en\s+espa[nñ]ol\s+por\s+favor|idioma\s+espa[nñ]ol)[.!?]*$/i.test(raw)) {
        return { language: 'es' };
    }
    if (/^(?:speak\s+english|switch\s+to\s+english|use\s+english|english\s+please|habla\s+ingl[eé]s|cambia\s+a\s+ingl[eé]s|en\s+ingl[eé]s\s+por\s+favor|idioma\s+ingl[eé]s)[.!?]*$/i.test(raw)) {
        return { language: 'en' };
    }
    return null;
}

export const languagePreferenceTool: ChatTool<LanguagePreferenceMatch> = {
    id: 'chat.language_preference',
    name: 'Language Preference',
    description: 'Switches the member’s persistent chat language between English and Spanish.',
    riskTier: 'effect_auto',
    allowedRoles: ['worker', 'foreman'],
    priority: 25,

    match(ctx: ChatToolContext): LanguagePreferenceMatch | null {
        if (ctx.hasMedia) return null;
        return parseLanguagePreferenceCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext, matched: LanguagePreferenceMatch) {
        await ctx.sql`
            UPDATE members
            SET language_preference = ${matched.language}
            WHERE id = ${ctx.actor.id} AND company_id = ${ctx.actor.company_id}
        `;
        return {
            handled: true,
            toolId: this.id,
            kind: 'set_language',
            reply: matched.language === 'es'
                ? '✅ Listo — a partir de ahora te responderé en español.'
                : '✅ Got it — I’ll reply to you in English from now on.',
        };
    },
};
