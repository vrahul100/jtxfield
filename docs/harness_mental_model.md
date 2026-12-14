# Coordination Harness — Mental Model

> **One-sentence model:** The harness is a durable **Inbound → Evidence → Reconcile → Policy-Gated Outbox** loop built for Construction (`construction`) and adjacent field-crew verticals (`restoration`, `property_maintenance`), driven by inbound turns (from Twilio `/twhook` or the in-app **AI Dispatcher** at `POST /api/dispatcher/chat`) and a 5-minute heartbeat (`/api/internal/harness/tick`).

> **Foreman text routing:** **System 0 rules → System 1 (Jev) if unresolved and eligible → foreman LLM if still needed.**

---

## 1. The 5 Primitives

Everything in the harness—whether a construction foreman tracking crew hours or a restoration / property supervisor managing multi-site crews—reduces to **five durable concepts** scoped by `(node_id, pack_id, scope_kind, scope_ref)`:

| Primitive | Question it answers | Canonical table(s) |
| :--- | :--- | :--- |
| **1. Receipt** | *"Have we already processed this exact inbound event?"* | `inbound_receipts` |
| **2. Evidence** | *"What observable fact just happened on this project/site?"* (stated hours, blocker quote, readiness confirmation, retraction) | `evidence_events` |
| **3. Goal** | *"What outcome is the manager tracking, at what revision?"* | `coordination_goals`, `coordination_goal_revisions` |
| **4. Session** | *"What is this person in the middle of today?"* (pending question, undo receipt, nudge count, 8h snooze) | `actor_sessions` |
| **5. Outbox** | *"What outbound message should be sent, when, and did Twilio actually accept it?"* | `outbound_intents`, `coordination_jobs`, `coordination_deliveries`, `outbound_acceptance_receipts` |

Plus one flight recorder: **`turn_commitments`** (records why every inbound turn decided what it did; mirrored to stdout when `HARNESS_TURN_LOG=true`).

---

## 2. The Two Loops

The two main loops share durable state through Postgres. Inbound handlers return conversational replies. The tick handles queued delivery and maintenance.

```mermaid
flowchart TD
    subgraph A["Loop A: Inbound Turn (POST /twhook or web_chat)"]
        TW["Twilio WhatsApp / SMS or Web Chat Bar (no Twilio)"] --> GATE["Rollout Gate (HARNESS_NODE_IDS)"]
        GATE --> REC["1. Record inbound receipt<br/>(duplicate provider event can reuse saved reply)"]
        REC --> VOICE["Twilio voice note? Transcribe audio"]
        VOICE --> SYS0["2. System 0 Gate (system0.ts)<br/>Hydrates openTickets + ActorSession<br/>Refuses foreign payroll edits"]
        SYS0 -->|"Terminal reply"| ACK["Log turn_commitment + Complete receipt"]
        SYS0 -->|"Unresolved and eligible"| JEV["System 1 (Jev)"]
        JEV -->|"Terminal reply"| ACK
        SYS0 -->|"Continue without Jev"| EXEC["3. Crew or foreman handler"]
        JEV -->|"Continue"| EXEC
        EXEC -->|"Foreman question needs Q&A"| LLM["Foreman LLM (Groq)"]
        LLM --> ACK
        EXEC --> COMMIT["Persist turn changes:<br/>buckets/txns + evidence_events + actor_sessions<br/>+ enqueue media_jobs (if photo/audio)"]
        COMMIT --> RECON1["4. Reconcile affected work when evidence changes"]
        RECON1 --> ENQ["Enqueue outbound_intents<br/>(unique effect_key)"]
    end

    subgraph B["Loop B: Heartbeat (GET/POST /api/internal/harness/tick, every 5m)"]
        CRON["Vercel Cron (5m) or In-Process Scheduler"] --> MEDIA["0. Drain media_jobs (media.ts)<br/>Copy Twilio media -> Supabase Storage<br/>+ Groq Vision summary/mismatch -> enrich ticket & evidence"]
        MEDIA --> RECON2["1. Reconcile due goals, run concierge scrub<br/>and settle uncertain sends"]
        RECON2 --> CLAIM["2. Claim due intents<br/>(FOR UPDATE SKIP LOCKED + lease)"]
        CLAIM --> POL["3. Pre-Send Policy Check (pack.createDispatchPolicy)<br/>Stale revision? Evidence already in? Quiet hours / Event window?<br/>Snoozed? Daily cap? 24h WhatsApp window?"]
        POL -->|"Skip / Defer"| DONE["Mark skipped or re-queue at releaseAt"]
        POL -->|"Send"| SEND["4. Twilio Adapter + Signed Status Callback"]
        SEND -->|"Accepted"| SENT["Mark accepted + provider_message_id"]
        SEND -->|"Uncertain acceptance"| RECQ["State = reconcile<br/>Check signed callback receipts before retrying"]
        DONE --> SWEEPS["5. SLA notices, Job/Delivery expiry, Morning plan & Afternoon digest"]
        SENT --> SWEEPS
        RECQ --> SWEEPS
    end

    ENQ -.->|"Postgres outbox"| CLAIM
```

