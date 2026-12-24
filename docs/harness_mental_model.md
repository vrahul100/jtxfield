# Coordination Harness — Mental Model

> **One-sentence model:** The harness is a durable **Inbound → Evidence → Reconcile → Policy-Gated Outbox** loop built for Construction (`construction`) and adjacent field-crew verticals (`restoration`, `property_maintenance`), driven by inbound turns (from Twilio `/twhook` or the in-app **AI Dispatcher** at `POST /api/dispatcher/chat`) and a 5-minute heartbeat (`/api/internal/harness/tick`).

> **Inbound routing:** **Terms Gate → Chat Tools Tier 1 (fast deterministic) → System 0 rules → System 1 (Jev) → Crew / Foreman handler → Chat Tools Tier 2 Smart Router (context dial `0–30` turns) if still conversational.**

---

## 1. The 5 Primitives

Everything in the harness—whether a Boss/Office Manager tracking site asks or a Field Lead managing multi-site crews—reduces to **five durable concepts** scoped by `(node_id, pack_id, scope_kind, scope_ref)` plus the **Site-Scoped Goal Ledger**:

| Primitive | Question it answers | Canonical table(s) |
| :--- | :--- | :--- |
| **1. Receipt** | *"Have we already processed this exact inbound event?"* | `inbound_receipts` |
| **2. Evidence** | *"What observable fact just happened on this project/site?"* (stated hours, blocker quote, readiness confirmation, retraction) | `evidence_events` |
| **3. Goal** | *"What outcome is the Boss/Office tracking on this site, and which crew tickets moved it forward?"* | `site_goals`, `site_goal_events`, `site_goal_revisions`, `site_followups` (fluid Living Plan) · `coordination_goals`, `coordination_goal_revisions` (harness engine) |
| **4. Session** | *"What is this person in the middle of today?"* (pending question, undo receipt, nudge count, 8h snooze, conversation turns, cross-day `operationalMemory`) | `actor_sessions`, `chat_conversation_turns` |
| **5. Outbox** | *"What outbound message should be sent, when, and did Twilio actually accept it?"* | `outbound_intents`, `coordination_jobs`, `coordination_deliveries`, `outbound_acceptance_receipts` |

Plus one flight recorder: **`turn_commitments`** (records why every inbound turn decided what it did; mirrored to stdout when `HARNESS_TURN_LOG=true`).

### Flat SMB Role Model
Jentyx uses a flat company model with zero per-site crew assignment walls:
- **Office (`OM` user):** Boss / Owner and any delegated Office Managers scoped to one `node_id`. Can use the Web **AI Dispatcher** on Day 1 even before any Field Lead is promoted.
- **Field Lead (`member_kind = 'foreman'`):** Optional WhatsApp-enabled lead (and optional `projects.foreman_id` Site Digest Lead) who can view all company sites/crew, set Site Asks, and manage roster/sites via chat.
- **Crew (`member_kind = 'worker'`):** Logs hours, photos, and voice notes to any active company site via WhatsApp/SMS with zero app login.

---

## 2. The Two Loops

The two main loops share durable state through Postgres. Inbound handlers return conversational replies. The tick handles queued delivery and maintenance.

