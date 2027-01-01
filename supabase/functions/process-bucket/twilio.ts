/**
 * Minimal Twilio REST helpers for Deno Edge Functions (no Node SDK required).
 */

export function getTwilioAuthHeader(url: string): string | undefined {
    if (!url.includes('twilio.com')) return undefined;
    const sid = (Deno.env.get('TWILIO_ACCOUNT_SID') ?? '').trim();
    const token = (Deno.env.get('TWILIO_AUTH_TOKEN') ?? '').trim();
    if (!sid || !token) return undefined;
    return `Basic ${btoa(`${sid}:${token}`)}`;
}

export async function downloadMedia(url: string): Promise<{ bytes: Uint8Array; contentType: string }> {
    const auth = getTwilioAuthHeader(url);
    const res = await fetch(url, {
        headers: auth ? { Authorization: auth } : undefined,
    });
    if (!res.ok) {
        throw new Error(`Media download failed (${res.status}) for ${url}`);
    }
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, contentType };
}

export async function sendWhatsAppMessage(toPhone: string, body: string): Promise<string | null> {
    const sid = (Deno.env.get('TWILIO_ACCOUNT_SID') ?? '').trim();
    const token = (Deno.env.get('TWILIO_AUTH_TOKEN') ?? '').trim();
    const fromRaw = (Deno.env.get('TWILIO_FROM_WHATSAPP') ?? 'whatsapp:+14155238886').trim();
    if (!sid || !token || !toPhone || !body.trim()) return null;

    const to = toPhone.startsWith('whatsapp:') ? toPhone : `whatsapp:${toPhone}`;
    const from = fromRaw.startsWith('whatsapp:') ? fromRaw : `whatsapp:${fromRaw}`;

    const form = new URLSearchParams({ From: from, To: to, Body: body });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: {
            Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        console.error('[process-bucket] Twilio send failed:', res.status, text);
        return null;
    }
    const data = await res.json().catch(() => null) as { sid?: string } | null;
    return data?.sid ?? null;
}