### How to picture it
- **Loop A (Inbound)** writes *facts* (`buckets`, `txns`, `evidence_events`, `coordination_goals`) and *intentions to talk* (`outbound_intents`). Ordinary plan edits produce no crew message. An explicit relay request is a separate delivery action.
- **Loop B (Tick)** rechecks queued messages at dispatch: *"Is this still true, still authorized, and still allowed right now?"*

---

## 3. The 4 Invariants

1. **Worker-stated hours only; zero foreign payroll edits.**
   - Hours stay empty (`PENDING_HOURS`) until the worker states a number—never defaulted to 8h. Progress-only updates (`"Frame checked at noon"`) emit `EvidenceEvent` with `hours: null` and `0` timesheet hours.
   - `System 0` + crew ownership checks immediately refuse any foreman attempt to edit another worker's hours (`FORBIDDEN_PAYROLL_WRITE`).
2. **Plans belong to the project and are silent to crew.**
   - Manager plan additions, amendments, conflict clarifications, and cancellations advance `coordination_goals.revision` and emit **zero** crew messages.
   - Because queued reminders are pinned to `(goal.id, goal.revision)`, advancing or cancelling a goal automatically causes Loop B to skip stale nudges (`stale_goal` / `cancelled_goal`).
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
- **System 0 (`system0.ts`)** — Deterministic rules first (standalone; does not bundle eval fixtures or Jev). Handles dedupe, refusals, explicit `#ticket` edits, `UNDO`, quoted replies, snooze, and roster disambiguation with **0 LLM calls**.
- **System 1 / Jev** ([routing.ts](../src/harness/routing.ts), [jevOpenRouter.ts](../src/harness/jevOpenRouter.ts)) — Live when an `OPENROUTER_API_KEY` is configured and `ENABLE_JEV_ROUTING` is anything other than `false`. It runs on eligible text turns left open by System 0. Active crew expectations, clean new work logs, and explicit ticket references bypass Jev. Its result can influence work-log classification or produce a gated clarification or refusal. The coordinator still owns ticket writes.
- **Foreman LLM** — When the turn reaches the foreman handler, it can answer through an existing workflow or call Groq for Q&A, such as a question about crew activity. Crew ticket and hours flows use the crew handler. [Foreman handler](../src/services/foremanAgent/handle.ts) · [Foreman Q&A](../src/services/foremanAgent/qa.ts)
- **Media and language utilities** — Standalone Twilio voice notes can be transcribed before text routing. Photos bypass text-only pre-routing. The media queue handles storage and asynchronous vision enrichment. Translation is used at language boundaries and falls back to the original text on error.

### Jev examples

