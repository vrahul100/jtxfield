import type { Sql } from 'postgres';
import { withinCustomerCareWindow } from '../services/foremanAgent/time.js';
import {
    buildSessionConversationId,
    estimateSmsSegments,
    getCostContext,
    recordUsageEvent,
    runWithCostContext,
} from '../services/costTracker.js';
import { normalizeLanguage, type Translator } from './translate.js';
import type { Dispatcher, OutboundIntent, SendResult, Tenant } from './types.js';

export const TWILIO_STATUS_PATH = '/api/webhooks/twilio/status';

export function twilioStatusCallbackUrl(attemptToken: string): string | undefined {
    const host = process.env.PUBLIC_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL;
    if (!host) return undefined;
    const url = new URL(TWILIO_STATUS_PATH, host.includes('://') ? host : `https://${host}`);
    url.searchParams.set('attempt', attemptToken);
    return url.toString();
}

export type PolicyVerdict =
    | { decision: 'ALLOW_FREEFORM' }
    | { decision: 'USE_TEMPLATE'; templateKey: string; variables: Record<string, string> }
    | { decision: 'DEFER'; releaseAt: Date; reason: string; autoQueue: boolean }
    | { decision: 'CONFIRM'; prompt: string }
    | { decision: 'DENY'; reasonCode: string; userMessage: string };

export interface Participant {
    id: number;
    nodeId?: number;
    fullName?: string | null;
    phone: string;
    language?: string | null;
    channel?: 'whatsapp' | 'sms';
    lastInboundAt?: Date | string | null;
}

export interface TransportPolicyContext {
    purpose?: OutboundIntent['purpose'];
    body?: string;
    scopeRef?: string;
}

export interface ChannelAdapter {
    channel: 'whatsapp' | 'sms' | 'slack';
    evaluateTransportPolicy(
        recipient: Participant,
        now: Date,
        context?: TransportPolicyContext,
    ): PolicyVerdict;
    sendFreeform(to: string, body: string, attemptToken?: string): Promise<SendResult>;
    sendTemplate?(
        to: string,
        templateKey: string,
        variables: Record<string, string>,
        attemptToken?: string,
    ): Promise<SendResult>;
}

export type TwilioTransportRequest = (
    | { channel: 'whatsapp' | 'sms'; kind: 'freeform'; to: string; body: string }
    | {
        channel: 'whatsapp' | 'sms';
        kind: 'template';
        to: string;
        templateKey: string;
        variables: Record<string, string>;
    }
) & { attemptToken?: string };

export interface TwilioApiOutcome {
    ok: boolean;
    sid?: string;
    statusCode?: number;
    errorCode?: number | string;
    error?: string;
}

export type TwilioTransportResult = SendResult | TwilioApiOutcome;
export type TwilioTransport = (request: TwilioTransportRequest) => Promise<TwilioTransportResult>;

export interface TemplateConfigEntry {
    en?: string;
    es?: string;
    [lang: string]: string | undefined | ((ctx: {
        recipient: Participant;
        body: string;
        purpose: OutboundIntent['purpose'];
        scopeRef?: string;
    }) => Record<string, string>);
    buildVariables?: (ctx: {
        recipient: Participant;
        body: string;
        purpose: OutboundIntent['purpose'];
        scopeRef?: string;
    }) => Record<string, string>;
}

export type WhatsAppTemplateCatalog = Partial<Record<OutboundIntent['purpose'] | 'default', TemplateConfigEntry>>;

export interface TwilioAdapterOptions {
    transport?: TwilioTransport;
    templates?: WhatsAppTemplateCatalog;
    accountSid?: string;
    authToken?: string;
    fromWhatsApp?: string;
    fromSms?: string;
    fetchFn?: typeof fetch;
}

function isSendResult(value: TwilioTransportResult): value is SendResult {
    return 'status' in value && (
        value.status === 'accepted'
        || value.status === 'rejected'
        || value.status === 'unknown'
    );
}

