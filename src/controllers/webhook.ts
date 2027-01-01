import { planInstructions } from '../services/foremanAgent/tellPlan.js';
import { executePlan } from '../services/foremanAgent/tellExecutor.js';
import { handleCrewWebhookTurn, isSilentFillerMessage } from '../harness/crew.js'
import { getOpenRouterJevClientFromEnv } from '../harness/jevOpenRouter.js'
import { PostgresHarnessStorage } from '../harness/postgres.js'
import { isHarnessNodeEnabled } from '../harness/rollout.js'
import { routeWithJev } from '../harness/routing.js'
import { extractHoursFromText, gateSystem0, type OpenTicket, type RosterMember } from '../harness/system0.js'
import { recordTurnCommitment } from '../harness/turnLog.js'
import type { InboundReceipt, SourceRef, Tenant } from '../harness/types.js'
import { lifecycleFromStatus, ticketIdFromText } from '../services/ticketLifecycle.js'
import { zonedDayBounds } from '../services/foremanAgent/time.js'
import { Context } from 'hono'
import { Sql } from 'postgres'
import twilio from 'twilio';
import { getMediaValidator } from '../validators/MediaValidator.js'
import { transcribeAudio } from '../services/transcribe.js'
import {
  buildSessionConversationId,
  estimateSmsSegments,
  linkInteractionToTicket,
  recordUsageEvent,
  runWithCostContext,
} from '../services/costTracker.js';
import { normalizeTwilioPayload } from '../utils/normalize.js'
import { rememberPublicBaseUrl } from '../services/locationCheck.js';
import { getRequestBody } from '../utils/request.js';
import { t, getLang } from '../services/i18n.js';
import {
  CURRENT_TERMS_VERSION,
  buildBilingualTermsGatePrompt,
  getLegalUrls,
  isTermsAcceptanceReply,
  recordMemberTermsAcceptance,
} from '../services/legal.js';
interface Member {
  id: number;
  company_id: number;
  status: string;
  phone_number: string;
  full_name: string | null;
  domain: string | null;
  language_preference: string | null;
  last_confirmed_project_id: number | null;
  project_confirmed_at: Date | null;
  member_kind?: string | null;
  terms_accepted_at?: Date | string | null;
  terms_version?: string | null;
  terms_accepted_channel?: string | null;
}
import { handleJoinRequest } from './joinHandler.js'
import { confirmMemberByPhone } from './members.js'
import { applyCrewOnboarding, parseCrewOnboarding } from '../services/foremanAgent/crewOnboarding.js';
import {
  helpTool,
  legalInfoTool,
  locationConsentTool,
  recordConversationTurn,
  recordOutboundMessage,
  runChatTools,
  runSmartChatRouter,
  type ChatTool,
  type ChatToolContext,
} from '../services/chatTools/index.js';
import { readTwilioContactCard } from '../services/vcard.js';
import {
  findActiveTicketRelay,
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
    console.warn('[Webhook] Cannot validate Twilio request without an auth token');
    return false;
  }

  if (!signature) {
    return false;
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
  const tStart = Date.now();
  const timings: Record<string, number> = {};
  const mark = (name: string, t0: number) => { timings[name] = Date.now() - t0; };
  const logTimings = (tag: string) => {
    const parts = Object.entries(timings).map(([k, v]) => `${k}=${v}ms`).join(' ');
    console.log(`[WEBHOOK TIMING] (${tag}) ${parts} total=${Date.now() - tStart}ms`);
  };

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

  // Derive public base URL from the incoming webhook's forwarded host (e.g., ngrok)
  // when FRONTEND_URL / PUBLIC_URL / APP_URL are not explicitly configured.
  const rawFwdHost = c.req.header('x-forwarded-host') || c.req.header('host') || '';
  const cleanFwdHost = rawFwdHost.split(',')[0].trim();
  const validFwdHost = cleanFwdHost && !cleanFwdHost.includes('/') && !cleanFwdHost.includes(' ') ? cleanFwdHost : '';
  const rawFwdProto = c.req.header('x-forwarded-proto') || (validFwdHost.includes('localhost') ? 'http' : 'https');
  const fwdProto = rawFwdProto === 'http' || rawFwdProto === 'https' ? rawFwdProto : 'https';
  const webhookBaseUrl = validFwdHost ? `${fwdProto}://${validFwdHost}` : undefined;
  rememberPublicBaseUrl(webhookBaseUrl);

  // 2. CHECK FOR MEMBER CONFIRMATION (before authentication)
  const messageText = normalized.text.trim().toUpperCase();
  if (['YES', 'SI', 'SÍ', 'ACCEPT', 'ACEPTAR'].includes(messageText)) {
    const confirmResult = await confirmMemberByPhone(sql, normalized.sender, {
      channel: normalized.source === 'sms' ? 'sms' : 'whatsapp',
      providerMessageId: normalized.messageId || null,
    });
    if (confirmResult.success) {
      const lang = getLang(confirmResult.member);
      const name = confirmResult.member?.full_name ? `, ${confirmResult.member.full_name}` : '';
      const team = confirmResult.nodeName ? ` (${confirmResult.nodeName})` : '';
      let welcomeMsg = t(lang, 'welcome', { name, team });
      if (confirmResult.member?.company_id) {
        const [nodeCfg] = await sql<{ gps_site_check_enabled: boolean | null }[]>`
          SELECT gps_site_check_enabled FROM nodes WHERE id = ${confirmResult.member.company_id} LIMIT 1
        `.catch(() => []);
        if (nodeCfg?.gps_site_check_enabled) {
          welcomeMsg += lang === 'es'
            ? '\n\n📍 Verificación opcional de obra: Jentyx registra la ubicación de tu dispositivo solo cuando inicias el día o cambias de obra—nunca en segundo plano. Responde UBICACION ON para activar (o UBICACION OFF cuando quieras).'
            : '\n\n📍 Optional site check: Jentyx records your device location only when you start the day or switch jobs—never in the background. Reply LOCATION ON to enable (or LOCATION OFF anytime).';
        }
      }
      const logoUrl = process.env.JENTYX_LOGO_URL;
      const mediaXml = logoUrl ? `<Media>${escapeXml(logoUrl)}</Media>` : '';

      return c.text(`<Response><Message><Body>${escapeXml(welcomeMsg)}</Body>${mediaXml}</Message></Response>`, 200, { 'Content-Type': 'text/xml' });
    }
    // If not a pending member, continue with normal flow
  }

  const joinRequest = messageText === 'JOIN JTX' || messageText === 'JOIN';

  // 4. QUICK VALIDATION (fast response to Twilio)
  const quickCheck = validator.quickValidate(body);
  if (!quickCheck.valid) {
    console.log(`❌ Quick validation failed: ${quickCheck.error}`)
    return c.text('<Response></Response>', 200, { 'Content-Type': 'text/xml' });
  }

  // 5. AUTHENTICATE MEMBER
  const tMember = Date.now();
  const members = await sql`SELECT * FROM members WHERE phone_number = ${normalized.sender}`
  mark('member', tMember);

  if (members.length === 0) {
    if (joinRequest) return handleJoinRequest(c, sql, normalized, body);
    console.log("❌ Unknown user → holding tank");
    await handleUnknownUser(sql, normalized, body);
    return c.text('<Response><Message>👋 Hi! You\'re not registered. Please contact your admin.</Message></Response>', 200, { 'Content-Type': 'text/xml' });
  }

  const member = members[0] as Member;
  console.log(`[MEMBER] ${member.full_name} (ID: ${member.id}, Co: ${member.company_id})`);

  // 5b. CHECK IF MEMBER IS ASSIGNED TO A COMPANY
  if (!member.company_id || member.status !== 'active') {
    if (joinRequest) return handleJoinRequest(c, sql, normalized, body);
    console.log(`[MEMBER] Pending assignment (no company_id) -> holding tank`);
    await handleUnknownUser(sql, normalized, body);
    const pendingMsg = `⏳ You are registered but waiting for team assignment.
    
Your message has been saved. An admin will add you to your project soon!`;
    return c.text(`<Response><Message>${pendingMsg}</Message></Response>`, 200, { 'Content-Type': 'text/xml' });
  }

  const command = normalized.source === 'whatsapp' ? parseCrewOnboarding(normalized.text, normalized.media) : null;
  const { imageUrls, audioUrls } = extractMediaUrls(normalized);
  const messageSid = normalized.messageId || null;
  const hasMedia = imageUrls.length > 0 || audioUrls.length > 0;
  const replyToProviderId: string | null = body.OriginalRepliedMessageSid || null;
  let turnAt = new Date().toISOString();
  const tenant = { nodeId: member.company_id, packId: 'construction' as const };
  const source = {
    provider: 'twilio' as const,
    accountId: body.AccountSid || `node-${member.company_id}`,
    eventId: messageSid || `ephemeral-${member.id}-${turnAt}`,
  };
  const storage = new PostgresHarnessStorage(sql);
  const conversationId = buildSessionConversationId(member.company_id, member.id, turnAt.slice(0, 10));
  const interactionId = source.eventId;

  return runWithCostContext({
    sql,
    nodeId: member.company_id,
    memberId: member.id,
    conversationId,
    interactionId,
    surface: normalized.source,
  }, async () => {
  const reply = async (message: string) => {
    if (message) {
      // Telemetry & conversation history run non-blocking so TwiML returns immediately.
      void recordUsageEvent({
        category: 'messaging_out',
        provider: 'twilio',
        modelOrChannel: normalized.source === 'whatsapp' ? 'whatsapp_session' : 'sms_segment',
        inputUnits: normalized.source === 'sms' ? estimateSmsSegments(message) : 1,
        metadata: { channel: normalized.source, kind: 'twiml' },
      }).catch(() => {});
      void recordOutboundMessage(sql, {
        nodeId: member.company_id,
        memberId: member.id,
        channel: normalized.source,
        body: message,
      }).catch(() => {});
      void recordConversationTurn(sql, {
        nodeId: member.company_id,
        memberId: member.id,
        role: 'assistant',
        surface: normalized.source,
        text: message,
      }).catch(() => {});
    }
    return c.text(
      message ? `<Response><Message>${escapeXml(message)}</Message></Response>` : '<Response></Response>',
      200, { 'Content-Type': 'text/xml' },
    );
  };
  async function completeAndReply(message: string) {
    if (messageSid) await storage.completeReceipt(tenant, source, message);
    return reply(message);
  }

  let resumePlan = false;
  // Provider retries keep the first receipt time, so they do not reawaken a dormant worker.
  if (messageSid) {
    const tReceipt = Date.now();
    const stored = await storage.recordReceipt({
      ...tenant, version: 1, source, actorId: member.id, receivedAt: turnAt,
      text: command ? '[crew onboarding]' : normalized.text.trim(),
      mediaRefs: command ? [] : [...imageUrls, ...audioUrls],
      ...(replyToProviderId ? { replyToProviderId } : {}),
    });
    mark('receipt', tReceipt);
    if (stored.receipt.actorId !== member.id) return c.text('Receipt actor mismatch', 409);
    resumePlan = 'tellTrack' in stored.receipt;
    if (stored.state === 'processed') {
      return c.text(
        stored.acknowledgement ? `<Response><Message>${escapeXml(stored.acknowledgement)}</Message></Response>` : '<Response></Response>',
        200, { 'Content-Type': 'text/xml' },
      );
    }
    turnAt = stored.receipt.receivedAt;
  }

  // Meter inbound Twilio message & touch last_inbound_at non-blocking so routing starts immediately.
  const inboundSegments = Math.max(1, parseInt(String(body.NumSegments || '1'), 10) || 1);
  void recordUsageEvent({
    category: 'messaging_in',
    provider: 'twilio',
    modelOrChannel: normalized.source === 'whatsapp' ? 'whatsapp_inbound' : 'sms_inbound',
    providerRef: messageSid,
    inputUnits: normalized.source === 'sms' ? inboundSegments : 1,
    metadata: { channel: normalized.source, mediaCount: imageUrls.length + audioUrls.length },
  }).catch(() => {});
  void Promise.resolve(
    sql`UPDATE members SET last_inbound_at = GREATEST(last_inbound_at, ${turnAt}::timestamptz)
      WHERE id = ${member.id} AND company_id = ${member.company_id} AND status = 'active'`,
  ).catch(() => {});

  if (joinRequest) {
    if (messageSid) await storage.completeReceipt(tenant, source, '');
    return handleJoinRequest(c, sql, normalized, body);
  }

  // 5c. Privacy right: LOCATION ON / OFF always works even if harness coordination is paused.
  const preGateCtx: ChatToolContext = {
    sql,
    actor: member,
    text: normalized.text,
    hasMedia,
    surface: normalized.source,
  };
  const tryPreGateTool = async <TMatch>(tool: ChatTool<TMatch>) => {
    const matched = await tool.match(preGateCtx);
    if (matched === null || matched === undefined) return null;
    const outcome = await tool.execute(preGateCtx, matched);
    return outcome.handled ? outcome.reply : null;
  };

  const consentReply = await tryPreGateTool(locationConsentTool);
  if (consentReply !== null) {
    return completeAndReply(consentReply);
  }

  // 5d. Read-only legal links & help remain available before the Terms gate.
  const legalReply = await tryPreGateTool(legalInfoTool);
  if (legalReply !== null) {
    return completeAndReply(legalReply);
  }
  const helpReply = await tryPreGateTool(helpTool);
  if (helpReply !== null) {
    return completeAndReply(helpReply);
  }

  // 5e. First-Message Terms Gate for active unaccepted members.
  const shouldEnforceTermsGate = process.env.LEGAL_TERMS_GATE_ENABLED !== 'false' && ('terms_version' in member);
  if (shouldEnforceTermsGate && member.terms_version !== CURRENT_TERMS_VERSION) {
    const lang = getLang(member) === 'es' ? 'es' : 'en';
    if (!hasMedia && isTermsAcceptanceReply(normalized.text)) {
      await recordMemberTermsAcceptance(sql, {
        memberId: member.id,
        nodeId: member.company_id,
        channel: normalized.source === 'sms' ? 'sms' : 'whatsapp',
        providerMessageId: messageSid,
      });
      return completeAndReply(
        lang === 'es'
          ? '✅ ¡Gracias! Términos aceptados. Ya estás listo — envía fotos, notas de voz o texto para registrar tu trabajo.'
          : "✅ Thanks! Terms accepted. You're all set — send photos, voice notes, or text to log work.",
      );
    }
    return completeAndReply(buildBilingualTermsGatePrompt(lang, getLegalUrls(webhookBaseUrl)));
  }

  if (!isHarnessNodeEnabled(member.company_id)) {
    const message = getLang(member) === 'es'
      ? 'La coordinación por mensajes está pausada para tu equipo.'
      : 'Coordination by message is paused for your team.';
    return completeAndReply(message);
  }

  if (command) {
    if (!isForemanMember(member)) {
      return completeAndReply(getLang(member) === 'es'
        ? 'Solo un capataz activo puede agregar trabajadores.' : 'Only an active foreman can add workers.');
    }
    if (!messageSid) {
      return reply(getLang(member) === 'es' ? 'No pude verificar el mensaje. Inténtalo otra vez.'
        : 'I couldn’t verify this message. Please send it again.');
    }
    const card = command.kind === 'contact'
      ? await readTwilioContactCard(command.mediaUrl, source.accountId, messageSid).catch(() => null)
      : null;
    const processed = await storage.processReceipt(tenant, source, (_receipt, _storage, tx) =>
      applyCrewOnboarding(tx, member, command, card));
    if (!processed) throw new Error('Missing inbound receipt for crew onboarding');
    return reply(processed.acknowledgement ?? '');
  }

  if (resumePlan && isForemanMember(member)) {
    return reply(await executePlan({
      sql, foreman: member, text: '', hasMedia: false, messageSid, accountId: source.accountId,
      surface: normalized.source, receivedAt: new Date(turnAt), harnessStorage: storage,
    }, null));
  }

  // Pre-load node timezone & active projects in parallel once per turn and reuse across
  // Whisper prompt hints, chat tools, and System 0 / Jev routing.
  let cachedNodeTimezone: string | null | undefined;
  let cachedProjects: Array<{ id: number; name: string; foreman_id: number | null }> | undefined;
  const loadTurnContext = async () => {
    if (cachedNodeTimezone !== undefined && cachedProjects !== undefined) return;
    try {
      const [tzRows, projRows] = await Promise.all([
        sql<{ timezone: string | null }[]>`SELECT timezone FROM nodes WHERE id = ${member.company_id}`,
        sql<{ id: number; name: string; foreman_id: number | null }[]>`
          SELECT id, name, foreman_id
          FROM projects
          WHERE node_id = ${member.company_id} AND is_active = true AND NOT is_inbox
          ORDER BY id
        `,
      ]);
      cachedNodeTimezone = tzRows[0]?.timezone ?? null;
      cachedProjects = projRows;
    } catch {
      // Non-fatal in lightweight test mocks
    }
  };

  // 6a. Transcribe a standalone voice note up front so its content can be interpreted
  //     as the turn's text. Pass active project names as a Whisper prompt hint so short
  //     acronyms (e.g. "RV") and site/trade terms ("masonry", "Hillsdale") transcribe accurately.
  let voiceTranscript = '';
  if (audioUrls.length > 0 && !normalized.text.trim()) {
    const firstAudioMedia = normalized.media.find((m) => m.contentType.startsWith('audio/'));
    const audioMime = firstAudioMedia?.contentType || 'audio/ogg';
    let whisperPrompt: string | undefined;
    await loadTurnContext();
    const siteNames = (cachedProjects ?? []).slice(0, 12).map((r) => r.name).filter(Boolean).join(', ');
    whisperPrompt = siteNames
      ? `Construction field work log. Active projects: ${siteNames}. Terms: ticket, hours, masonry, drywall, rebar, electrical, plumbing, framing, concrete.`
      : 'Construction field work log. Terms: ticket, hours, masonry, drywall, rebar, electrical, plumbing, framing, concrete.';
    const tWhisper = Date.now();
    voiceTranscript = await transcribeAudio(audioUrls[0], audioMime, twilioAuthHeader(audioUrls[0]), whisperPrompt);
    mark('whisper', tWhisper);
    console.log(`[WEBHOOK] Standalone voice transcript: "${voiceTranscript}"`);
  }

  // Spoken numbers normalized to digits ("ten hours" → "10 hours").
  const intentText = wordsToDigits((normalized.text.trim() || voiceTranscript || '').trim());
  const hasVisualMedia = imageUrls.length > 0;

  // Record user turn into rolling conversation memory non-blocking (captures voice transcripts & photo tags)
  const memoryUserText = [
    voiceTranscript ? `[voice] ${voiceTranscript}` : normalized.text.trim(),
    hasVisualMedia ? `[${imageUrls.length} photo${imageUrls.length > 1 ? 's' : ''}]` : '',
    normalized.location ? `[location pin: ${normalized.location.latitude.toFixed(4)},${normalized.location.longitude.toFixed(4)}]` : '',
  ].filter(Boolean).join(' ');
  if (memoryUserText) {
    void recordConversationTurn(sql, {
      nodeId: member.company_id,
      memberId: member.id,
      role: 'user',
      surface: normalized.source,
      text: memoryUserText,
    }).catch(() => {});
  }

  // 6a-2. Registered Chat Tools (confirmations/pins, translate, language, self-service,
  //       site directory, help, crew onboarding, foreman crew roster & site management)
  const tTools = Date.now();
  const toolOutcome = await runChatTools({
    sql,
    actor: member,
    text: intentText,
    hasMedia: hasVisualMedia,
    surface: normalized.source,
    replyToProviderId,
    location: normalized.location,
    now: new Date(turnAt),
  });
  mark('tools', tTools);
  if (toolOutcome.handled) {
    // Lane 1 escape: clear any stale disambiguation prompt so an interleaved command never leaves a ghost menu.
    try {
      await loadTurnContext();
      const sessionDate = zonedDayBounds(cachedNodeTimezone || 'UTC', new Date(turnAt)).label;
      const existingSession = await storage.getSession({ ...tenant, memberId: member.id, sessionDate });
      const pt = existingSession?.pendingTurn && typeof existingSession.pendingTurn === 'object' && !Array.isArray(existingSession.pendingTurn)
        ? (existingSession.pendingTurn as Record<string, unknown>)
        : null;
      if (existingSession && pt?.kind === 'disambiguation') {
        await storage.saveSession(
          { ...existingSession, revision: existingSession.revision + 1, pendingTurn: null },
          existingSession.revision,
        );
      }
    } catch {
      // Non-fatal in lightweight test mocks
    }
    return completeAndReply(toolOutcome.reply);
  }

  // 6b. System 0 + optional OpenRouter Jev System 1 gate — terminal refuses / clarifications before pack handlers.
  // Visual media (photos) skip text-only pre-routing, while standalone transcribed voice notes
  // flow through the exact same multimodal text/command pipeline as typed messages.
  let jevWorkLogVerified: boolean | undefined;
  let effectiveCrewText = intentText;
  if (intentText && !hasVisualMedia && !replyToProviderId) {
    const tCtx = Date.now();
    await loadTurnContext();
    mark('ctx', tCtx);
    const tJev = Date.now();
    const preRoute = await evaluateSystem0AndJev({
      sql,
      storage,
      tenant,
      source,
      member,
      intentText,
      turnAt,
      completeReceipt: Boolean(messageSid),
      nodeTimezone: cachedNodeTimezone,
      projectRows: cachedProjects,
    });
    mark('jev', tJev);
    jevWorkLogVerified = preRoute.jevWorkLogVerified;
    if (preRoute.resumedCrewText) {
      effectiveCrewText = preRoute.resumedCrewText;
    }
    if (preRoute.terminalReply) {
      logTimings('jev_terminal');
      return reply(preRoute.terminalReply);
    }
  }

  // 7. CREW-LEAD AGENT. The foreman's own labor (a photo, "4 hours drywall", "#11 ...")
  //    falls through to the canonical crew handler below. Standalone voice notes are
  //    transcribed above and handled identically to typed foreman commands.
  if (isForemanMember(member) && !replyToProviderId) {
    const foremanTurn = await handleForemanTurn({
      sql,
      foreman: member,
      messageSid,
      accountId: source.accountId,
      text: intentText,
      receivedAt: new Date(turnAt),
      surface: normalized.source,
      hasMedia: hasVisualMedia,
      harnessStorage: storage,
    });
    if (foremanTurn.handled) {
      if (foremanTurn.committed) return reply(foremanTurn.reply);
      await recordTurnCommitment(storage, {
        ...tenant, version: 1, source, actorId: member.id,
        decidedBy: 'pack_handler', command: 'foreman', status: 'handled', reply: foremanTurn.reply,
        effectKeys: [], createdAt: turnAt,
      });
      if (messageSid) {
        await storage.completeReceipt(tenant, source, foremanTurn.reply);
      }
      return reply(foremanTurn.reply);
    }
  }

  // Quoted replies take precedence. Unquoted replies fall through from the work logger.
  const tCrew = Date.now();
  const crewTurn = await handleCrewWebhookTurn({
    sql, member, text: effectiveCrewText, imageUrls, audioUrls,
    transcripts: voiceTranscript ? [voiceTranscript] : undefined,
    messageSid,
    accountId: source.accountId,
    source: normalized.source,
    now: new Date(turnAt),
    publicBaseUrl: webhookBaseUrl,
    replyToProviderId: replyToProviderId ?? undefined,
    workLogVerified: jevWorkLogVerified,
    prefetchedTimeZone: cachedNodeTimezone,
    receiptAlreadyRecorded: Boolean(messageSid),
    skipMemberRefetch: true,
    resolveActiveTicketRelay: (tx) => findActiveTicketRelay(tx, member.company_id, member.id, new Date(turnAt)),
    tryRelayReply: (tx, receipt) => maybeForwardWorkerRelay({
      sql: tx, worker: member, text: receipt.text, hasMedia, mediaCount: imageUrls.length + audioUrls.length,
      replyToProviderId: receipt.replyToProviderId,
      source: receipt.source, channel: normalized.source, now: new Date(receipt.receivedAt),
    }),
    onTicketUpdated: (tx, receipt, info) => maybeForwardWorkerRelay({
      sql: tx,
      worker: member,
      text: receipt.text,
      hasMedia,
      mediaCount: info.addedMediaCount,
      allowMedia: true,
      ticketId: info.ticketId,
      summaryNote: info.foremanSummary,
      replyToProviderId: receipt.replyToProviderId,
      source: receipt.source,
      channel: normalized.source,
      now: new Date(receipt.receivedAt),
    }),
  });
  mark('crew', tCrew);
  if (crewTurn.handled && !crewTurn.nonWorkChatter) {
    if (crewTurn.ticketId) {
      void linkInteractionToTicket(sql, member.company_id, interactionId, crewTurn.ticketId).catch(() => {});
    }
    logTimings('crew');
    return reply(crewTurn.reply || '');
  }

  // Filler ("ok", "thanks", "👍") stays silent without invoking the Tier 2 LLM.
  if (isSilentFillerMessage(intentText)) {
    if (messageSid) {
      await storage.completeReceipt(tenant, source, '');
    }
    return reply('');
  }

  // Tier 2: Context-aware LLM Tool Router (uses the node's configurable `chat_context_messages`
  // dial + Working-Memory Packet + role-filtered tool schemas) before falling back to generic text.
  if (intentText && !hasVisualMedia) {
    const smartOutcome = await runSmartChatRouter({
      sql,
      actor: member,
      text: intentText,
      hasMedia: false,
      surface: normalized.source,
      replyToProviderId,
      now: new Date(turnAt),
    });
    if (smartOutcome.handled && smartOutcome.reply) {
      return completeAndReply(smartOutcome.reply);
    }
  }

  if (crewTurn.handled && crewTurn.reply) {
    return reply(crewTurn.reply);
  }

  const greeting = greetingReply(normalized.text);
  if (messageSid) {
    await storage.completeReceipt(tenant, source, greeting);
  }
  return reply(greeting);
  });
};

