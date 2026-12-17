/**
 * [Attorney Review Recommended Before Public GA]
 *
 * Canonical legal version constants, public URL resolution, and auditable
 * Terms/Privacy acceptance helpers shared across Web App and WhatsApp/SMS.
 */
import type { Sql } from 'postgres';

export const CURRENT_TERMS_VERSION = '2026-12-v1';
export const CURRENT_PRIVACY_VERSION = '2026-12-v1';
export const CURRENT_LICENSE_VERSION = '2026-12-v1';
export const LEGAL_EFFECTIVE_DATE = '2026-12-15';

export interface LegalUrls {
    baseUrl: string;
    termsUrl: string;
    privacyUrl: string;
    licenseUrl: string;
}

const STANDALONE_ACCEPT_TOKENS = new Set([
    'accept',
    'aceptar',
    'acepto',
    'yes',
    'si',
    'sí',
    'i agree',
    'agree',
    'de acuerdo',
]);

/**
 * Resolves the canonical public base URL and returns legal document endpoints.
 */
export function getLegalUrls(fallbackBaseUrl?: string): LegalUrls {
    const baseUrl = (
        process.env.FRONTEND_URL
        || process.env.PUBLIC_URL
        || process.env.APP_URL
        || fallbackBaseUrl
        || 'http://localhost:5173'
    )
        .trim()
        .replace(/\/+$/, '');

    return {
        baseUrl,
        termsUrl: `${baseUrl}/legal/terms`,
        privacyUrl: `${baseUrl}/legal/privacy`,
        licenseUrl: `${baseUrl}/legal/license`,
    };
}

/**
 * Returns true if the stored accepted Terms version does not match the current version.
 */
export function requiresTermsAcceptance(acceptedVersion?: string | null): boolean {
    return acceptedVersion !== CURRENT_TERMS_VERSION;
}

/**
 * Matches standalone EN/ES confirmation replies (case-insensitive, punctuation-stripped).
 */
export function isTermsAcceptanceReply(text: string): boolean {
    const cleaned = text
        .trim()
        .replace(/^[\s.,!?¡¿"']+|[\s.,!?¡¿"']+$/g, '')
        .replace(/\s+/g, ' ')
        .toLowerCase();
    return STANDALONE_ACCEPT_TOKENS.has(cleaned);
}

/**
 * Records a Web App user's Terms & Privacy acceptance on `users` and appends
 * an immutable audit row to `legal_acceptances`.
 */
export async function recordUserTermsAcceptance(
    sql: Sql,
    params: {
        userId: number;
        nodeId: number | null;
        channel: 'web_login' | 'web_gate' | 'web_signup' | 'web_invite';
        ipAddress?: string | null;
        userAgent?: string | null;
        termsVersion?: string;
        privacyVersion?: string;
    },
): Promise<void> {
    const termsVersion = params.termsVersion ?? CURRENT_TERMS_VERSION;
    const privacyVersion = params.privacyVersion ?? CURRENT_PRIVACY_VERSION;
    const ipAddress = params.ipAddress ?? null;
    const userAgent = params.userAgent ?? null;

    await sql`
        UPDATE users
        SET terms_accepted_at = NOW(),
            terms_version = ${termsVersion},
            terms_accepted_ip = ${ipAddress},
            updated_at = NOW()
        WHERE id = ${params.userId}
    `;

    try {
        await sql`
            INSERT INTO legal_acceptances (
                actor_type, actor_id, node_id, terms_version, privacy_version,
                channel, ip_address, user_agent
            )
            VALUES (
                'user', ${params.userId}, ${params.nodeId}, ${termsVersion}, ${privacyVersion},
                ${params.channel}, ${ipAddress}, ${userAgent}
            )
        `;
    } catch (err: any) {
        if (err?.code === '42P01') {
            console.warn('[Legal] legal_acceptances table missing; skipping audit row');
            return;
        }
        throw err;
    }
}

/**
 * Records a WhatsApp/SMS member's Terms & Privacy acceptance on `members` and
 * appends an immutable audit row to `legal_acceptances`.
 */
export async function recordMemberTermsAcceptance(
    sql: Sql,
    params: {
        memberId: number;
        nodeId: number | null;
        channel: 'whatsapp' | 'sms';
        providerMessageId?: string | null;
        termsVersion?: string;
        privacyVersion?: string;
    },
): Promise<void> {
    const termsVersion = params.termsVersion ?? CURRENT_TERMS_VERSION;
    const privacyVersion = params.privacyVersion ?? CURRENT_PRIVACY_VERSION;
    const providerMessageId = params.providerMessageId ?? null;

    try {
        await sql`
            UPDATE members
            SET terms_accepted_at = NOW(),
                terms_version = ${termsVersion},
                terms_accepted_channel = ${params.channel}
            WHERE id = ${params.memberId}
        `;
    } catch (err: any) {
        if (err?.code === '42703') {
            console.warn('[Legal] members terms columns missing; skipping column update');
        } else {
            throw err;
        }
    }

    try {
        await sql`
            INSERT INTO legal_acceptances (
                actor_type, actor_id, node_id, terms_version, privacy_version,
                channel, provider_message_id
            )
            VALUES (
                'member', ${params.memberId}, ${params.nodeId}, ${termsVersion}, ${privacyVersion},
                ${params.channel}, ${providerMessageId}
            )
        `;
    } catch (err: any) {
        if (err?.code === '42P01') {
            console.warn('[Legal] legal_acceptances table missing; skipping audit row');
            return;
        }
        throw err;
    }
}

/**
 * Builds the concise bilingual EN/ES Terms gate prompt sent before an unaccepted
 * member logs work over WhatsApp or SMS.
 */
export function buildBilingualTermsGatePrompt(
    lang: 'en' | 'es',
    urls: { termsUrl: string; privacyUrl: string },
): string {
    if (lang === 'es') {
        return [
            '📋 Antes de registrar tu trabajo en Jentyx Field, por favor revisa y acepta nuestros Términos y Política de Privacidad:',
            `• Términos: ${urls.termsUrl}`,
            `• Privacidad: ${urls.privacyUrl}`,
            '',
            'Responde *ACEPTAR* (o *ACCEPT* in English) para continuar.',
            '(`LOCATION OFF` y `STOP` siguen disponibles en cualquier momento.)',
        ].join('\n');
    }

    return [
        '📋 Before logging work on Jentyx Field, please review and accept our Terms of Service & Privacy Policy:',
        `• Terms: ${urls.termsUrl}`,
        `• Privacy: ${urls.privacyUrl}`,
        '',
        'Reply *ACCEPT* (o *ACEPTAR* en español) to continue.',
        '(`LOCATION OFF` and `STOP` remain available anytime.)',
    ].join('\n');
}
