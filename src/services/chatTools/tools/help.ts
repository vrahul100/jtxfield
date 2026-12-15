import { actorLang, actorRole } from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

export function parseHelpCommand(text: string): true | null {
    const raw = text.trim();
    if (!raw) return null;
    if (/^(?:help|commands|menu|\?|what\s+can\s+you\s+do|what\s+(?:tools|commands)(?:\s+do\s+you\s+have)?|list\s+(?:tools|commands)|ayuda|comandos|men[uú]|qu[eé]\s+puedes\s+hacer|qu[eé]\s+comandos\s+tienes)[.!?]*$/i.test(raw)) {
        return true;
    }
    return null;
}

export const helpTool: ChatTool<true> = {
    id: 'chat.help',
    name: 'Role-Aware Help',
    description: 'Returns a concise EN/ES command cheat sheet tailored to worker vs. foreman role.',
    riskTier: 'read',
    allowedRoles: ['worker', 'foreman'],
    priority: 40,

    match(ctx: ChatToolContext): true | null {
        if (ctx.hasMedia) return null;
        return parseHelpCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext) {
        const es = actorLang(ctx.actor) === 'es';
        const isForeman = actorRole(ctx.actor) === 'foreman';

        if (isForeman) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'help',
                reply: es
                    ? [
                        '🧰 *Comandos de Capataz*',
                        '• *Cuadrilla:* comparte un Contacto o escribe `Agrega Juan +1555... a Westside`, `Mueve a Juan a Oakridge`, `Mueve a todos de A a B`, `Quita a Juan`',
                        '• *Obras:* `Nueva obra: Nombre, Dirección`, `Actualiza dirección de Obra: ...`, `Pin para Obra` (o envía un pin 📍 de Ubicación), `Radio de Obra 300m`, `Cierra obra Nombre`',
                        '• *Coordinación:* `status`, `Hoy: ...`, `Esta semana: ...`, `pregúntale a Carlos ...`, `cierre`',
                        '• *Utilidades:* responde con `Traduce`, `Habla inglés`, `Mis horas`, `Mis obras`, `Dirección de Westside`',
                    ].join('\n')
                    : [
                        '🧰 *Foreman Commands*',
                        '• *Crew:* share a Contact card or send `Add Juan +1555... to Westside`, `Move Juan to Oakridge`, `Move everyone from A to B`, `Remove Juan`',
                        '• *Sites:* `New site: Name, Address`, `Update address for Site: ...`, `Set pin for Site` (or drop a 📍 Location pin), `Set Site radius 300m`, `Close site Name`',
                        '• *Coordination:* `status`, `Today: ...`, `This week: ...`, `ask Carlos ...`, `wrap up`',
                        '• *Utilities:* reply `Translate to Spanish`, `Speak Spanish`, `My hours`, `My sites`, `Address for Westside`',
                    ].join('\n'),
            };
        }

        return {
            handled: true,
            toolId: this.id,
            kind: 'help',
            reply: es
                ? [
                    '🧰 *Qué puedes enviarme:*',
                    '• *Registrar trabajo:* foto, nota de voz o texto (ej. `4 horas electricidad en Westside`)',
                    '• *Consultar:* `Mis horas`, `Mis horas esta semana`, `Mis tickets`, `Ver #12`, `Mis obras`, `Dirección de Westside`',
                    '• *Traducir:* responde a cualquier mensaje con `Traduce` o escribe `Traduce al inglés: <texto>`',
                    '• *Idioma / Ubicación:* `Habla inglés`, `UBICACION ON`, `UBICACION OFF`, `UNDO`',
                ].join('\n')
                : [
                    '🧰 *What you can send me:*',
                    '• *Log work:* photo, voice note, or text (e.g. `4 hours drywall at Westside`)',
                    '• *Look up:* `My hours`, `My hours this week`, `My tickets`, `Show #12`, `My sites`, `Address for Westside`',
                    '• *Translate:* reply to any message with `Translate to Spanish` or send `Translate to Spanish: <text>`',
                    '• *Language / GPS:* `Speak Spanish`, `LOCATION ON`, `LOCATION OFF`, `UNDO`',
                ].join('\n'),
        };
    },
};
