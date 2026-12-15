# Jentyx Work — AI Dispatcher & Field Operations

Zero-app field coordination and worklog platform for construction crews,
foremen, and office managers. Crew members and foremen use whichever surface
fits best—WhatsApp/SMS in the field or the **AI Dispatcher** side chat bar in
the Jentyx Work web app (without routing web chat through Twilio). The **AI
Dispatcher** (coordination harness & ambient concierge) captures work logs,
reconciles project goals, mediates blockers, and batches receipts/digests within
quiet hours and messaging caps.

## Documentation

- [Coordination Harness Design](docs/coordinator_harness_design.md) — Canonical
  architecture, workflows, and Ambient Concierge processes
- [Mental Model](docs/harness_mental_model.md) — 5 primitives, 2 loops, and
  production invariants
- [Manual Test Plan](docs/coordinator_harness_manual_test.md) — Mode A (no
  Twilio) and Mode B (live WhatsApp) end-to-end tests
- [Concierge Mode A Test Cases](docs/concierge_harness_test_cases.md) — Focused
  Mode A test cases for Smart Replies, `daily_goals`, `timesheet_hygiene`, and
  `blocker_mediation`
- [Supabase Setup Guide](SUPABASE_SETUP.md) — Fresh Supabase Postgres, Storage,
  and Vercel deployment setup
- [WhatsApp Templates Setup](docs/whatsapp-templates-setup.md) — Meta/Twilio
  utility templates for Mode B / production

---

## Quick Start

### Prerequisites

- Node.js 20+
- PostgreSQL 14+ (local or [Supabase](SUPABASE_SETUP.md))
- Groq API key (Whisper voice transcription, vision summaries, EN↔ES
  translation)
- Optional: Twilio account for Mode B / live WhatsApp & SMS (not needed for Mode
  A local testing)

### 1. Install dependencies & select environment

```bash
npm install
npm install --prefix frontend

# Copy .env.dev -> .env (sets DISABLE_TWILIO_VALIDATION=true, CRON_SECRET=test-secret)
npm run env:dev
```

> **URL encoding note:** If your Postgres password contains `#` or other special
> URL characters, percent-encode it in `DATABASE_URL` and `HARNESS_DATABASE_URL`
> (e.g., `#` → `%23`).

### 2. Migrate & seed test data

```bash
# Applies db/migrations/ via HARNESS_DATABASE_URL, then runs idempotent scripts/seed-test-data.ts
npm run db:harness:setup
```

### 3. Start local servers

```bash
# Terminal 1 — Backend API & Twilio webhook (http://localhost:3000)
npm run dev

# Terminal 2 — Manager Web UI (http://localhost:5173)
npm run dev --prefix frontend
```

---

## Environment & Deployment Commands

| Command                                | Purpose                                                                          |
| :------------------------------------- | :------------------------------------------------------------------------------- |
| `npm run env:dev` / `npm run env:prod` | Copy `.env.dev` or `.env.prod` to `.env`                                         |
| `npm run db:harness:migrate`           | Apply canonical SQL migrations in `db/migrations/` (uses `HARNESS_DATABASE_URL`) |
| `npm run db:seed:test`                 | Idempotently seed test nodes, users, projects, and crew/foreman phones           |
| `npm run db:harness:setup`             | Run migrate + seed in one step                                                   |
| `npm run dev`                          | Start Hono API server locally (`tsx watch src/index.ts`)                         |
| `npm run dev --prefix frontend`        | Start React/Vite Manager Web UI on port `5173`                                   |
| `npm run start:dev`                    | Sync `.env.dev` → `.env` and start the local API server                          |
| `npm run build`                        | Bundle backend (`dist/index.js`) and build frontend (`frontend/dist/`)           |
| `npm run deploy:prod`                  | Sync `.env.prod` → `.env`, build API + UI, and deploy to Vercel (`--prod`)       |
| `npm test`                             | Run Vitest suite                                                                 |

---

## Seeded Test Credentials (`npm run db:seed:test`)

### Web Dashboard Logins

| Role              | Email                   | Password      | Scope                             |
| :---------------- | :---------------------- | :------------ | :-------------------------------- |
| Super User (SU)   | `admin@jtxfield.com`    | `buBitsu12#`  | All nodes                         |
| Office Manager #1 | `manager1@downtown.com` | `jujItsu123$` | Node #1 (`Downtown Construction`) |
| Office Manager #2 | `manager2@westside.com` | `rurItsu123$` | Node #2 (`Westside Builders`)     |

