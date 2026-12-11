# Cost per Conversation & Interaction Tracking Design

> **Status:** Approved & Implemented (v1)  
> **Visibility:** Super User (`SU`) only (protects internal COGS and SaaS unit margins)

## 1. Goals

Track real-time and reconciled infrastructure spend across every field messaging and AI touchpoint so we can measure:
- **Cost per Conversation** (crew daily session, dispatcher web thread, or foreman-worker relay job)
- **Cost per Interaction** (one inbound/web turn, including any asynchronous Vision/media or queued relay work it spawns)
- **Cost per Ticket** and **Cost per Active Worker / Month** (gross margin vs. SaaS seat pricing)
- **\$0-LLM Turn Rate** (% of interactions resolved deterministically by System 0 / pack handlers without invoking an LLM)
- **Category Breakdown** (Twilio Messaging vs. Groq Vision vs. Groq Foreman Q&A vs. Whisper Transcription vs. Translation vs. OpenRouter Jev vs. Daily Rollups)

---

## 2. Three Rollup Levels from One Append-Only Ledger

| Level | Identifier | Semantics |
|---|---|---|
| **Cost Event** | `usage_events.id` | One atomic external API call (1 Twilio message, 1 Groq completion, 1 Whisper transcription, 1 OpenRouter Jev call). |
| **Interaction** | `interaction_id` | One logical turn or background trigger (`SM...` Twilio SID, `web-<uuid>` web chat turn, `tick:<iso>` cron tick, `rollup:<projectId>:<ts>`). Async `media_jobs` spawned by a turn inherit the originating `interaction_id`. |
| **Conversation** | `conversation_id` | One multi-turn thread aligned to existing Jentyx boundaries:<br>• Crew daily work-log thread: `session:<nodeId>:<memberId>:<YYYY-MM-DD>`<br>• Foreman web chat thread: `web:<nodeId>:<foremanId>:<YYYY-MM-DD>`<br>• Foreman relay / goal job: `job:<nodeId>:<jobId>`<br>• Project rollup / admin action: `project:<nodeId>:<projectId>` |

Optional foreign keys `bucket_id` and `project_id` attach spend directly to tickets and job sites.

---

## 3. Billable Touchpoint Inventory

| Category | Provider | Code Location | Metered Units | Pricing Source |
|---|---|---|---|---|
| `messaging_in` | `twilio` | `src/controllers/webhook.ts` | `1` message / `NumSegments` | Rate card (`whatsapp_inbound`, `sms_inbound`) + Twilio reconciliation |
| `messaging_out` | `twilio` | `src/controllers/webhook.ts` (TwiML), `src/harness/channels.ts`, `src/services/twilio.ts` | `1` message / segments (`session` vs `template`) | Rate card + Twilio exact `price` reconciliation |
| `llm_qa` | `groq` | `src/services/foremanAgent/qa.ts` | `prompt_tokens`, `completion_tokens` (each tool round) | Exact `completion.usage` × rate card |
| `vision` | `groq` | `src/services/fastIntakeService.ts` (via `src/harness/media.ts`) | `prompt_tokens`, `completion_tokens` | Exact `completion.usage` × rate card |
| `transcription` | `groq` | `src/services/transcribe.ts` | `duration` seconds (`verbose_json`) | Exact audio duration × hourly Whisper rate |
| `translation` | `groq` | `src/harness/translate.ts` | `prompt_tokens`, `completion_tokens` | Exact `completion.usage` × rate card |
| `rollup` | `groq` | `src/controllers/projects.ts` | `prompt_tokens`, `completion_tokens` | Exact `completion.usage` × rate card |
| `jev_routing` | `openrouter` | `src/harness/jevOpenRouter.ts` | `usage.cost` (exact USD) or token counts | OpenRouter `usage.cost` (`provider_exact`) or rate card |

---

## 4. Database Schema (`db/migrations/0007_cost_tracking.sql`)

### `provider_rate_cards`
Versioned pricing table (no hardcoded prices in business logic). Supports:
- `per_1m_tokens` (`input_rate_usd` + `output_rate_usd`)
- `per_hour` (Whisper audio seconds divided by 3600 × `input_rate_usd`)
- `per_message` / `per_segment` (`flat_rate_usd` or `input_rate_usd × segments`)

