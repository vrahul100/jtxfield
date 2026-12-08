import type { Context } from 'hono';
import type { Sql } from 'postgres';
import twilio from 'twilio';
import { twilioStatusCallbackUrl } from '../harness/channels.js';
import { PostgresHarnessStorage } from '../harness/postgres.js';
import { getRequestBody } from '../utils/request.js';

export async function handleTwilioStatus(c: Context, sql: Sql): Promise<Response> {
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const signature = c.req.header('x-twilio-signature');
    if (!authToken || !accountSid || !signature) return c.text('Forbidden', 403);

    const attempt = c.req.query('attempt') ?? '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(attempt)) {
        return c.text('Invalid attempt', 400);
    }

    const params = await getRequestBody(c);
    const callbackUrl = twilioStatusCallbackUrl(attempt);
    if (!callbackUrl || params.AccountSid !== accountSid || !twilio.validateRequest(authToken, signature, callbackUrl, params)) {
        return c.text('Forbidden', 403);
    }
    const messageSid = params.MessageSid;
    if (typeof messageSid !== 'string' || !/^(?:SM|MM)[0-9a-f]{32}$/i.test(messageSid)) {
        return c.text('Invalid message SID', 400);
    }

    // A signed callback proves creation even when the carrier later rejects delivery.
    await new PostgresHarnessStorage(sql).recordProviderAcceptance(attempt, messageSid);
    return c.body(null, 204);
}