```mermaid
flowchart TD
    subgraph A["Loop A: Inbound Turn (POST /twhook or web_chat)"]
        TW["Twilio WhatsApp / SMS or Web Chat Bar (no Twilio)"] --> GATE["Rollout Gate & Legal Terms Gate<br/>(ACCEPT / ACEPTAR before first work log)"]
        GATE --> REC["1. Record inbound receipt<br/>(duplicate provider event reuses saved reply)"]
        REC --> VOICE["Twilio voice note? Transcribe audio<br/>(MIME-accurate ext + active-site Whisper prompt)"]
        VOICE --> TOOLS1["Tier 1 Chat Tools (chatTools/registry.ts)<br/>Pending YES/NO, Location consent, Translate, Legal, Site/Crew Ops"]
        TOOLS1 -->|"Handled"| ACK["Log turn_commitment + Record conversation turn + Complete receipt"]
        TOOLS1 -->|"Pass"| SYS0["2. System 0 Gate (system0.ts)<br/>Hydrates openTickets + ActorSession<br/>Refuses foreign payroll edits"]
        SYS0 -->|"Terminal reply"| ACK
        SYS0 -->|"Unresolved and eligible"| JEV["System 1 (Jev)"]
        JEV -->|"Terminal reply"| ACK
        SYS0 -->|"Continue without Jev"| EXEC["3. Crew or Foreman handler"]
        JEV -->|"Continue"| EXEC
        EXEC -->|"Foreman Thought / Pivot / Scope / TZ Pref"| OM["Operational Memory Correlator (correlator.ts)<br/>Living Plan graph + confirm-before-send + revisions"]
        OM --> ACK
        EXEC -->|"Foreman Q&A or Ambiguous Chat"| LLM["Foreman Q&A / Tier 2 Smart Router<br/>(chat_context_messages dial 0–30)"]
        LLM --> ACK
        EXEC --> COMMIT["Persist turn changes:<br/>buckets/txns + evidence_events + actor_sessions<br/>+ enqueue media_jobs (if photo/audio)"]
        COMMIT --> RECON1["4. Fluid Goal Linker (goalLinker.ts)<br/>& GPS Prompt + Reconcile affected goals"]
        RECON1 --> ENQ["Enqueue outbound_intents<br/>(unique effect_key)"]
    end

    subgraph B["Loop B: Heartbeat (GET/POST /api/internal/harness/tick, every 5m)"]
        CRON["Vercel Cron (5m) or In-Process Scheduler"] --> MEDIA["0. Drain media_jobs (media.ts)<br/>Copy Twilio media -> Supabase Storage<br/>+ Vision summary/mismatch + re-run Goal Linker"]
        MEDIA --> RECON2["1. Reconcile due goals, run concierge scrub<br/>and settle uncertain sends"]
        RECON2 --> CLAIM["2. Claim due intents<br/>(FOR UPDATE SKIP LOCKED + lease)"]
        CLAIM --> POL["3. Pre-Send Policy Check (pack.createDispatchPolicy)<br/>Stale revision? Evidence already in? Quiet hours?<br/>Snoozed? Daily cap? 24h WhatsApp window?"]
        POL -->|"Skip / Defer"| DONE["Mark skipped or re-queue at releaseAt"]
        POL -->|"Send"| SEND["4. Twilio Adapter + Signed Status Callback"]
        SEND -->|"Accepted"| SENT["Mark accepted + provider_message_id"]
        SEND -->|"Uncertain acceptance"| RECQ["State = reconcile<br/>Check signed callback receipts before retrying"]
        DONE --> SWEEPS["5. SLA notices, Job/Delivery expiry, Carryover (next_carryover_at),<br/>Due site_followups & Multi-TZ EOD Recaps (next_recap_at)"]
        SENT --> SWEEPS
        RECQ --> SWEEPS
    end

    ENQ -.->|"Postgres outbox"| CLAIM
```

### How to picture it
- **Loop A (Inbound)** writes *facts* (`buckets`, `txns`, `evidence_events`, `site_goals`, `site_goal_events`) and *intentions to talk* (`outbound_intents`). Ordinary plan edits produce no crew message.
- **Loop B (Tick)** rechecks queued messages at dispatch: *"Is this still true, still authorized, and still allowed right now?"*

---

## 3. Predictable 4-Lane Conversation Model & Invariants

Every inbound message enters **one** deterministic lane in strict priority order so interleaved chats never loop or drop data:

