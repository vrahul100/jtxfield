# Coordination Harness — Mental Model

> **One-sentence model:** The harness is a durable **Inbound → Evidence → Reconcile → Policy-Gated Outbox** loop built for Construction (`construction`) and adjacent field-crew verticals (`restoration`, `property_maintenance`), driven by inbound turns (from Twilio `/twhook` or the in-app **AI Dispatcher** `web_chat` bar, bypassing Twilio) and a 5-minute heartbeat (`/api/internal/harness/tick`).

---

## 1. The 5 Primitives (All the State You Need to Hold in Your Head)

Everything in the harness—whether a construction foreman tracking crew hours or a restoration / property supervisor managing multi-site crews—reduces to **five durable concepts** scoped by `(node_id, pack_id, scope_kind, scope_ref)`:

| Primitive | Question it answers | Canonical table(s) |
| :--- | :--- | :--- |
| **1. Receipt** | *"Have we already processed this exact Twilio webhook?"* | `inbound_receipts` |
| **2. Evidence** | *"What observable fact just happened on this project/site?"* (stated hours, blocker quote, readiness confirmation, retraction) | `evidence_events` |
| **3. Goal** | *"What outcome is the manager tracking, at what revision?"* | `coordination_goals`, `coordination_goal_revisions` |
| **4. Session** | *"What is this person in the middle of today?"* (pending question, undo receipt, nudge count, 8h snooze) | `actor_sessions` |
| **5. Outbox** | *"What outbound message should be sent, when, and did Twilio actually accept it?"* | `outbound_intents`, `coordination_jobs`, `coordination_deliveries`, `outbound_acceptance_receipts` |

Plus one flight recorder: **`turn_commitments`** (records why every inbound turn decided what it did; mirrored to stdout when `HARNESS_TURN_LOG=true`).

---

## 2. The Two Loops

The entire runtime is **two loops** communicating only through Postgres:

```mermaid
flowchart TD
    subgraph A["Loop A: Inbound Turn (POST /twhook or web_chat)"]
        TW["Twilio WhatsApp / SMS or Web Chat Bar (no Twilio)"] --> GATE["Rollout Gate (HARNESS_NODE_IDS)"]
        GATE --> REC["1. Record Receipt BEFORE Whisper<br/>(duplicate SID -> return saved ack)"]
        REC --> VOICE["Voice note? Transcribe audio"]
        VOICE --> SYS0["2. System 0 Gate (system0.ts)<br/>Hydrates openTickets + ActorSession<br/>Refuses foreign payroll edits, clarifies ambiguity"]
        SYS0 -->|"Terminal reply"| ACK["Log turn_commitment + Complete receipt"]
        SYS0 -->|"Continue"| EXEC["3. Pack Executor<br/>Foreman (goals/plans/relays) or Crew (tickets/hours)"]
        EXEC --> COMMIT["Atomic Commit:<br/>buckets/txns + evidence_events + actor_sessions<br/>+ enqueue media_jobs (if photo/audio)"]
        COMMIT --> RECON1["4. pack.onEvidence -> reconcileScopesAfterEvidence"]
        RECON1 --> ENQ["Enqueue outbound_intents<br/>(unique effect_key)"]
    end

    subgraph B["Loop B: Heartbeat (GET/POST /api/internal/harness/tick, every 5m)"]
        CRON["Vercel Cron (5m) or In-Process Scheduler"] --> MEDIA["0. Drain media_jobs (media.ts)<br/>Copy Twilio media -> Supabase Storage<br/>+ Groq Vision summary/mismatch -> enrich ticket & evidence"]
        MEDIA --> RECON2["1. pack.reconcileDue<br/>(due checkpoints & overdue deadlines)"]
        RECON2 --> CLAIM["2. Claim due intents<br/>(FOR UPDATE SKIP LOCKED + lease)"]
        CLAIM --> POL["3. Pre-Send Policy Check (pack.createDispatchPolicy)<br/>Stale revision? Evidence already in? Quiet hours / Event window?<br/>Snoozed? Daily cap? 24h WhatsApp window?"]
        POL -->|"Skip / Defer"| DONE["Mark skipped or re-queue at releaseAt"]
        POL -->|"Send"| SEND["4. Twilio Adapter + Signed Status Callback"]
        SEND -->|"Accepted"| SENT["Mark accepted + provider_message_id"]
        SEND -->|"Timeout / Crash"| RECQ["State = reconcile<br/>(never blindly retry; settle via /api/webhooks/twilio/status)"]
        DONE --> SWEEPS["5. SLA notices, Job/Delivery expiry, Morning plan & Afternoon digest"]
        SENT --> SWEEPS
        RECQ --> SWEEPS
    end

    ENQ -.->|"Postgres outbox"| CLAIM
```