### Harness WhatsApp/SMS Phones (Node #1)

| Phone          | Name             | Role                      | Language |
| :------------- | :--------------- | :------------------------ | :------- |
| `+16504186696` | Sam Foreman      | `foreman`                 | `en`     |
| `+15550000120` | Ana Worker       | `worker`                  | `en`     |
| `+15102198037` | Carlos Rodriguez | `worker`                  | `es`     |
| `+15550000122` | Mike Lead        | `worker` (Lead Carpenter) | `en`     |

---

### Add a worker from WhatsApp

An active foreman can share one WhatsApp contact card or text
`Add Juan Perez +12025550123 to Westside`. In Spanish, use
`Agrega Juan Pérez +12025550123 a Westside`. When there's more than one possible
job, the AI Dispatcher asks for `Job: Westside` or `Obra: Westside`. The
follow-up expires after 30 minutes.

The worker can text the AI Dispatcher as soon as the foreman gets confirmation.
The assignment supplies a default job for their work logs. Scheduled
missing-hours reminders pause after seven days without an inbound message and
resume eligibility when the worker texts again.

## Mode A Smoke Test (No Twilio)

```bash
source scripts/concierge-mode-a.sh

# Crew labor report (returns silent <Response></Response> and writes ticket + timesheet + evidence)
hook "$ANA" "3.5 hours framing on Westside" "SM-smoke-001"

# Trigger one harness cron tick
tick
```

---

## Architecture Overview

Two loops communicating solely through PostgreSQL:

1. **Inbound Loop (`POST /twhook` or in-app `web_chat`):** Deduplicates Twilio
   `MessageSid` in `inbound_receipts` (or accepts authenticated in-app web chat
   turns directly without Twilio) → runs deterministic **System 0** guardrails
   (refuses foreign payroll edits, handles `#id` edits, `UNDO`, snooze) →
   dispatches to the Construction pack (`CrewCoordinator` or `foremanAgent` +
   `blocker_mediation`) → commits tickets/timesheets/`evidence_events`
   atomically → silently reconciles active goals (`daily_goals`) and enqueues
   `outbound_intents`.
2. **Heartbeat Loop (`GET/POST /api/internal/harness/tick`, every 5 min via
   Vercel Cron):** Drains async media/vision jobs (`media_jobs`) → runs
   `ConciergeProcess` scrubs (`daily_goals`, `timesheet_hygiene` 4:30 PM worker
   receipt) → claims due `outbound_intents` with `FOR UPDATE SKIP LOCKED` →
   rechecks policy (quiet hours `18:00–06:29`, stale revisions, satisfied
   evidence, caps, 24h window) → dispatches via Twilio with signed delivery
   status callbacks (`POST /api/webhooks/twilio/status`) → emits afternoon
   portfolio digests.

### Tech Stack

- **Backend:** Hono, TypeScript, Node.js 20+, `postgres` (`postgres.js`), Zod,
  Groq SDK (Whisper / Vision / EN↔ES translation), Twilio, PDFKit, Vercel
  Serverless + Vercel Cron
- **Frontend:** React 18, TypeScript, Vite, Tailwind CSS, React Router v6
- **Database:** PostgreSQL / Supabase (`db/migrations/0001_domain.sql` through
  `0004_harness_media_jobs.sql`)

### Project Layout

```text
api/                        # Vercel serverless entry point
db/migrations/              # Canonical fresh-install SQL migrations (0001..0004)
docs/                       # Design, mental model, manual test plans, Insomnia collections
frontend/                   # React + Vite Manager Web Dashboard
scripts/                    # migrate-harness.ts, seed-test-data.ts, concierge-mode-a.sh, deploy.ts
src/
├── app.ts                  # Hono routes & middleware
├── index.ts                # Local dev + Vercel server entry
├── controllers/            # REST APIs (worklog, projects, members, timesheets, rate cards, CO packets, webhook)
├── harness/                # Core coordination engine (crew, system0, concierge, policy, delivery, tick, postgres)
│   └── processes/          # Pluggable ConciergeProcess modules (daily_goals, timesheet_hygiene, blocker_mediation)
├── services/
│   ├── foremanAgent/       # Foreman planning, goals, Q&A, snapshot, evaluators
│   └── ...                 # auth, twilio, transcribe, mediaStorage, fastIntakeService, ticketLifecycle, i18n
└── types/                  # Shared messaging types
tests/                      # Vitest unit, harness simulation, and API test suites
```