1. **Lane 1 — Explicit Commands & `#ticket` Edits (Always Win):** `UNDO`, `0 / Cancel / Do nothing`, `My hours / Mis horas`, `My tickets`, `Help`, `Terms`, `Translate`, `Location ON/OFF`, and explicit `#<id>` edits. Always execute immediately and clear any stale disambiguation menu.
2. **Lane 2 — Direct Reply to a Live Prompt:** Short answers (`"1"`, `"2"`, `"4"`, `"yes"`, `"create a new ticket"`, `"0"`) to an active prompt. Sending an unrelated new work message or command supersedes any abandoned prompt cleanly.
3. **Lane 3 — Work Log Intake (Bias to New Ticket + `UNDO`):** Any message with hours, a photo, or a work description without `#id` creates a **new ticket** (or attaches to a 90s photo burst) instead of interrupting with an old-ticket menu. Multi-ticket disambiguation only fires for bare numbers across 2+ `PENDING_HOURS` drafts or explicit correction phrases (`"actually make it 5h"`, `"wrong hours"`), and always includes **`Create a new ticket`** (lossless resume of saved text/hours) + **`0. Do nothing / Cancel`**. Garbled standalone voice notes with no hours, site, or work keywords echo the transcript instead of creating junk drafts.
4. **Lane 4 — Conversational Q&A & Boss Ops:** Read-only Q&A, fluid Boss Asks, crew relays, and `YES/NO`-confirmed destructive site/roster operations.

### The 4 Invariants

1. **Worker-stated hours only; zero foreign payroll edits.**
   - Hours stay empty (`PENDING_HOURS`) until the worker states a number—never defaulted to 8h. Progress-only updates (`"Frame checked at noon"`) emit `EvidenceEvent` with `hours: null` and `0` timesheet hours.
   - `System 0` + crew ownership checks immediately refuse any foreman attempt to edit another worker's hours (`FORBIDDEN_PAYROLL_WRITE`).
2. **Fluid Boss Asks never block crew hours.**
   - Boss/Office directives (*"At Westside, dig north trench and fix back gate"*) split into site-scoped `site_goals` with zero crew prompts or Jira task codes.
   - Crew logs always save payroll hours first; `goalLinker.ts` ties tickets to active site asks behind the scenes (`progress`, `completed`, `blocked`, or `null` for general/unplanned work) and decorates the existing 1-line receipt (`🎯` / `✅` / `⚠️`) at `$0` extra WhatsApp cost.
   - `UNDO` losslessly reverts both the ticket and any `site_goals` status flip via `site_goal_events`.
3. **Recheck reality at send time.**
   - If a reminder for Ana is queued for 4:30 PM, and Ana independently logs her hours at 4:15 PM, Loop B's pre-send check sees the authoritative `EvidenceEvent` and suppresses the nudge (`evidence_satisfied`).
4. **Never blindly resend an uncertain provider call.**
   - If Twilio times out or the worker crashes mid-send, the outbox row moves to `state = 'reconcile'` (excluded from `claimDueIntents`).
   - Twilio's signed status callback (`POST /api/webhooks/twilio/status`) records proof of creation in `outbound_acceptance_receipts`, letting the next tick settle the intent cleanly instead of double-texting.

---

## 4. How Multi-Vertical Packs & Extensible Concierge Processes Fit In

The core engine knows **nothing** about drywall or water mitigation. Vertical behavior lives behind `DomainPack` ([pack.ts](../src/harness/pack.ts)) + pluggable `ConciergeProcess` modules ([concierge.ts](../src/harness/concierge.ts)):

| Concern | Construction (`pack_id = 'construction'`) | Adjacent Packs (`restoration`, `property_maintenance`) |
| :--- | :--- | :--- |
| **Dispatch policy** | `createConstructionDispatchPolicy`: `18:00–06:29` node-local quiet hours, 8h job TTL, 1 nudge/shift cap, 8h snooze. | Shares the same field-crew dispatch policy, quiet hours, and bilingual WhatsApp transport rules. |
| **Concierge processes** | `daily_goals` (crew hours & inspection readiness), `timesheet_hygiene` (4:30 PM worker receipt), `blocker_mediation` (2-way foreman ↔ crew relay), registered by default. | Start with an empty process list. Additional processes can be registered through the same pack interface. |