### How to picture it
- **Loop A (Inbound)** writes *facts* (`buckets`, `txns`, `evidence_events`, `coordination_goals`) and *intentions to talk* (`outbound_intents`). It does **not** directly spam crew on plan edits or retries.
- **Loop B (Tick)** is the sole outbound governor. Before any queued message leaves the building, Loop B asks: *"Is this still true, still authorized, and still allowed right now?"*

---

## 3. The 4 Invariants (Why It Doesn't Break in Production)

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
| **Dispatch policy** | `createConstructionDispatchPolicy`: `18:00–06:29` node-local quiet hours, 8h job TTL, 1 nudge/shift cap, 1 open relay/day, 8h snooze. | Shares the same field-crew dispatch policy, quiet hours, and bilingual WhatsApp transport rules. |
| **Concierge processes** | `daily_goals` (crew hours & inspection readiness), `timesheet_hygiene` (4:30 PM worker receipt), `blocker_mediation` (2-way foreman ↔ crew relay), plus future `change_order_capture` & `safety_checkin`. | Plugs in vertical-specific processes (e.g. insurance photo/moisture proof, property work-order verification) on the exact same outbox & coalescer. |
| **Schema changes** | Canonical `db/migrations/0001`–`0004`. | **Zero** core schema changes. |

### Where AI sits (by design, minimal & gated)
- **System 0 (`system0.ts`)** — Deterministic rules first (standalone; does not bundle eval fixtures or Jev). Handles dedupe, refusals, explicit `#ticket` edits, `UNDO`, quoted replies, snooze, and roster disambiguation with **0 LLM calls**.
- **System 1 / Jev (`routing.ts`)** — Optional ambiguity router, currently **eval/shadow-only** (`runShadowRoute` has zero side effects). Enable per node only after live shadow metrics confirm zero wrong edits/forwards.
- **System 2 / Groq (`translate.ts`, `transcribe.ts`)** — Narrow utilities only: Whisper voice transcription and edge EN↔ES translation (skipped when `sourceLang === targetLang`, degrades gracefully to original text on error).

---

## 5. One-Screen Code & Ops Map

### Where things live
- **Entry points:** [webhook.ts](../src/controllers/webhook.ts) (`/twhook`), [twilioStatus.ts](../src/controllers/twilioStatus.ts) (signed delivery receipts), [app.ts](../src/app.ts) (`/api/internal/harness/tick`, `/api/projects/:id/coordination`), [vercel.json](../vercel.json) (sole 5-min cron).
- **Core engine:** [types.ts](../src/harness/types.ts), [storage.ts](../src/harness/storage.ts), [postgres.ts](../src/harness/postgres.ts), [system0.ts](../src/harness/system0.ts), [media.ts](../src/harness/media.ts), [reconcile.ts](../src/harness/reconcile.ts), [pack.ts](../src/harness/pack.ts), [policy.ts](../src/harness/policy.ts), [delivery.ts](../src/harness/delivery.ts), [channels.ts](../src/harness/channels.ts), [translate.ts](../src/harness/translate.ts), [tick.ts](../src/harness/tick.ts), [runtime.ts](../src/harness/runtime.ts), [turnLog.ts](../src/harness/turnLog.ts).
- **Verticals & Processes:** Construction crew ([crew.ts](../src/harness/crew.ts)), foreman ([foremanAgent/](../src/services/foremanAgent/)), Ambient Concierge ([concierge.ts](../src/harness/concierge.ts), [processes/construction.ts](../src/harness/processes/construction.ts)); Optional Jev eval ([routing.ts](../src/harness/routing.ts)).
- **Database:** [db/migrations/](../db/migrations/) (`0001_domain.sql`, `0002_harness.sql`, `0003_harness_delivery_and_audit.sql`, `0004_harness_media_jobs.sql`) run via `HARNESS_DATABASE_URL=... npm run db:harness:migrate`.

### Operational switches
| Env var | Effect |
| :--- | :--- |
| `HARNESS_NODE_IDS` | Comma-separated pilot node IDs; unset or `*` = all nodes; empty string = pause all nodes. |
| `CRON_SECRET` | Bearer token protecting `GET/POST /api/internal/harness/tick`. |
| `HARNESS_SCHEDULER_ENABLED` | Set `true` only outside Vercel to start one in-process tick interval (`HARNESS_TICK_INTERVAL_MS`, default `60000`). |
| `PUBLIC_URL` | Enables signed Twilio status callbacks for crash/timeout reconciliation. |
| `HARNESS_TURN_LOG` | Set `true` to emit one JSON line per committed turn alongside `turn_commitments`. |