const UNCERTAIN_ERROR_PATTERN = /timed?\s*out|timeout|abort|econnreset|etimedout|ehostunreach|enetunreach|socket\s*hang\s*up|network|fetch\s*failed|5\d\d|gateway|unavailable/i;
const RETRYABLE_ERROR_PATTERN = /rate\s*limit|too\s*many\s*requests|429|temporarily\s*throttled/i;
const DEFINITE_CONFIG_ERROR_PATTERN = /missing\s+twilio\s+credentials|missing\s+(?:whatsapp|sms)\s+from\s+number|invalid\s+phone/i;

export function classifyTwilioOutcome(outcome: TwilioTransportResult): SendResult {
    if (isSendResult(outcome)) return outcome;

    if (outcome.ok) {
        if (outcome.sid && outcome.sid.trim()) {
            return { status: 'accepted', providerMessageId: outcome.sid };
        }
        return { status: 'unknown' };
    }

    const code = outcome.statusCode;
    if (code !== undefined) {
        if (code === 429) return { status: 'rejected', retryable: true };
        if (code === 408 || code >= 500) return { status: 'unknown' };
        if (code >= 400 && code < 500) return { status: 'rejected', retryable: false };
    }

    const err = outcome.error ?? '';
    if (DEFINITE_CONFIG_ERROR_PATTERN.test(err)) {
        return { status: 'rejected', retryable: false };
    }
    if (RETRYABLE_ERROR_PATTERN.test(err)) {
        return { status: 'rejected', retryable: true };
    }
    if (UNCERTAIN_ERROR_PATTERN.test(err)) {
        return { status: 'unknown' };
    }

    return { status: 'rejected', retryable: false };
}

