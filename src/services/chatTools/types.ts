import type { Sql } from 'postgres';
import type { ToolRiskTier } from '../../harness/types.js';
import type { MessageLocationPin } from '../../types/messaging.js';

export type ChatLanguage = 'en' | 'es';
export type ChatActorRole = 'worker' | 'foreman';
export type ChatSurface = 'whatsapp' | 'sms' | 'web_chat';

export interface ChatToolActor {
    id: number;
    company_id: number;
    full_name: string | null;
    language_preference: string | null;
    member_kind?: string | null;
    phone_number?: string | null;
}

export type TranslateFn = (input: {
    text: string;
    targetLanguage: ChatLanguage | 'auto';
}) => Promise<string>;

export type GeocodeFn = (address: string) => Promise<{ latitude: number; longitude: number } | null>;

export interface ChatToolContext {
    sql: Sql;
    actor: ChatToolActor;
    text: string;
    hasMedia: boolean;
    surface?: ChatSurface;
    replyToProviderId?: string | null;
    location?: MessageLocationPin;
    now?: Date;
    /** Optional test/override hooks for external I/O. */
    translateFn?: TranslateFn;
    geocodeFn?: GeocodeFn;
}

export interface ChatToolOutcome {
    handled: boolean;
    reply: string;
    toolId?: string;
    kind?: string;
}

/**
 * Self-contained chat tool contract.
 * Each tool owns its own deterministic matcher (`match`) and executor (`execute`),
 * declares its risk tier and allowed roles, and is dispatched through the central registry.
 */
export interface ChatTool<TMatch = unknown> {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly riskTier: ToolRiskTier;
    readonly allowedRoles: readonly ChatActorRole[];
    readonly surfaces?: readonly ChatSurface[];
    /** Lower priority runs earlier. Defaults to 100. */
    readonly priority: number;
    /**
     * Synchronous or async matcher. Return `null` if the message is not for this tool.
     * Note: role enforcement happens automatically in the registry AFTER `match` so an
     * unauthorized worker who types a foreman-only command gets a clear RBAC denial
     * instead of silently creating a bogus work-log ticket.
     */
    match(ctx: ChatToolContext): TMatch | null | Promise<TMatch | null>;
    execute(ctx: ChatToolContext, matched: TMatch): Promise<ChatToolOutcome>;
}

export interface ChatToolDescriptor {
    id: string;
    name: string;
    description: string;
    riskTier: ToolRiskTier;
    allowedRoles: readonly ChatActorRole[];
    priority: number;
}