export function greetingReply(text: string): string {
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
function extractMediaUrls(normalized: ReturnType<typeof normalizeTwilioPayload>): {
  imageUrls: string[];
  audioUrls: string[];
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
export function wordsToDigits(text: string): string {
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

export interface System0AndJevResult {
  terminalReply: string | null;
  decidedBy?: 'system_0' | 'jev_system_1';
  jevWorkLogVerified?: boolean;
  resumedCrewText?: string;
}

/**
 * Run deterministic System 0 + optional Jev System 1 routing for a text turn.
 * Shared across Twilio `/twhook` and in-app `/api/dispatcher/chat` (`web_chat`).
 */
export async function evaluateSystem0AndJev(input: {
  sql: Sql;
  storage: PostgresHarnessStorage;
  tenant: Tenant;
  source: SourceRef;
  member: Member;
  intentText: string;
  turnAt: string;
  completeReceipt?: boolean;
  nodeTimezone?: string | null;
  projectRows?: Array<{ id: number; name: string; foreman_id: number | null }>;
}): Promise<System0AndJevResult> {
  const { sql, storage, tenant, source, member, intentText, turnAt } = input;
  const shouldComplete = input.completeReceipt !== false;

  const nodeTimezone = input.nodeTimezone !== undefined
    ? input.nodeTimezone
    : (await sql<{ timezone: string | null }[]>`
        SELECT timezone FROM nodes WHERE id = ${member.company_id}
      `)[0]?.timezone ?? null;
  const dayBounds = zonedDayBounds(nodeTimezone || 'UTC', new Date(turnAt));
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
    input.projectRows
      ? Promise.resolve(input.projectRows)
      : sql<{ id: number; name: string; foreman_id: number | null }[]>`
          SELECT id, name, foreman_id
          FROM projects
          WHERE node_id = ${member.company_id} AND is_active = true AND NOT is_inbox
          ORDER BY id
        `,
    storage.getSession({ ...tenant, memberId: member.id, sessionDate: dayBounds.label }),
  ]);

  const allActiveScopeRefs = projectRows.map(project => String(project.id));
  const roster: RosterMember[] = rosterRows.map(row => ({
    id: row.id,
    name: row.full_name || `Member #${row.id}`,
    role: rosterRole(row.member_kind),
    language: row.language_preference === 'es' ? 'es' : 'en',
    scopeRefs: allActiveScopeRefs,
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
    scopeRefs: allActiveScopeRefs,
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

  // A whole-note ticket or recipient guard can see several independent
  // targets. Only deal with those conflicts locally when each span is safe.
  const plan = isForemanMember(member) ? planInstructions(intentText) : null;
  if (plan && system0.kind === 'terminal' && (system0.outcome.command === 'multiple_tickets_clarify'
      || system0.outcome.refusal?.reasonCode === 'FORBIDDEN_PAYROLL_WRITE'
      || system0.outcome.proposal?.decision.kind === 'clarify' &&
         system0.outcome.proposal.decision.promptKey === 'clarify_recipient')) {
    const safe = plan.actions.every(action => {
      if (action.kind === 'refuse' || action.kind === 'clarify') return true;
      const check = gateSystem0({ ...routingReceipt, text: action.span }, routingContext);
      if (check.kind !== 'terminal') return true;
      const decision = check.outcome.proposal?.decision;
      // groupMessages requires exactly one recipient even when the site is clear.
      return decision?.kind === 'clarify' && decision.promptKey === 'clarify_recipient';
    });
    if (safe) return { terminalReply: null };
  }

  if (system0.kind === 'terminal') {
    if (system0.outcome.nextPendingTurn === null && session) {
      try {
        await storage.saveSession(
          { ...session, revision: session.revision + 1, pendingTurn: null },
          session.revision,
        );
      } catch (err) {
        console.warn('[System0] Could not clear pendingTurn:', err);
      }
    }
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
    if (shouldComplete) {
      await storage.completeReceipt(tenant, source, system0.reply);
    }
    return { terminalReply: system0.reply, decidedBy: 'system_0' };
  }

  if (system0.kind === 'continue' && system0.outcome.command === 'disambiguation_resolved') {
    const pendingDisambig = session?.pendingTurn && typeof session.pendingTurn === 'object' && !Array.isArray(session.pendingTurn)
      ? (session.pendingTurn as Record<string, unknown>)
      : null;
    const savedOriginalText = typeof pendingDisambig?.originalText === 'string' ? pendingDisambig.originalText.trim() : '';
    if (session) {
      try {
        await storage.saveSession(
          { ...session, revision: session.revision + 1, pendingTurn: null },
          session.revision,
        );
      } catch (err) {
        console.warn('[System0] Could not clear resolved disambiguation pendingTurn:', err);
      }
    }
    const matched = system0.outcome.matchedCandidate;
    if (matched?.candidateKey === 'work_log:create_new' && savedOriginalText) {
      return { terminalReply: null, jevWorkLogVerified: true, resumedCrewText: savedOriginalText };
    }
    if (matched?.target?.kind === 'ticket' && savedOriginalText) {
      const resumed = `#${matched.target.id} ${savedOriginalText}`.trim();
      return { terminalReply: null, jevWorkLogVerified: true, resumedCrewText: resumed };
    }
  }

  let jevWorkLogVerified: boolean | undefined;
  const pendingObj = session?.pendingTurn && typeof session.pendingTurn === 'object' && !Array.isArray(session.pendingTurn)
    ? (session.pendingTurn as Record<string, unknown>)
    : null;
  const hasActiveCrewExpectation = Boolean(
    pendingObj
    && pendingObj.kind === 'expectation'
    && (typeof pendingObj.expiresAt !== 'string' || Date.parse(pendingObj.expiresAt) > Date.parse(turnAt)),
  );
  const hasOpenDrafts = openTickets.some(
    t => t.ownerId === member.id
      && (t.lifecycleState === 'DRAFTING' || t.lifecycleState === 'PENDING_HOURS' || t.lifecycleState === 'PENDING_PROJECT'),
  );
  const openPendingHoursCount = openTickets.filter(
    t => t.ownerId === member.id && (t.lifecycleState === 'PENDING_HOURS' || t.lifecycleState === 'DRAFTING'),
  ).length;
  const hasExplicitTicketRef = ticketIdFromText(intentText) !== null;
  const looksLikeTicketEdit =
    /\b(?:change(?!\s+order)|update\s+(?:my\s+|the\s+)?(?:hours|ticket|time|log)|correct\s+(?:my\s+|the\s+)?(?:hours|ticket|time)|fix\s+(?:my\s+|the\s+)?(?:hours|ticket|time|log|typo|mistake)|edit\s+(?:my\s+|the\s+)?(?:hours|ticket|time|log)|actually\s+make\s+it|make\s+it\s+\d|bump\s+(?:it|hours|that)|instead|wrong\s+(?:hours|project|site|ticket)|cambia(?:r)?\s+(?:las\s+horas|el\s+ticket|a\s+\d)|actualiza(?:r)?\s+(?:las\s+horas|el\s+ticket)|corrige|en\s+vez)\b/i.test(intentText)
    || hasExplicitTicketRef;
  const isBareHoursReply = /^\s*\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|horas)?\s*[.!?]*$/i.test(intentText);
  // Lane 3 default-to-new-ticket rule: any substantive work message with stated hours (and no explicit
  // edit verb or bare-number ambiguity) bypasses Jev old-ticket disambiguation and creates a new ticket + UNDO.
  const isCleanNewWorkLog = extractHoursFromText(intentText) !== null && !isBareHoursReply && !looksLikeTicketEdit;

  // Never let Jev hijack an explicit #ticket reference (e.g. "change that to #4" or "4 hours #14"):
  // CrewCoordinator Step 5 loads the exact ticket from Postgres (even from prior shifts) and handles it directly.
  if (!system0.outcome.handled && !hasActiveCrewExpectation && !isCleanNewWorkLog && !hasExplicitTicketRef) {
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

      const decision = jevOutcome.proposal?.decision;
      const promptKey = decision?.kind === 'clarify' ? decision.promptKey : null;
      const isForemanOnlyClarify =
        promptKey === 'clarify_recipient' || promptKey === 'clarify_compound_intent';
      const canClarify = jevOutcome.status === 'clarify'
        && !(promptKey === 'clarify_compound_intent' && isForemanMember(member)
          && plan?.actions.some(a => a.kind === 'direct' || a.kind === 'broadcast'))
        && Boolean(jevOutcome.promptText)
        && (jevOutcome.candidates.length !== 1)
        && (isForemanOnlyClarify || (openPendingHoursCount >= 2 && isBareHoursReply) || looksLikeTicketEdit)
        && (!isForemanMember(member) || isForemanOnlyClarify);

      const terminalReply =
        jevOutcome.status === 'refused' && jevOutcome.refusal?.message
          ? jevOutcome.refusal.message
          : canClarify
            ? jevOutcome.promptText!
            : null;

      if (terminalReply) {
        // Persist Jev's pending disambiguation so the worker's numeric reply resolves instead of looping.
        if (jevOutcome.nextPendingTurn !== undefined) {
          try {
            if (session) {
              await storage.saveSession(
                { ...session, revision: session.revision + 1, pendingTurn: jevOutcome.nextPendingTurn },
                session.revision,
              );
            } else {
              await storage.saveSession(
                {
                  ...tenant,
                  memberId: member.id,
                  sessionDate: dayBounds.label,
                  revision: 1,
                  context: null,
                  pendingTurn: jevOutcome.nextPendingTurn,
                  lastUndoableAction: null,
                  recentTurns: [],
                  recentTargets: [],
                  nudgeCount: 0,
                  lastNudgeAt: null,
                  snoozeNudgesUntil: null,
                  shiftReconciled: false,
                },
                null,
              );
            }
          } catch (err) {
            console.warn('[JEV] Could not save pending clarification turn:', err);
          }
        }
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
        if (shouldComplete) {
          await storage.completeReceipt(tenant, source, terminalReply);
        }
        return { terminalReply, decidedBy: 'jev_system_1', jevWorkLogVerified };
      }
    }
  }

  // If the worker sent a brand-new interleaved message that did not select from (or refresh)
  // an older disambiguation prompt, clear the stale pendingTurn so it doesn't hijack future turns.
  if (!system0.outcome.handled && pendingObj?.kind === 'disambiguation' && session) {
    try {
      await storage.saveSession(
        { ...session, revision: session.revision + 1, pendingTurn: null },
        session.revision,
      );
    } catch (err) {
      console.warn('[System0] Could not clear interleaved stale disambiguation:', err);
    }
  }

  return { terminalReply: null, jevWorkLogVerified };
}