function createDefaultTwilioTransport(options: TwilioAdapterOptions): TwilioTransport {
    return async (request) => {
        const accountSid = options.accountSid ?? process.env.TWILIO_ACCOUNT_SID ?? '';
        const authToken = options.authToken ?? process.env.TWILIO_AUTH_TOKEN ?? '';
        if (!accountSid || !authToken) {
            return { status: 'rejected', retryable: false };
        }

        const fromNumber = request.channel === 'whatsapp'
            ? (options.fromWhatsApp ?? process.env.TWILIO_FROM_WHATSAPP ?? 'whatsapp:+14155238886')
            : (options.fromSms ?? process.env.TWILIO_FROM_NUMBER ?? '');
        if (!fromNumber) {
            return { status: 'rejected', retryable: false };
        }

        const toNumber = request.channel === 'whatsapp' && !request.to.startsWith('whatsapp:')
            ? `whatsapp:${request.to}`
            : request.to;

        const params = new URLSearchParams({ To: toNumber, From: fromNumber });
        const callbackUrl = request.attemptToken ? twilioStatusCallbackUrl(request.attemptToken) : undefined;
        if (callbackUrl) params.set('StatusCallback', callbackUrl);
        if (request.kind === 'freeform') {
            params.set('Body', request.body);
        } else {
            params.set('ContentSid', request.templateKey);
            params.set('ContentVariables', JSON.stringify(request.variables));
        }

        const fetchImpl = options.fetchFn ?? fetch;
        try {
            const startedAt = Date.now();
            const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
            const response = await fetchImpl(url, {
                method: 'POST',
                headers: {
                    Authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: params,
            });
            let data: { sid?: string; code?: number; message?: string } = {};
            try {
                data = (await response.json()) as { sid?: string; code?: number; message?: string };
            } catch {
                if (response.ok) return { status: 'unknown' };
            }
            if (!response.ok) {
                return classifyTwilioOutcome({
                    ok: false,
                    statusCode: response.status,
                    errorCode: data.code,
                    error: data.message || `HTTP ${response.status}`,
                });
            }
            const outcome = classifyTwilioOutcome({ ok: true, sid: data.sid, statusCode: response.status });
            if (outcome.status === 'accepted') {
                const modelOrChannel = request.channel === 'sms'
                    ? 'sms_segment'
                    : (request.kind === 'template' ? 'whatsapp_template' : 'whatsapp_session');
                const units = request.channel === 'sms' && request.kind === 'freeform'
                    ? estimateSmsSegments(request.body)
                    : 1;
                await recordUsageEvent({
                    category: 'messaging_out',
                    provider: 'twilio',
                    modelOrChannel,
                    providerRef: outcome.providerMessageId,
                    inputUnits: units,
                    latencyMs: Date.now() - startedAt,
                    metadata: { channel: request.channel, kind: request.kind },
                });
            }
            return outcome;
        } catch {
            // Network or timeout errors after issuing POST have uncertain provider acceptance.
            return { status: 'unknown' };
        }
    };
}

function resolveTemplateForRecipient(
    templates: WhatsAppTemplateCatalog | undefined,
    recipient: Participant,
    context?: TransportPolicyContext,
): { templateKey: string; variables: Record<string, string> } | null {
    if (!templates) return null;
    const purpose = context?.purpose ?? 'relay';
    const lang = normalizeLanguage(recipient.language);
    const entry = templates[purpose] ?? templates.default;
    if (!entry) return null;

    const rawTemplate = entry[lang] ?? entry.en;
    if (typeof rawTemplate !== 'string' || !rawTemplate.trim()) {
        return null;
    }

    const body = context?.body ?? '';
    const variables = entry.buildVariables
        ? entry.buildVariables({
            recipient,
            body,
            purpose,
            scopeRef: context?.scopeRef,
        })
        : {
            '1': recipient.fullName?.trim() || recipient.phone,
            '2': body,
            ...(context?.scopeRef ? { '3': context.scopeRef } : {}),
        };

    return { templateKey: rawTemplate, variables };
}

export function createTwilioWhatsAppAdapter(options: TwilioAdapterOptions = {}): ChannelAdapter {
    const transport = options.transport ?? createDefaultTwilioTransport(options);

    return {
        channel: 'whatsapp',
        evaluateTransportPolicy(recipient, now, context) {
            if (!recipient.phone?.trim()) {
                return {
                    decision: 'DENY',
                    reasonCode: 'missing_phone',
                    userMessage: 'Recipient has no phone number configured.',
                };
            }
            if (withinCustomerCareWindow(recipient.lastInboundAt ?? null, now)) {
                return { decision: 'ALLOW_FREEFORM' };
            }
            const resolved = resolveTemplateForRecipient(options.templates, recipient, context);
            if (resolved) {
                return {
                    decision: 'USE_TEMPLATE',
                    templateKey: resolved.templateKey,
                    variables: resolved.variables,
                };
            }
            return {
                decision: 'DENY',
                reasonCode: 'outside_24h_window',
                userMessage: 'Recipient is outside the 24-hour WhatsApp window and no template is configured.',
            };
        },
        async sendFreeform(to, body, attemptToken) {
            if (!to.trim()) return { status: 'rejected', retryable: false };
            try {
                const outcome = await transport({ channel: 'whatsapp', kind: 'freeform', to, body, ...(attemptToken ? { attemptToken } : {}) });
                return classifyTwilioOutcome(outcome);
            } catch {
                return { status: 'unknown' };
            }
        },
        async sendTemplate(to, templateKey, variables, attemptToken) {
            if (!to.trim() || !templateKey.trim()) return { status: 'rejected', retryable: false };
            try {
                const outcome = await transport({
                    channel: 'whatsapp',
                    kind: 'template',
                    to,
                    templateKey,
                    variables,
                    ...(attemptToken ? { attemptToken } : {}),
                });
                return classifyTwilioOutcome(outcome);
            } catch {
                return { status: 'unknown' };
            }
        },
    };
}

export function createTwilioSmsAdapter(options: TwilioAdapterOptions = {}): ChannelAdapter {
    const transport = options.transport ?? createDefaultTwilioTransport(options);

    return {
        channel: 'sms',
        evaluateTransportPolicy(recipient) {
            if (!recipient.phone?.trim()) {
                return {
                    decision: 'DENY',
                    reasonCode: 'missing_phone',
                    userMessage: 'Recipient has no phone number configured.',
                };
            }
            return { decision: 'ALLOW_FREEFORM' };
        },
        async sendFreeform(to, body, attemptToken) {
            if (!to.trim()) return { status: 'rejected', retryable: false };
            try {
                const outcome = await transport({ channel: 'sms', kind: 'freeform', to, body, ...(attemptToken ? { attemptToken } : {}) });
                return classifyTwilioOutcome(outcome);
            } catch {
                return { status: 'unknown' };
            }
        },
    };
}

export interface DispatchedMessageAudit {
    intent: OutboundIntent;
    recipient: Participant;
    mode: 'freeform' | 'template';
    templateKey?: string;
    variables?: Record<string, string>;
    outboundBody: string;
    outboundLang: string;
    result: SendResult;
}

export interface HarnessDispatcherOptions {
    resolveParticipant: (tenant: Tenant, memberId: number) => Promise<Participant | null> | Participant | null;
    adapters: Partial<Record<OutboundIntent['channel'], ChannelAdapter>>;
    clock?: () => Date;
    translator?: Translator;
    defaultSourceLanguage?: string;
    costSql?: Sql;
    onDispatched?: (audit: DispatchedMessageAudit) => Promise<void> | void;
}

const TRANSLATABLE_PURPOSES = new Set<OutboundIntent['purpose']>([
    'relay',
    'relay_reply',
    'missing_fact',
    'clarification',
    'blocker',
]);

export function createHarnessDispatcher(options: HarnessDispatcherOptions): Dispatcher {
    const clock = options.clock ?? (() => new Date());

    return {
        async send(intent: OutboundIntent, attemptToken?: string): Promise<SendResult> {
            const runSend = async (): Promise<SendResult> => {
            const adapter = options.adapters[intent.channel];
            if (!adapter) {
                return { status: 'rejected', retryable: false };
            }

            const recipient = await options.resolveParticipant(intent, intent.recipientId);
            if (!recipient || !recipient.phone?.trim()) {
                return { status: 'rejected', retryable: false };
            }

            let sourceLang = options.defaultSourceLanguage ?? 'en';
            if (intent.coordinatorId !== undefined && intent.coordinatorId !== intent.recipientId) {
                const coordinator = await options.resolveParticipant(intent, intent.coordinatorId);
                if (coordinator?.language) {
                    sourceLang = coordinator.language;
                }
            }

            const recipientLang = normalizeLanguage(recipient.language);
            let outboundBody = intent.body;
            if (options.translator && TRANSLATABLE_PURPOSES.has(intent.purpose)) {
                const translated = await options.translator.translateOutbound(intent.body, sourceLang, recipientLang);
                outboundBody = translated.text;
            }

            const now = clock();
            const verdict = adapter.evaluateTransportPolicy(recipient, now, {
                purpose: intent.purpose,
                body: outboundBody,
                scopeRef: intent.scopeRef,
            });

            if (verdict.decision === 'ALLOW_FREEFORM') {
                let result: SendResult;
                try {
                    result = await adapter.sendFreeform(recipient.phone, outboundBody, attemptToken);
                } catch {
                    result = { status: 'unknown' };
                }
                await options.onDispatched?.({
                    intent,
                    recipient,
                    mode: 'freeform',
                    outboundBody,
                    outboundLang: recipientLang,
                    result,
                });
                return result;
            }

            if (verdict.decision === 'USE_TEMPLATE') {
                if (!adapter.sendTemplate) {
                    return { status: 'rejected', retryable: false };
                }
                let result: SendResult;
                try {
                    result = await adapter.sendTemplate(recipient.phone, verdict.templateKey, verdict.variables, attemptToken);
                } catch {
                    result = { status: 'unknown' };
                }
                await options.onDispatched?.({
                    intent,
                    recipient,
                    mode: 'template',
                    templateKey: verdict.templateKey,
                    variables: verdict.variables,
                    outboundBody,
                    outboundLang: recipientLang,
                    result,
                });
                return result;
            }

            if (verdict.decision === 'DEFER') {
                return { status: 'rejected', retryable: true };
            }

            return { status: 'rejected', retryable: false };
            };

            if (!getCostContext() && options.costSql) {
                const nowIso = clock().toISOString();
                const day = nowIso.slice(0, 10);
                const jobMatch = intent.effectKey.match(/^job:(\d+):/);
                const conversationId = jobMatch
                    ? `job:${intent.nodeId}:${jobMatch[1]}`
                    : buildSessionConversationId(intent.nodeId, intent.recipientId, day);
                return runWithCostContext({
                    sql: options.costSql,
                    nodeId: intent.nodeId,
                    memberId: intent.recipientId,
                    conversationId,
                    interactionId: intent.source.eventId || `tick:${nowIso}`,
                    surface: 'cron',
                }, runSend);
            }
            return runSend();
        },
    };
}