### Where AI sits (by design, minimal & gated)
- **Tier 1 Chat Tools (`src/services/chatTools/`)** — Modular tool registry (`registry.ts`) shared by WhatsApp/SMS and the Web AI Dispatcher: `pendingConfirmation` (YES/NO for destructive site/roster actions), `locationConsent`, `legal` (`TERMS`/`PRIVACY`/`LICENSE`), `translate`, `languagePreference`, `workerSelfService`, `siteDirectory`, `crewOnboarding`, `crewRoster`, `siteManagement`, and `help`.
- **System 0 (`system0.ts`)** — Deterministic rules first. Handles dedupe, refusals, explicit `#ticket` edits, `UNDO`, `resubmit`, quoted replies, snooze, and roster disambiguation with **0 LLM calls**.
- **System 1 / Jev** ([routing.ts](../src/harness/routing.ts), [jevOpenRouter.ts](../src/harness/jevOpenRouter.ts)) — Uses `OPENROUTER_API_KEY` when `ENABLE_JEV_ROUTING !== 'false'`. Classifies unresolved turns and performs bounded-choice fuzzy project matching (`matchProjectWithJev`) against the company's active sites.
- **Fluid Goal Linker** ([goalLinker.ts](../src/services/goalLinker.ts)) — Runs on committed/updated tickets when the target site has active goals (`0` LLM calls when no goals exist). Uses `GENERAL_MODEL` JSON matching + deterministic EN/ES heuristic fallback, refusing to match context-free logs (`"4 hours"`) or mark `"almost done"` as complete.
- **Operational Memory & Living Site Plan** ([correlator.ts](../src/services/operationalMemory/correlator.ts), [workers.ts](../src/services/operationalMemory/workers.ts), [recap.ts](../src/services/operationalMemory/recap.ts), [timezones.ts](../src/services/operationalMemory/timezones.ts)) — Lets foremen speak freely across days without goal IDs or timeframe prefixes. Auto-links parent/child milestones, records revisions (`site_goal_revisions`), tags extra CO scope, propagates child blocker risk (`propagateMilestoneRisk`), holds ambient assignments behind confirm-before-send (*"Want me to tell Carlos?"*), resolves effective IANA timezones via `COALESCE(member, project, node, 'UTC')`, and dispatches follow-ups, morning carryover, and idempotent EOD recaps in `O(due recipients)` via partial-index cron queries (`FOR UPDATE SKIP LOCKED LIMIT 50`).
- **Foreman Q&A & Tier 2 Smart Router** ([qa.ts](../src/services/foremanAgent/qa.ts), [llmRouter.ts](../src/services/chatTools/llmRouter.ts), [memory.ts](../src/services/chatTools/memory.ts)) — Hydrates a Working-Memory Packet with the company's configurable `chat_context_messages` dial (`0–30` recent turns) to resolve follow-ups, run read-only Q&A, create/close site asks, or execute role-filtered chat tools.
- **Media, Vision & Cost Metering** ([media.ts](../src/harness/media.ts), [transcribe.ts](../src/services/transcribe.ts), [costTracker.ts](../src/services/costTracker.ts)) — Voice notes transcribe via `WHISPER_MODEL` with MIME-accurate extensions and active-site prompts; photos extract work summaries & mismatch flags via `VISION_MODEL`; all Twilio/Groq/OpenRouter spend is metered per conversation in `usage_cost_events`.

---

## 5. Crew Tickets, Project Selection, Relays & GPS Site Check

- **Project resolution.** Explicit/fuzzy/Jev project mention wins (`"westside"`, `"RV"`). Next comes the worker’s 3-hour MRU confirmed project (`last_confirmed_project_id`), then single-project fallback. If multiple projects remain possible, a `PENDING_PROJECT` draft is saved and the worker gets a numbered WhatsApp picker + optional GPS picker link.
- **Drafts, photobursts & `UNDO`.** Photos within the 90s burst window attach to the same ticket. Explicit `#ticket` references move media/details or change projects cleanly (`"change project on ticket #41 to RV"`). `UNDO` restores previous hours, media, text, and any `site_goals` transitions.
- **GPS Site Check (`0010`–`0011`).** Opt-in per company (`nodes.gps_site_check_enabled`). Mints a single-use opaque `/loc/:token` link on first daily log, job switch, or `PENDING_PROJECT` picker (with anti-nag deduplication and same-site carry-forward). Worker-facing `/loc/:token` page captures browser location; Office can manually override or revert location status in Work Logs.
- **Legal & Terms Compliance (`0015`).** Both Web users (`TermsAcceptanceModal.tsx`) and WhatsApp/SMS workers (first-message bilingual Terms gate before logging work) record versioned acceptance in `legal_acceptances`.

