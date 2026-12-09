import { handleCrewWebhookTurn, isSilentFillerMessage } from '../harness/crew.js'
import { getOpenRouterJevClientFromEnv } from '../harness/jevOpenRouter.js'
import { PostgresHarnessStorage } from '../harness/postgres.js'
import { isHarnessNodeEnabled } from '../harness/rollout.js'
import { routeWithJev } from '../harness/routing.js'
import { gateSystem0, type OpenTicket, type RosterMember } from '../harness/system0.js'
import { recordTurnCommitment } from '../harness/turnLog.js'
import type { InboundReceipt } from '../harness/types.js'
import { lifecycleFromStatus } from '../services/ticketLifecycle.js'
import { zonedDayBounds } from '../services/foremanAgent/time.js'
import { Context } from 'hono'
import { Sql } from 'postgres'
import twilio from 'twilio';
import { getMediaValidator } from '../validators/MediaValidator.js'
import { transcribeAudio } from '../services/transcribe.js'
import { normalizeTwilioPayload } from '../utils/normalize.js'
import { getRequestBody } from '../utils/request.js';
import { t, getLang } from '../services/i18n.js'
interface Member {
  id: number;
  company_id: number;
  phone_number: string;
  full_name: string | null;
  domain: string | null;
  language_preference: string | null;
  last_confirmed_project_id: number | null;
  project_confirmed_at: Date | null;
  member_kind?: string | null;
}
import { handleJoinRequest } from './joinHandler.js'
import { confirmMemberByPhone } from './members.js'
import {
  handleForemanTurn,
  maybeForwardWorkerRelay,
  escapeXml,
  isForemanMember,
} from '../services/foremanAgent/index.js'

const validator = getMediaValidator();

function rosterRole(kind: string | null | undefined): RosterMember['role'] {
  return kind === 'foreman' || kind === 'lead' || kind === 'supervisor' ? kind : 'crew';
}

interface TwilioMedia {
  url: string;
  contentType: string;
}

function isValidTwilioSignature(c: Context, body: any): boolean {
  if (process.env.DISABLE_TWILIO_VALIDATION === 'true' || process.env.SKIP_TWILIO_VALIDATION === 'true') {
    console.warn('⚠️ Twilio signature validation explicitly disabled via env variable');
    return true;
  }

  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const signature = c.req.header('X-Twilio-Signature');

  if (!authToken) {
    console.warn('⚠️ Skipping Twilio validation: TWILIO_AUTH_TOKEN is missing in env');
    return true;
  }

  if (!signature) {
    console.warn('⚠️ Skipping Twilio validation: X-Twilio-Signature header is missing');
    return true;
  }

  const candidateUrls: string[] = [];

  // 1. PUBLIC_URL if configured
  if (process.env.PUBLIC_URL) {
    let pUrl = process.env.PUBLIC_URL.trim();
    if (!pUrl.startsWith('http://') && !pUrl.startsWith('https://')) {
      pUrl = `https://${pUrl}`;
    }
    pUrl = pUrl.replace(/\/+$/, '');
    candidateUrls.push(`${pUrl}/twhook`);
    candidateUrls.push(`${pUrl}${c.req.path}`);
  }

  // 2. x-forwarded-host (Vercel reverse proxy header)
  const xForwardedHost = c.req.header('x-forwarded-host');
  if (xForwardedHost) {
    const cleanHost = xForwardedHost.split(',')[0].trim();
    candidateUrls.push(`https://${cleanHost}/twhook`);
    candidateUrls.push(`https://${cleanHost}${c.req.path}`);
    candidateUrls.push(`http://${cleanHost}/twhook`);
  }

  // 3. host header
  const host = c.req.header('host');
  if (host) {
    const cleanHost = host.split(',')[0].trim();
    candidateUrls.push(`https://${cleanHost}/twhook`);
    candidateUrls.push(`https://${cleanHost}${c.req.path}`);
    candidateUrls.push(`http://${cleanHost}/twhook`);
  }

  // 4. Raw request URL
  if (c.req.url) {
    candidateUrls.push(c.req.url);
    if (c.req.url.startsWith('http:')) {
      candidateUrls.push(c.req.url.replace('http:', 'https:'));
    }
  }

  const uniqueUrls = Array.from(new Set(candidateUrls));

  for (const testUrl of uniqueUrls) {
    try {
      const isValid = twilio.validateRequest(authToken, signature, testUrl, body);
      if (isValid) {
        return true;
      }
    } catch (err) {
      // Ignore individual validation attempt error
    }
  }

  console.error(`❌ Invalid Twilio Signature. Tried ${uniqueUrls.length} candidate URLs:`, uniqueUrls);
  console.error(`Headers received: host="${host}", x-forwarded-host="${xForwardedHost}", x-forwarded-proto="${c.req.header('x-forwarded-proto')}"`);
  return false;
}