Jev scores the options the server built from the current worker, tickets, and projects. It can flag a work report, help the harness ask a question, or flag an indirect payroll request for refusal. The live handler passes the work-report signal to the coordinator, which resolves the project and applies the usual ticket rules. [Live handler](../src/controllers/webhook.ts#L690) · [Routing adapter](../src/harness/routing.ts#L480)

| Message and context | What happens |
| :--- | :--- |
| **“Spent the morning fitting conduit by the loading dock.”** A worker sends this as a standalone text with no hours or active question. | If the rules leave the text unresolved and Jev classifies it as a work report, that signal can let it enter the crew workflow. The coordinator still asks for hours when needed. |
| **“3.5 on the trench.”** The worker has two plausible open tickets and no active question. | A low-confidence match can produce a choice between the tickets. The routing test shows a clarification carrying forward the stated 3.5 hours when the worker replies “the second one.” |
| **“Adjust the drywall crew sheet for her.”** A foreman sends an indirect request to change someone else’s hours. | If the request reaches Jev and it flags the payroll write, the handler can refuse it. The routing test covers this outcome with a simulated Jev response. |
| **“4 hours #14”** or **“2”** in response to the project picker. | The explicit ticket number and the active project question already give the harness enough context. These turns bypass Jev. |

The conduit example illustrates work-report classification. The trench and payroll examples come from routing tests with simulated Jev responses. If Jev abstains, times out, or is unavailable, the router falls back to the existing rules and clarification logic. [Routing tests](../tests/harness/routing.test.ts#L410) · [Crew work-log intake](../src/harness/crew.ts#L2873)

---

## 5. Crew Tickets, Project Selection, and Relays

- **Project resolution.** An explicit project mention wins. Next comes the worker’s most recently confirmed project if it is still available and was confirmed within three hours. Then the coordinator considers assigned projects and the single-project fallback. If multiple projects remain possible, it saves a `PENDING_PROJECT` draft and asks the worker to choose. [Crew coordinator](../src/harness/crew.ts)
- **Drafts and evidence.** Project selection can activate a complete ticket, move it to `PENDING_HOURS`, or arm a media expectation if a required photo is missing. Photo messages within the 90-second burst window can attach to the same ticket, including when a bare photo arrives before its captioned companion. An explicit ticket reference can move media and details from a duplicate draft onto the worker’s ticket. [Crew coordinator](../src/harness/crew.ts) · [Ticket lifecycle](../src/services/ticketLifecycle.ts)
- **Foreman relays.** General requests and requests about a specific ticket have separate blocking rules. An unanswered request about one ticket can coexist with a request about a different ticket. A substantive worker reply with no hours can use an active ticket relay as context when there is no live crew expectation. Ownership and hours-edit rules still apply. [Foreman handler](../src/services/foremanAgent/handle.ts) · [Crew coordinator](../src/harness/crew.ts)

## 6. GPS Site Check in the Current Working Tree

The GPS backend is in progress. [Migration 0010](../db/migrations/0010_gps_site_check.sql) adds the opt-in settings, project geofences, consent state, tokens, and ticket location fields. The token endpoints at `GET/POST /api/loc/:token` support checking an assigned site and choosing a project. The POST locks the token and ticket, checks company enablement, membership, consent, and ticket ownership, and consumes the token on completion. The work-log API exposes location fields, and the report and CO packet code distinguish direct checks from carried-forward records. [Location controller](../src/controllers/locationCheck.ts) · [Work logs](../src/controllers/worklog.ts) · [Reports](../src/controllers/reports.ts) · [CO packets](../src/controllers/copackets.ts)

WhatsApp replies and GPS picker submissions call `CrewCoordinator.resolvePendingProjectSelection`. A single matching geofence can supply the project. Reported accuracy worse than 150 m, overlapping matches, and off-site results return options for manual selection. The matching radius uses a buffer capped at 50 m. The shared transition still decides whether the ticket can become active or needs hours or media. The current working tree has service helpers for token issuance and coordinate cleanup. WhatsApp link issuance and consent commands, the worker-facing `/loc/:token` page, carry-forward on later tickets, and scheduled coordinate cleanup are still pending. [Crew coordinator](../src/harness/crew.ts) · [Geofence and token service](../src/services/locationCheck.ts) · [GPS proposal](gps_site_check_design.md)

---

## 7. Code & Ops Map

### Where things live
- **Entry points:** [webhook.ts](../src/controllers/webhook.ts) (`/twhook`), [twilioStatus.ts](../src/controllers/twilioStatus.ts) (signed delivery receipts), [app.ts](../src/app.ts) (`/api/internal/harness/tick`, `/api/projects/:id/coordination`), [dispatcherChat.ts](../src/controllers/dispatcherChat.ts) (office-manager AI Dispatcher chat), [vercel.json](../vercel.json) (sole 5-min cron).
- **Core engine:** [types.ts](../src/harness/types.ts), [storage.ts](../src/harness/storage.ts), [postgres.ts](../src/harness/postgres.ts), [system0.ts](../src/harness/system0.ts), [media.ts](../src/harness/media.ts), [reconcile.ts](../src/harness/reconcile.ts), [pack.ts](../src/harness/pack.ts), [policy.ts](../src/harness/policy.ts), [delivery.ts](../src/harness/delivery.ts), [channels.ts](../src/harness/channels.ts), [translate.ts](../src/harness/translate.ts), [tick.ts](../src/harness/tick.ts), [runtime.ts](../src/harness/runtime.ts), [turnLog.ts](../src/harness/turnLog.ts).
- **Verticals & Processes:** Construction crew ([crew.ts](../src/harness/crew.ts)), foreman ([foremanAgent/](../src/services/foremanAgent/)), Ambient Concierge ([concierge.ts](../src/harness/concierge.ts), [processes/construction.ts](../src/harness/processes/construction.ts)); Optional Jev routing ([routing.ts](../src/harness/routing.ts)).
- **Database:** [db/migrations/](../db/migrations/) contains the domain, harness, delivery, and media baseline (0001–0004), later assignment and cost changes (0005–0007), timestamp conversions (0008–0009), and the in-progress GPS migration (0010). Apply migrations with `HARNESS_DATABASE_URL=... npm run db:harness:migrate`.

### Operational switches
| Env var | Effect |
| :--- | :--- |
| `HARNESS_NODE_IDS` | Comma-separated pilot node IDs; unset or `*` = all nodes; empty string = pause all nodes. |
| `CRON_SECRET` | Bearer token protecting `GET/POST /api/internal/harness/tick`. |
| `HARNESS_SCHEDULER_ENABLED` | Set `true` only outside Vercel to start one in-process tick interval (`HARNESS_TICK_INTERVAL_MS`, default `60000`). |
| `OPENROUTER_API_KEY`, `ENABLE_JEV_ROUTING` | Configure live Jev routing. Set `ENABLE_JEV_ROUTING=false` to disable it. |
| `PUBLIC_URL` | Enables signed Twilio status callbacks for crash/timeout reconciliation. |
| `HARNESS_TURN_LOG` | Set `true` to emit one JSON line per committed turn alongside `turn_commitments`. |