---

## 6. Code & Ops Map

### Where things live
- **Entry points:** [webhook.ts](../src/controllers/webhook.ts) (`/twhook`), [twilioStatus.ts](../src/controllers/twilioStatus.ts), [app.ts](../src/app.ts) (`/api/internal/harness/tick`, `/api/site-goals`, `/api/site-goals/:id/revisions`, `/api/projects/:id/coordination`), [dispatcherChat.ts](../src/controllers/dispatcherChat.ts) (Web AI Dispatcher), [locationCheck.ts](../src/controllers/locationCheck.ts) (`/api/loc/:token`), [vercel.json](../vercel.json) (5-min cron).
- **Core engine:** [types.ts](../src/harness/types.ts), [storage.ts](../src/harness/storage.ts), [postgres.ts](../src/harness/postgres.ts), [system0.ts](../src/harness/system0.ts), [media.ts](../src/harness/media.ts), [reconcile.ts](../src/harness/reconcile.ts), [pack.ts](../src/harness/pack.ts), [policy.ts](../src/harness/policy.ts), [delivery.ts](../src/harness/delivery.ts), [channels.ts](../src/harness/channels.ts), [translate.ts](../src/harness/translate.ts), [tick.ts](../src/harness/tick.ts), [runtime.ts](../src/harness/runtime.ts), [turnLog.ts](../src/harness/turnLog.ts).
- **Fluid Goals, Operational Memory & Chat Tools:** [siteGoals.ts](../src/services/siteGoals.ts), [goalLinker.ts](../src/services/goalLinker.ts), [operationalMemory/](../src/services/operationalMemory/), [chatTools/](../src/services/chatTools/), [foremanAgent/](../src/services/foremanAgent/), [crew.ts](../src/harness/crew.ts), [concierge.ts](../src/harness/concierge.ts), [processes/construction.ts](../src/harness/processes/construction.ts), [routing.ts](../src/harness/routing.ts).
- **Database:** [db/migrations/](../db/migrations/) (`0001`–`0004` baseline, `0005`–`0009` crew/CRUD/costs/timestamptz, `0010`–`0011` GPS site check, `0012`–`0013` chat/site leads, `0014` chat context dial, `0015` legal terms, `0016` site goals & ticket linking, `0017` Office Manager invites, `0018` Operational Memory, revisions, follow-ups & multi-TZ schedules). Apply with `npm run db:harness:migrate`.

### Operational switches
| Env var | Effect |
| :--- | :--- |
| `HARNESS_NODE_IDS` | Comma-separated pilot node IDs; unset or `*` = all nodes; empty string = pause all nodes. |
| `CRON_SECRET` | Bearer token protecting `GET/POST /api/internal/harness/tick`. |
| `HARNESS_SCHEDULER_ENABLED` | Set `true` only outside Vercel to start one in-process tick interval (`HARNESS_TICK_INTERVAL_MS`, default `60000`). |
| `OPENROUTER_API_KEY`, `ENABLE_JEV_ROUTING` | Configure live Jev routing (`typesafe/jev-latest`). Set `ENABLE_JEV_ROUTING=false` to disable. |
| `GENERAL_MODEL`, `VISION_MODEL`, `WHISPER_MODEL`, `TTS_MODEL` | Active Groq/OpenRouter models metered in `usage_cost_events`. |
| `PUBLIC_URL` | Base URL for `/loc/:token`, `/legal/*`, and signed Twilio status callbacks. |
| `HARNESS_TURN_LOG` | Set `true` to emit one JSON line per committed turn alongside `turn_commitments`. |