export const handleTwilioWebhook = async (c: Context, sql: Sql) => {
  const body = await getRequestBody(c);

  // SECURITY: Validate Twilio Signature in production
  if (process.env.NODE_ENV === 'production') {
    const isValid = isValidTwilioSignature(c, body);
    if (!isValid) {
      return c.text('Forbidden', 403);
    }
  }

  // 1. NORMALIZE THE MESSAGE (works for SMS and WhatsApp)
  const normalized = normalizeTwilioPayload(body);
  console.log(`[WEBHOOK] ${normalized.source.toUpperCase()} from ${normalized.sender}`);

  // 2. CHECK FOR MEMBER CONFIRMATION (before authentication)
  const messageText = normalized.text.trim().toUpperCase();
  if (['YES', 'SI', 'SÍ', 'ACCEPT', 'ACEPTAR'].includes(messageText)) {
    const confirmResult = await confirmMemberByPhone(sql, normalized.sender);
    if (confirmResult.success) {
      const lang = getLang(confirmResult.member);
      const name = confirmResult.member?.full_name ? `, ${confirmResult.member.full_name}` : '';
      const team = confirmResult.nodeName ? ` (${confirmResult.nodeName})` : '';
      const welcomeMsg = t(lang, 'welcome', { name, team });
      const logoUrl = process.env.JENTYX_LOGO_URL;
      const mediaXml = logoUrl ? `<Media>${logoUrl}</Media>` : '';

      return c.text(`<Response><Message><Body>${welcomeMsg}</Body>${mediaXml}</Message></Response>`, 200, { 'Content-Type': 'text/xml' });
    }
    // If not a pending member, continue with normal flow
  }

  // 3. CHECK FOR JOIN REQUEST (before authentication)
  if (messageText.toUpperCase() === 'JOIN JTX' || messageText.toUpperCase() === 'JOIN') {
    return await handleJoinRequest(c, sql, normalized, body);
  }

  // 4. QUICK VALIDATION (fast response to Twilio)
  const quickCheck = validator.quickValidate(body);
  if (!quickCheck.valid) {
    console.log(`❌ Quick validation failed: ${quickCheck.error}`)
    return c.text('<Response></Response>', 200, { 'Content-Type': 'text/xml' });
  }

  // 5. AUTHENTICATE MEMBER
  const members = await sql`SELECT * FROM members WHERE phone_number = ${normalized.sender}`

  if (members.length === 0) {
    console.log("❌ Unknown user → holding tank");
    await handleUnknownUser(sql, normalized, body);
    return c.text('<Response><Message>👋 Hi! You\'re not registered. Please contact your admin.</Message></Response>', 200, { 'Content-Type': 'text/xml' });
  }

  const member = members[0] as Member;
  console.log(`[MEMBER] ${member.full_name} (ID: ${member.id}, Co: ${member.company_id})`);

  // 5b. CHECK IF MEMBER IS ASSIGNED TO A COMPANY
  if (!member.company_id) {
    console.log(`[MEMBER] Pending assignment (no company_id) -> holding tank`);
    await handleUnknownUser(sql, normalized, body);
    const pendingMsg = `⏳ You are registered but waiting for team assignment.
    
Your message has been saved. An admin will add you to your project soon!`;
    return c.text(`<Response><Message>${pendingMsg}</Message></Response>`, 200, { 'Content-Type': 'text/xml' });
  }

  // 5c. CHECK FOR TOTAL KEYWORDS
  if (messageText === 'TOTAL' || messageText === 'TOTAL HOY') {
    const lang = getLang(member);
    const isToday = messageText === 'TOTAL HOY';
    const timeFilter = isToday
      ? sql`created_at >= CURRENT_DATE`
      : sql`created_at >= date_trunc('week', CURRENT_DATE)`;

    const rows = await sql`SELECT SUM(time) as total FROM txns WHERE user_id = ${member.id} AND ${timeFilter}`;
    const hours = parseFloat(rows[0]?.total || '0').toFixed(1).replace(/\.0$/, '');

    const tWeek = isToday ? (lang === 'es' ? 'hoy' : 'today') : (lang === 'es' ? 'esta semana' : 'this week');
    const msg = lang === 'es'
        ? `⏱️ Has registrado *${hours} horas* ${tWeek}.`
        : `⏱️ You have logged *${hours} hours* ${tWeek}.`;
    
    return c.text(`<Response><Message>${msg}</Message></Response>`, 200, { 'Content-Type': 'text/xml' });
  }

  if (!isHarnessNodeEnabled(member.company_id)) {
    const message = getLang(member) === 'es'
      ? 'La coordinación por mensajes está pausada para tu equipo.'
      : 'Coordination by message is paused for your team.';
    return c.text(`<Response><Message>${message}</Message></Response>`, 200, { 'Content-Type': 'text/xml' });
  }

  // 6. EXTRACT MEDIA URLS (worker copies to storage async)
  const { imageUrls, audioUrls, messageSid } = extractMediaUrls(normalized, body);
  const hasMedia = imageUrls.length > 0 || audioUrls.length > 0;
  const replyToProviderId: string | null = body.OriginalRepliedMessageSid || null;
  const turnAt = new Date().toISOString();
  const tenant = { nodeId: member.company_id, packId: 'construction' as const };
  const source = {
    provider: 'twilio' as const,
    accountId: body.AccountSid || `node-${member.company_id}`,
    eventId: messageSid || `ephemeral-${member.id}-${turnAt}`,
  };
  const storage = new PostgresHarnessStorage(sql);

  // Record the durable inbound receipt BEFORE running slow media transcription
  // so Twilio retries on completed messages short-circuit without re-transcribing.
  if (messageSid) {
    const preReceipt: InboundReceipt = {
      ...tenant,
      version: 1,
      source,
      actorId: member.id,
      receivedAt: turnAt,
      text: normalized.text.trim(),
      mediaRefs: [...imageUrls, ...audioUrls],
      ...(replyToProviderId ? { replyToProviderId } : {}),
    };
    const stored = await storage.recordReceipt(preReceipt);
    if (stored.state === 'processed') {
      const ack = stored.acknowledgement ?? '';
      const msg = ack ? `<Message>${escapeXml(ack)}</Message>` : '';
      return c.text(`<Response>${msg}</Response>`, 200, { 'Content-Type': 'text/xml' });
    }
  }

  // 6a. Transcribe a standalone voice note up front so its content can be interpreted
  //     as the turn's text. The audio itself is still attached to the work log.
  let voiceTranscript = '';
  if (audioUrls.length > 0 && !normalized.text.trim()) {
    voiceTranscript = await transcribeAudio(audioUrls[0], 'audio/ogg', twilioAuthHeader(audioUrls[0]));
    console.log(`[WEBHOOK] Standalone voice transcript: "${voiceTranscript}"`);
  }

  // Spoken numbers normalized to digits ("ten hours" → "10 hours").
  const intentText = wordsToDigits((normalized.text.trim() || voiceTranscript || '').trim());

  // 6b. System 0 + optional OpenRouter Jev System 1 gate — terminal refuses / clarifications before pack handlers.
  // Matched domain actions continue into foreman/crew executors below.
  let jevWorkLogVerified: boolean | undefined;
  if (intentText && !hasMedia && !replyToProviderId) {
    const [nodeRow] = await sql<{ timezone: string | null }[]>`
      SELECT timezone FROM nodes WHERE id = ${member.company_id}
    `;
    const dayBounds = zonedDayBounds(nodeRow?.timezone || 'UTC', new Date(turnAt));
    const [rosterRows, bucketRows, projectRows, session] = await Promise.all([
      sql<{
        id: number;
        full_name: string | null;
        member_kind: string | null;
        language_preference: string | null;
      }[]>`
        SELECT id, full_name, member_kind, language_preference
        FROM members
        WHERE company_id = ${member.company_id} AND status = 'active'
      `,
      sql<{
        id: number;
        member_id: number;
        project_id: number | null;
        summary: string | null;
        hours: string | number | null;
        lifecycle_state: string | null;
        status: string | null;
        updated_at: Date | string | null;
      }[]>`
        SELECT id, member_id, project_id, summary, hours, lifecycle_state, status, updated_at
        FROM buckets
        WHERE node_id = ${member.company_id}
          AND created_at >= ${dayBounds.start}
          AND created_at < ${dayBounds.end}
          AND (lifecycle_state IS NULL OR lifecycle_state <> 'SEALED')
        ORDER BY id DESC
        LIMIT 20
      `,
      sql<{ id: number; name: string }[]>`
        SELECT id, name
        FROM projects
        WHERE node_id = ${member.company_id} AND is_active = true AND NOT is_inbox
        ORDER BY id
      `,
      storage.getSession({ ...tenant, memberId: member.id, sessionDate: dayBounds.label }),
    ]);
    const roster: RosterMember[] = rosterRows.map(row => ({
      id: row.id,
      name: row.full_name || `Member #${row.id}`,
      role: rosterRole(row.member_kind),
      language: row.language_preference === 'es' ? 'es' : 'en',
      scopeRefs: [],
    }));
    const openTickets: OpenTicket[] = bucketRows.map(row => ({
      id: row.id,
      ownerId: row.member_id,
      scopeKind: 'project',
      scopeRef: row.project_id ? String(row.project_id) : '0',
      summary: row.summary || '',
      hours: row.hours !== null && row.hours !== undefined ? Number(row.hours) : null,
      lifecycleState: (row.lifecycle_state as OpenTicket['lifecycleState']) ?? lifecycleFromStatus(row.status) ?? 'ACTIVE_TODAY',
      revision: 1,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : turnAt,
    }));
    const scopes = projectRows.map(row => ({
      scopeKind: 'project' as const,
      scopeRef: String(row.id),
      name: row.name,
    }));
    const actor = roster.find(row => row.id === member.id) ?? {
      id: member.id,
      name: member.full_name || `Member #${member.id}`,
      role: rosterRole(member.member_kind),
      language: getLang(member) === 'es' ? 'es' as const : 'en' as const,
      scopeRefs: [],
    };
    const routingReceipt: InboundReceipt = {
      ...tenant,
      version: 1,
      source,
      actorId: member.id,
      receivedAt: turnAt,
      text: intentText,
      mediaRefs: [],
    };
    const routingContext = { actor, language: actor.language, roster, openTickets, scopes, session };
    const system0 = gateSystem0(routingReceipt, routingContext);
    if (system0.kind === 'terminal') {
      await recordTurnCommitment(storage, {
        ...tenant,
        version: 1,
        source,
        actorId: member.id,
        decidedBy: 'system_0',
        command: system0.outcome.command ?? null,
        status: system0.outcome.status,
        reply: system0.reply,
        effectKeys: [],
        createdAt: turnAt,
      });
      if (messageSid) {
        await storage.completeReceipt(tenant, source, system0.reply);
      }
      await sql`UPDATE members SET last_inbound_at = NOW() WHERE id = ${member.id}`;
      return c.text(
        `<Response><Message>${escapeXml(system0.reply)}</Message></Response>`,
        200,
        { 'Content-Type': 'text/xml' },
      );
    }

    // System 1 (Jev via OpenRouter): runs only on unresolved turns when OPENROUTER_API_KEY is configured.
    if (!system0.outcome.handled) {
      const jevClient = getOpenRouterJevClientFromEnv();
      if (jevClient) {
        const jevOutcome = await routeWithJev(routingReceipt, routingContext, jevClient);
        if (jevOutcome.decidedBy === 'jev_system_1') {
          console.log(
            `[JEV] status=${jevOutcome.status} selected=${jevOutcome.jevScores?.selected ?? 'none'} conf=${jevOutcome.jevScores?.confidence ?? 0} workLogNoul=${jevOutcome.jevScores?.isWorkLogReportNoul ?? 'n/a'} model=${jevOutcome.jevScores?.modelRevision ?? ''}`,
          );
          if (typeof jevOutcome.jevScores?.isWorkLogReportNoul === 'number') {
            jevWorkLogVerified = jevOutcome.jevScores.isWorkLogReportNoul >= 0.6;
          } else if (jevOutcome.status === 'matched' && jevOutcome.matchedCandidate?.workflow.template === 'work_log') {
            jevWorkLogVerified = true;
          } else if (jevOutcome.status === 'unresolved') {
            jevWorkLogVerified = false;
          }
        }

        const terminalReply =
          jevOutcome.status === 'refused' && jevOutcome.refusal?.message
            ? jevOutcome.refusal.message
            : (jevOutcome.status === 'clarify'
                && jevOutcome.promptText
                && (!isForemanMember(member)
                  || jevOutcome.promptKey === 'clarify_recipient'
                  || jevOutcome.promptKey === 'clarify_compound_intent'))
              ? jevOutcome.promptText
              : null;

        if (terminalReply) {
          await recordTurnCommitment(storage, {
            ...tenant,
            version: 1,
            source,
            actorId: member.id,
            decidedBy: jevOutcome.decidedBy,
            command: jevOutcome.command ?? null,
            status: jevOutcome.status,
            reply: terminalReply,
            effectKeys: [],
            createdAt: turnAt,
          });
          if (messageSid) {
            await storage.completeReceipt(tenant, source, terminalReply);
          }
          await sql`UPDATE members SET last_inbound_at = NOW() WHERE id = ${member.id}`;
          return c.text(
            `<Response><Message>${escapeXml(terminalReply)}</Message></Response>`,
            200,
            { 'Content-Type': 'text/xml' },
          );
        }
      }
    }
  }

  // 7. CREW-LEAD AGENT. The foreman's own labor (a photo, "4 hours drywall", "#11 ...")
  //    falls through to the canonical crew handler below.
  if (isForemanMember(member)) {
    const foremanTurn = await handleForemanTurn({
      sql,
      foreman: member,
      messageSid,
      accountId: source.accountId,
      text: intentText,
      hasMedia,
      harnessStorage: storage,
    });
    if (foremanTurn.handled) {
      await recordTurnCommitment(storage, {
        ...tenant, version: 1, source, actorId: member.id,
        decidedBy: 'pack_handler', command: 'foreman', status: 'handled', reply: foremanTurn.reply,
        effectKeys: [], createdAt: turnAt,
      });
      if (messageSid) {
        await storage.completeReceipt(tenant, source, foremanTurn.reply);
      }
      await sql`UPDATE members SET last_inbound_at = NOW() WHERE id = ${member.id}`;
      return c.text(
        `<Response><Message>${escapeXml(foremanTurn.reply)}</Message></Response>`,
        200,
        { 'Content-Type': 'text/xml' },
      );
    }
  }

  // Quoted replies take precedence. Unquoted replies fall through from the work logger.
  const crewTurn = await handleCrewWebhookTurn({
    sql, member, text: intentText, imageUrls, audioUrls, messageSid,
    accountId: source.accountId,
    source: normalized.source,
    replyToProviderId: replyToProviderId ?? undefined,
    workLogVerified: jevWorkLogVerified,
    tryRelayReply: (tx, receipt) => maybeForwardWorkerRelay({
      sql: tx, worker: member, text: receipt.text, hasMedia, replyToProviderId: receipt.replyToProviderId,
      source: receipt.source, channel: normalized.source, now: new Date(receipt.receivedAt),
    }),
  });
  if (crewTurn.handled) {
    await sql`UPDATE members SET last_inbound_at = NOW() WHERE id = ${member.id}`;
    const message = crewTurn.reply ? `<Message>${escapeXml(crewTurn.reply)}</Message>` : '';
    return c.text(`<Response>${message}</Response>`, 200, { 'Content-Type': 'text/xml' });
  }

  // Filler ("ok", "thanks", "👍") stays silent to avoid unnecessary outbound messaging cost,
  // while still refreshing the 24h inbound window. Actual greetings get a short prompt.
  await sql`UPDATE members SET last_inbound_at = NOW() WHERE id = ${member.id}`;
  if (isSilentFillerMessage(intentText)) {
    if (messageSid) {
      await storage.completeReceipt(tenant, source, '');
    }
    return c.text('<Response></Response>', 200, { 'Content-Type': 'text/xml' });
  }

  const greeting = greetingReply(normalized.text);
  if (messageSid) {
    await storage.completeReceipt(tenant, source, greeting);
  }
  return c.text(`<Response><Message>${escapeXml(greeting)}</Message></Response>`, 200, { 'Content-Type': 'text/xml' });
};

