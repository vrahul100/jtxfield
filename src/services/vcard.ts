import { sendTwilioMessage } from './twilio.js';
import { normalizePhoneNumber } from '../utils/normalize.js';

const MAX_CONTACT_BYTES = 128 * 1024;
const CONTACT_TYPES = new Set(['text/vcard', 'text/x-vcard', 'application/vcard', 'application/x-vcard']);

export interface WorkerContact {
    name: string;
    phone: string;
}

export function isContactCardType(contentType: string): boolean {
    return CONTACT_TYPES.has(contentType.split(';', 1)[0].trim().toLowerCase());
}

export function contactPhone(value: string): string | null {
    const raw = value.trim().replace(/^tel:/i, '').split(';')[0];
    if (!/^\+?[\d ().-]+$/.test(raw)) return null;
    const phone = normalizePhoneNumber(raw);
    return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

/** Extract only the display name and a single mobile or unambiguous phone number. */
export function parseWorkerContactCard(card: string): WorkerContact | null {
    const unfolded = card.replace(/\r?\n[ \t]/g, '');
    const cards = [...unfolded.matchAll(/^BEGIN:VCARD[ \t]*\r?\n([\s\S]*?)^END:VCARD[ \t]*\r?$/gim)];
    if (cards.length !== 1) return null;

    let name = '';
    let fallbackName = '';
    const phones = new Set<string>();
    const mobiles = new Set<string>();
    for (const line of cards[0][1].split(/\r?\n/)) {
        const field = /^(?:[\w-]+\.)?([\w-]+)([^:]*):(.*)$/.exec(line);
        if (!field) continue;
        const [, key, parameters, raw] = field;
        const value = raw.replace(/\\([,;\\])/g, '$1').replace(/\\n/gi, ' ').trim();
        switch (key.toUpperCase()) {
            case 'FN':
                name = value;
                break;
            case 'N': {
                const [family, first, middle] = raw.split(';');
                fallbackName = [first, middle, family].filter(Boolean).join(' ').trim();
                break;
            }
            case 'TEL': {
                const phone = contactPhone(value);
                if (!phone) break;
                phones.add(phone);
                if (/(?:^|[;,="])(?:CELL|MOBILE)(?:$|[;,"])/i.test(parameters)) mobiles.add(phone);
                break;
            }
        }
    }
    const candidates = mobiles.size ? mobiles : phones;
    const displayName = (name || fallbackName).trim();
    if (!displayName || displayName.length > 100 || candidates.size !== 1) return null;
    return { name: displayName, phone: [...candidates][0] };
}

/** Fetch only the Twilio media resource for this inbound message. */
export async function readTwilioContactCard(
    mediaUrl: string, accountId: string, messageId: string,
): Promise<WorkerContact | null> {
    const url = new URL(mediaUrl);
    const media = /^\/2010-04-01\/Accounts\/(AC[a-f0-9]{32})\/Messages\/((?:SM|MM)[a-f0-9]{32})\/Media\/ME[a-f0-9]{32}$/i.exec(url.pathname);
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const keySid = process.env.TWILIO_API_KEY_SID;
    const keySecret = process.env.TWILIO_API_KEY_SECRET;
    const credentials = keySid && keySecret ? `${keySid}:${keySecret}` : sid && token ? `${sid}:${token}` : null;
    if (url.origin !== 'https://api.twilio.com' || url.username || url.password ||
        !media || media[1] !== accountId || media[2] !== messageId || !credentials) {
        return null;
    }

    const signal = AbortSignal.timeout(4000);
    let response = await fetch(url, {
        signal,
        redirect: 'manual',
        headers: { Authorization: `Basic ${Buffer.from(credentials).toString('base64')}` },
    });
    if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('Location');
        if (response.body) await response.body.cancel();
        if (!location) return null;
        const download = new URL(location);
        if (!['https://mms.twiliocdn.com', 'https://s3-external-1.amazonaws.com'].includes(download.origin) ||
            download.username || download.password) return null;
        response = await fetch(download, { signal, redirect: 'error' });
    }
    if (!response.ok || !response.body) return null;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let card = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return parseWorkerContactCard(card + decoder.decode());
            size += value.byteLength;
            if (size > MAX_CONTACT_BYTES) {
                await reader.cancel();
                return null;
            }
            card += decoder.decode(value, { stream: true });
        }
    } finally {
        reader.releaseLock();
    }
}

/**
 * Generate a VCard (contact card) for Jentyx
 * Note: Kept for potential future use when we can host VCard files
 */
export function generateVCard(): string {
    return `BEGIN:VCARD
VERSION:3.0
FN:Jentyx 
TEL;TYPE=CELL:+12029536899
ORG:Jentyx
TITLE:Your AI Work Assistant
EMAIL:info@jentyx.com
URL:https://jentyx.com
NOTE:Send photos and descriptions of your work. I'll track it automatically!
END:VCARD`;
}

/**
 * Send welcome message with contact info and logo
 */
export async function sendVCard(toNumber: string, message: string): Promise<void> {
    // Read env inside function to ensure dotenv has loaded
    const logoUrl = process.env.JENTYX_LOGO_URL;

    const fullMessage = `${message}

📞 Save this number: +1 (202) 953-6899
👤 Contact name: Jentyx

(Add to your contacts so you recognize future messages!)`;

    await sendTwilioMessage(toNumber, fullMessage, 'whatsapp', logoUrl);
}

