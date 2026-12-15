# Jentyx Work — Supabase Setup Guide

Step-by-step guide to provisioning a fresh Supabase project for Jentyx Work
(canonical `db/migrations/` schema — no Edge Functions or legacy `drizzle/`
scripts required).

---

## Prerequisites

- A [Supabase](https://supabase.com) project (empty/fresh Postgres 14+ database)
- Node.js 20+
- A [Groq](https://console.groq.com) API key
- Optional for Mode B / production: Twilio WhatsApp/SMS credentials and a Vercel
  project

---

## 1. Create Supabase Project & Gather Connection Strings

1. In the [Supabase Dashboard](https://supabase.com/dashboard), click **New
   project** and choose your region.
2. From **Connect / Settings → Database**, copy two Postgres URLs:
   - **Session pooler or Direct connection (port `5432`)** → used for
     `HARNESS_DATABASE_URL` (schema migrations).
   - **Transaction pooler (port `6543`)** or session pooler (`5432`) → used for
     `DATABASE_URL` (runtime app; `src/index.ts` sets `prepare: false` so
     transaction pooling works out of the box).
   > **Important:** If your database password contains `#` or other reserved URL
   > characters, percent-encode it (e.g., `#` → `%23`) so `dotenv` does not
   > truncate it as a comment and `new URL()` parses it cleanly.
3. From **Settings → API**, copy:
   - **Project URL** → `SUPABASE_URL`
   - **Service Role / Secret key** → `SUPABASE_SERVICE_KEY`

---

## 2. Create the Media Storage Bucket

Async media jobs (`src/harness/media.ts`) copy incoming Twilio photos and audio
into Supabase Storage:

1. Open **Storage** in the Supabase Dashboard.
2. Click **New bucket**.
3. Name it `media` (matches `SUPABASE_STORAGE_BUCKET=media`).
4. Enable **Public bucket** (or configure signed URL access if restricting
   public reads).

---

## 3. Configure Environment (`.env`)

Copy `.env.dev` (for local/dev) or `.env.prod` (for prod) to `.env`, or create
`.env`:

```dotenv
# Database (Supabase Postgres)
# Transaction pooler (:6543) or Session pooler (:5432) for runtime:
DATABASE_URL=postgresql://postgres.<PROJECT_REF>:<URL_ENCODED_PASSWORD>@aws-0-<REGION>.pooler.supabase.com:6543/postgres
# Session pooler / Direct (:5432) for migrations:
HARNESS_DATABASE_URL=postgresql://postgres.<PROJECT_REF>:<URL_ENCODED_PASSWORD>@aws-0-<REGION>.pooler.supabase.com:5432/postgres

# App
PORT=3000
NODE_ENV=development
DEPLOY_MODE=remote

# Supabase Storage
SUPABASE_URL=https://<PROJECT_REF>.supabase.co
SUPABASE_SERVICE_KEY=<your-service-role-key>
SUPABASE_STORAGE_BUCKET=media

# AI (Groq: Whisper voice transcription, Vision, EN<->ES translation)
GROQ_API_KEY=gsk_...
GENERAL_MODEL=openai/gpt-oss-20b
VISION_MODEL=qwen/qwen3.6-27b
WHISPER_MODEL=whisper-large-v3

# Coordination Harness
HARNESS_NODE_IDS=*
HARNESS_SCHEDULER_ENABLED=false
HARNESS_TICK_INTERVAL_MS=60000
HARNESS_TURN_LOG=true
CRON_SECRET=replace-with-strong-secret

# Twilio (leave TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN unset for offline Mode A testing)
DISABLE_TWILIO_VALIDATION=false
PUBLIC_URL=https://<your-vercel-or-ngrok-host>
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_FROM_WHATSAPP=whatsapp:+14155238886
TWILIO_FROM_NUMBER=+14155238886
```

---

## 4. Run Canonical Migrations & Seed

All schema changes live in `db/migrations/` and are applied transactionally
(with an advisory lock) by `scripts/migrate-harness.ts`:

| Migration                                           | Purpose                                                                                                                                                                                                     |
| :-------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db/migrations/0001_domain.sql`                     | Core domain tables (`nodes`, `users`, `sessions`, `members`, `projects`, `buckets`, `txns`, `holding_tank`, `co_packets`, `rate_cards`, etc.)                                                               |
| `db/migrations/0002_harness.sql`                    | Canonical harness tables (`inbound_receipts`, `evidence_events`, `coordination_goals`, `coordination_goal_revisions`, `coordination_jobs`, `coordination_deliveries`, `actor_sessions`, `outbound_intents`) |
| `db/migrations/0003_harness_delivery_and_audit.sql` | Delivery acceptance receipts (`outbound_acceptance_receipts`) and `turn_commitments` audit ledger                                                                                                           |
| `db/migrations/0004_harness_media_jobs.sql`         | Async `media_jobs` queue for Twilio → Supabase Storage copy and vision enrichment                                                                                                                           |

Run:

```bash
npm install

# Apply migrations only (production):
npm run db:harness:migrate

# Or apply migrations + idempotent test seed (dev/staging):
npm run db:harness:setup
```

Re-running `npm run db:harness:migrate` or `npm run db:seed:test` is safe and
idempotent.

---

## 5. Verify Locally

```bash
# Start backend API on http://localhost:3000
npm run dev

# Verify tick endpoint
curl -s -H "Authorization: Bearer ${CRON_SECRET}" http://localhost:3000/api/internal/harness/tick | jq

# Optional: start Manager Web UI on http://localhost:5173
npm install --prefix frontend && npm run dev --prefix frontend
```

For full Mode A (no Twilio) and Mode B (live WhatsApp) walkthroughs, see
[docs/coordinator_harness_manual_test.md](docs/coordinator_harness_manual_test.md)
and
[docs/concierge_harness_test_cases.md](docs/concierge_harness_test_cases.md).

---

## 6. Configure Twilio & Vercel (Production)

1. Set all runtime environment variables (`DATABASE_URL`, `SUPABASE_URL`,
   `SUPABASE_SERVICE_KEY`, `SUPABASE_STORAGE_BUCKET`, `GROQ_API_KEY`,
   `CRON_SECRET`, `HARNESS_NODE_IDS`, `PUBLIC_URL`, `TWILIO_*`) in your Vercel
   project settings.
   - Keep `HARNESS_SCHEDULER_ENABLED=false` on Vercel — `vercel.json` already
     schedules `GET /api/internal/harness/tick` every 5 minutes using
     `CRON_SECRET`.
   - Keep `DISABLE_TWILIO_VALIDATION=false` in production.
2. Deploy with `npm run deploy:prod` (or `vercel --prod`).
3. In Twilio Console, set your WhatsApp/SMS inbound webhook to:
   ```text
   https://<your-vercel-host>/twhook
   ```
   Outbound status callbacks are automatically attached to
   `https://<PUBLIC_URL>/api/webhooks/twilio/status`.

---

## Seeded Test Credentials (`npm run db:seed:test`)

| Role                        | Email                   | Password      |
| :-------------------------- | :---------------------- | :------------ |
| Super User                  | `admin@jtxfield.com`    | `buBitsu12#`  |
| Office Manager #1 (Node #1) | `manager1@downtown.com` | `jujItsu123$` |
| Office Manager #2 (Node #2) | `manager2@westside.com` | `rurItsu123$` |

Seeded Node #1 phones: `+16504186696` (Sam Foreman), `+15550000120` (Ana Worker,
`en`), `+15102198037` (Carlos Rodriguez, `es`), `+15550000122` (Mike Lead).