function greetingReply(text: string): string {
  const trimmed = text.toLowerCase().trim();
  const esPatterns = ['hola', 'buenos dias', 'buenas tardes', 'buenas noches', 'gracias', 'como estas', 'que tal', 'adios', 'nos vemos', 'prueba', 'ola'];
  const isSpanish = esPatterns.some(p => trimmed === p || trimmed.startsWith(p));
  return isSpanish
    ? '👋 ¡Hola! Envía fotos, notas de voz o texto describiendo tu trabajo para registrarlo.'
    : '👋 Hi! Send photos, voice notes, or text describing your work to log it.';
}

/**
 * Extract raw Twilio media URLs (no copy, worker handles that async)
 */
function extractMediaUrls(normalized: any, body: any): {
  imageUrls: string[];
  audioUrls: string[];
  messageSid: string | null;
} {
  const imageUrls: string[] = [];
  const audioUrls: string[] = [];

  for (const media of normalized.media) {
    if (media.contentType.startsWith('audio/')) {
      audioUrls.push(media.url);
    } else if (media.contentType.startsWith('image/')) {
      imageUrls.push(media.url);
    }
  }

  return {
    imageUrls,
    audioUrls,
    messageSid: body.MessageSid || null,
  };
}

/**
 * Handle unknown users - add to holding tank
 */