### `usage_events`
Append-only multi-tenant ledger with micro-dollar precision (`numeric(12, 6)`):
- Effective cost is always `COALESCE(actual_cost_usd, estimated_cost_usd)`.
- `UNIQUE (provider, provider_ref) WHERE provider_ref IS NOT NULL` guarantees webhook retries and cron replays never double-count spend.
- Indexes on `(node_id, created_at DESC)`, `(node_id, conversation_id, created_at)`, `(node_id, interaction_id)`, and `(bucket_id)`.

---

## 5. Context Propagation (`AsyncLocalStorage`)

`src/services/costTracker.ts` exposes `runWithCostContext(ctx, fn)` backed by Node’s `AsyncLocalStorage`:
1. Request/job entry points (`webhook.ts`, `dispatcherChat.ts`, `media.ts`, `projects.ts`, `members.ts`, `worklog.ts`, `runtime.ts`) establish `{ sql, nodeId, memberId, conversationId, interactionId, surface, bucketId, projectId }`.
2. Any nested provider wrapper (Groq, Whisper, Vision, Translate, Jev, Twilio) automatically reads the active context and emits a `usage_events` row without threading telemetry parameters through domain signatures.
3. All telemetry writes are fault-tolerant (`try/catch` logged, never thrown) so metering can never break a live field turn.
4. Async boundaries (`media_jobs`, `outbound_intents`) pass `interactionId` / `conversationId` / `bucketId` via their existing `source.eventId` and payload metadata so background extraction and queued relays roll up to the originating interaction.

---

## 6. Twilio Exact-Price Reconciliation

Because messaging is the highest cost component:
1. Every inbound/outbound Twilio call writes an immediate `estimated_cost_usd` (`cost_source = 'estimated'`).
2. `reconcileTwilioUsageCosts(sql)` runs inside `runHarnessTickFromSql` (`src/harness/runtime.ts`):
   - Queries up to 25 `usage_events` where `provider = 'twilio' AND actual_cost_usd IS NULL AND provider_ref LIKE 'SM%' OR 'MM%' AND created_at < now() - interval '10 minutes'`.
   - Fetches `GET https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages/{MessageSid}.json`.
   - When Twilio reports a numeric `price` (e.g. `"-0.00500"`), updates `actual_cost_usd = ABS(price)`, `cost_source = 'reconciled'`, and stores `price_unit` + `num_segments` in `metadata`.

---

## 7. API Endpoints (SU Only)

- `GET /api/costs/summary?nodeId=&startDate=&endDate=` — total spend, category breakdown, unit economics (cost/conversation, cost/interaction, cost/ticket, cost/active worker, \$0-LLM turn rate), daily trend, and per-company totals.
- `GET /api/costs/conversations?nodeId=&startDate=&endDate=&sort=cost|recent&limit=50` — ranked conversations with worker/foreman name, surface, turn count, message count, LLM calls, linked tickets, and total USD.
- `GET /api/costs/conversations/:conversationId` — interaction-by-interaction timeline with individual provider events, tokens/units, latency, and estimated vs. reconciled status.
- `GET /api/costs/rates` & `PUT /api/costs/rates/:id` — inspect and update `provider_rate_cards` without redeploying.
- `POST /api/costs/reconcile-twilio` — trigger on-demand Twilio price reconciliation from the SU dashboard.
- `POST /api/dispatcher/chat` — when the caller is `SU`, includes optional `interactionCostUsd` on the response so the chat drawer can show a subtle per-turn cost badge.

---

## 8. Admin UI (SU Only)

- **Usage & Costs** page (`/costs`, sidebar link visible only to `SU`):
  - Company filter + date range presets (7d / 30d / All) + "Reconcile Twilio" button.
  - KPI strip: Total Spend, Cost / Conversation, Cost / Interaction, Cost / Ticket, \$0-LLM Turn Rate.
  - Category breakdown bar/table (Messaging vs. Vision vs. Foreman QA vs. Whisper vs. Translation vs. Jev).
  - Conversations table (sortable by Highest Cost or Most Recent) with slide-over / modal **Interaction Drilldown** showing every provider event inside each turn.
- **Dispatcher Chat** drawer: displays a subtle `$0.00xx` cost pill under turns when signed in as `SU`.
