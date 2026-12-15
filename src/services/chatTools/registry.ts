import { actorLang, actorRole } from './shared.js';
import { crewOnboardingTool } from './tools/crewOnboarding.js';
import { crewRosterTool } from './tools/crewRoster.js';
import { helpTool } from './tools/help.js';
import { languagePreferenceTool } from './tools/languagePreference.js';
import { legalInfoTool } from './tools/legal.js';
import { locationConsentTool } from './tools/locationConsent.js';
import { pendingForemanActionTool } from './tools/pendingConfirmation.js';
import { siteDirectoryTool } from './tools/siteDirectory.js';
import { siteManagementTool } from './tools/siteManagement.js';
import { translateTool } from './tools/translate.js';
import { workerSelfServiceTool } from './tools/workerSelfService.js';
import type { ChatTool, ChatToolContext, ChatToolDescriptor, ChatToolOutcome } from './types.js';

/**
 * Default ordered registry of all cleanly separated chat support tools.
 * Ordered by ascending `priority` (lower runs first).
 */
export const DEFAULT_CHAT_TOOLS: readonly ChatTool<any>[] = [
    pendingForemanActionTool, // 10: YES/NO destructive confirmations & WhatsApp Location Pins
    locationConsentTool,      // 15: LOCATION ON / OFF / UBICACION ON / OFF
    legalInfoTool,            // 16: TERMS / PRIVACY / LICENSE / LEGAL
    translateTool,            // 20: Quote-reply & inline translation
    languagePreferenceTool,   // 25: Persistent EN/ES language toggle
    workerSelfServiceTool,    // 30: My hours / TOTAL, My tickets, Show #id
    siteDirectoryTool,        // 35: My sites, Address for <site>
    helpTool,                 // 40: Role-aware Help
    crewOnboardingTool,       // 45: Foreman-only text crew onboarding & pending contact-draft site replies
    crewRosterTool,           // 50: Foreman-only crew moves & YES-confirmed deactivation
    siteManagementTool,       // 55: Foreman-only site setup, radius, aliases, pin, YES-confirmed close
].sort((a, b) => a.priority - b.priority);

/**
 * Returns structured metadata for every registered chat tool (useful for docs, diagnostics, tests).
 */
export function listChatTools(tools: readonly ChatTool<any>[] = DEFAULT_CHAT_TOOLS): ChatToolDescriptor[] {
    return tools.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        riskTier: t.riskTier,
        allowedRoles: [...t.allowedRoles],
        priority: t.priority,
    }));
}

/**
 * Dispatches an inbound chat turn across the registered tools in priority order.
 * Enforces surface filtering and RBAC uniformly from each tool's declaration.
 */
export async function runChatTools(
    ctx: ChatToolContext,
    tools: readonly ChatTool<any>[] = DEFAULT_CHAT_TOOLS,
): Promise<ChatToolOutcome> {
    const role = actorRole(ctx.actor);
    const es = actorLang(ctx.actor) === 'es';
    const surface = ctx.surface ?? 'whatsapp';

    for (const tool of tools) {
        if (tool.surfaces && !tool.surfaces.includes(surface)) {
            continue;
        }
        const matched = await tool.match(ctx);
        if (matched === null || matched === undefined) {
            continue;
        }
        if (!tool.allowedRoles.includes(role)) {
            return {
                handled: true,
                toolId: tool.id,
                kind: 'forbidden',
                reply: es
                    ? 'Solo un capataz activo puede usar este comando.'
                    : 'Only an active foreman can run that command.',
            };
        }
        const outcome = await tool.execute(ctx, matched);
        if (outcome.handled) {
            return {
                ...outcome,
                toolId: outcome.toolId ?? tool.id,
            };
        }
    }

    return { handled: false, reply: '' };
}