async function handleUnknownUser(sql: Sql, normalized: any, body: any): Promise<void> {
  const twilioImages: TwilioMedia[] = [];
  const twilioAudio: TwilioMedia[] = [];

  for (const media of normalized.media) {
    if (media.contentType.startsWith('audio/')) {
      twilioAudio.push(media);
    } else if (media.contentType.startsWith('image/')) {
      twilioImages.push(media);
    }
  }

  await sql`
    INSERT INTO holding_tank (from_phone, source, raw_text, image_urls, audio_urls, message_sid, status)
    VALUES (
      ${normalized.sender}, ${normalized.source}, ${normalized.text},
      ${JSON.stringify(twilioImages.map(m => m.url))}, ${JSON.stringify(twilioAudio.map(m => m.url))},
      ${body.MessageSid || null}, 'pending'
    )
  `;
}

// Basic-auth header for fetching a raw Twilio media URL (needed before the copy worker runs).
function twilioAuthHeader(url: string): Record<string, string> {
  const sid = process.env.TWILIO_ACCOUNT_SID || '';
  const token = process.env.TWILIO_AUTH_TOKEN || '';
  if (sid && token && url.includes('twilio.com')) {
    return { Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64') };
  }
  return {};
}

// Convert spoken number words (0–99) to digits so transcripts like "ticket eleven" /
// "ten hours" parse the same as "ticket 11" / "10 hours".
const NUM_ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
};
const NUM_TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
function wordsToDigits(text: string): string {
  return text
    // "twenty two" → 22 (tens optionally followed by ones)
    .replace(
      /\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\s-](one|two|three|four|five|six|seven|eight|nine))?\b/gi,
      (_m, tens: string, ones?: string) => String(NUM_TENS[tens.toLowerCase()] + (ones ? NUM_ONES[ones.toLowerCase()] : 0)),
    )
    // standalone ones / teens
    .replace(
      /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\b/gi,
      (_m, w: string) => String(NUM_ONES[w.toLowerCase()]),
    );
}
