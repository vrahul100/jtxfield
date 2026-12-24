# Coordination Harness Manual Test Plan

Focus: Manual end-to-end verification of the Construction coordination harness —
crew webhook intake, **automatic goal reconciliation**, foreman relays on the
**unified outbox**, System 0 gate, scheduler/tick dispatch, the manager web view
and Ambient Concierge processes.

The canonical harness handles `/twhook`. Control pilot nodes with
`HARNESS_NODE_IDS` and apply schema changes through `db/migrations/`.

**Cohesion updates (M8–M12):** Evidence writes reconcile goals on the live path;
foreman ask/fan-out goes enqueue → policy → same-request drain (quiet hours Hold
& Release); thin DomainPack registry; System 0 gates `/twhook` before pack
handlers; Postgres stores turn commitments and `HARNESS_TURN_LOG` also emits
JSON logs.

Companion docs: [Design](./coordinator_harness_design.md) ·
[Mental model](./harness_mental_model.md) ·
[Concierge Mode A test cases](./concierge_harness_test_cases.md) ·
[Operational Memory design](./operational_memory_design.md)

---

## Quick Start (Env → Migrate & Seed → Servers → APIs)

`.env.dev` and `.env.prod` are already kept up to date with `DATABASE_URL`,
`HARNESS_DATABASE_URL`, `CRON_SECRET`, and the harness flags.

### 1. Select environment

```bash
# Development / local testing (sets DISABLE_TWILIO_VALIDATION=true, CRON_SECRET=test-secret)
npm run env:dev

# Or production target (remember to set a real CRON_SECRET in .env.prod & Vercel)
# npm run env:prod
```

> **Mode A vs Mode B with `.env.dev`:** `.env.dev` enables
> `DISABLE_TWILIO_VALIDATION=true` so local `curl` / Insomnia calls work
> immediately. If you want **Mode A** without touching Twilio's API on outbound
> sends, clear/comment `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` in `.env`.
> For **Mode B** (live WhatsApp via ngrok), keep Twilio creds set, set
> `DISABLE_TWILIO_VALIDATION=false`, and set
> `PUBLIC_URL=https://<your-ngrok-host>`.

### 2. Migrate & Seed test data

```bash
# One-shot: applies db/migrations/*.sql (via HARNESS_DATABASE_URL in .env) then runs scripts/seed-test-data.ts
npm run db:harness:setup

# Or run the two steps individually:
npm run db:harness:migrate
npm run db:seed:test
```

**What `npm run db:seed:test` (`scripts/seed-test-data.ts`) seeds** (idempotent
— safe to re-run without wiping existing data; unlike `npm run db:seed` /
`src/data/seed.ts` which truncates tables):

| Entity                         | Seeded values                                                                                                                                                                                                                         | Notes                                                                                                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Nodes**                      | `#1 Downtown Construction`, `#2 Westside Builders`                                                                                                                                                                                    | Both configured with `timezone = 'America/Los_Angeles'`                                                                                                                                                        |
| **Web logins**                 | `admin@jtxfield.com` (`buBitsu12#`, SU)<br>`manager1@downtown.com` (`jujItsu123$`, OM Node #1)<br>`manager2@westside.com` (`rurItsu123$`, OM Node #2)                                                                                 | Used for §8 Manager web view & tenant isolation                                                                                                                                                                |
| **Projects (Node #1)**         | `Westside`, `City Hall`, `Downtown Office Renovation`, `High-Rise Tower A`, `Inbox`                                                                                                                                                   | `Westside` and `City Hall` match §4, §6 weekly replay & Insomnia                                                                                                                                               |
| **Projects (Node #2)**         | `Westside Mall Expansion`, `Residential Complex Phase 2`, `Inbox`                                                                                                                                                                     | Used for cross-node isolation checks                                                                                                                                                                           |
| **Harness phones (Node #1)**   | `+16504186696` — **Sam Foreman** (`foreman`, `en`)<br>`+15550000120` — **Ana Worker** (`worker`, `en`)<br>`+15102198037` — **Carlos Rodriguez** (`worker`, `es`)<br>`+15550000122` — **Mike Lead** (`worker`, `Lead Carpenter`, `en`) | All `status = 'active'`, linked via `foreman_member_id`, and `last_inbound_at = NOW()` (fresh 24h window). Matches [harness-local.postman_environment.json](./insomnia/harness-local.postman_environment.json) |
| **Secondary phones (Node #2)** | `+15551234567` — **Mike Foreman** (`foreman`, `en`)<br>`+15559876543` — **David Builder** (`worker`, `en`)                                                                                                                            | Linked to Node #2                                                                                                                                                                                              |

> **Mode B (live phones):** After seeding, update the `phone_number` values for
> Sam/Ana/Carlos/Mike in `members` to real handsets joined to your Twilio
> WhatsApp sandbox.

### 3. Start servers

```bash
# Terminal 1 — API server on http://localhost:3000
npm run dev

# Terminal 2 (optional) — Manager Web UI (Vite dev server) for §8
npm run dev --prefix frontend

# Alternative (DEV + Supabase edge function deploy + API server):
# npm run start:dev
```

### 4. Run APIs

- **Insomnia / Postman:** Import [docs/insomnia/](./insomnia/README.md)
  (`harness-mode-a.postman_collection.json` +
  `harness-local.postman_environment.json` — the seeded phone numbers and
  `CRON_SECRET=test-secret` already match).
- **Or curl immediately:**
  ```bash
  # Authorized tick check
  curl -s -H "Authorization: Bearer test-secret" http://localhost:3000/api/internal/harness/tick | jq

  # Crew labor report (Ana Worker on Westside)
  curl -s -X POST http://localhost:3000/twhook \
    -d "From=whatsapp:+15550000120" \
    -d "Body=3.5 hours framing on Westside" \
    -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=SM-a-001"
  ```

### 5. Running cron ticks locally

When running locally (`VERCEL !== '1'`), you have three ways to execute scheduled ticks without Vercel:

1. **Manual trigger on demand (recommended for deterministic testing):**
   ```bash
   curl -s -X POST http://localhost:3000/api/internal/harness/tick \
     -H "Authorization: Bearer ${CRON_SECRET:-test-secret}" | jq
   ```
   *(Already wired into `scripts/concierge-mode-a.sh`.)*

2. **Automatic in-process scheduler (local dev server):**
   Set in `.env.dev` / `.env`:
   ```dotenv
   HARNESS_SCHEDULER_ENABLED=true
   HARNESS_TICK_INTERVAL_MS=60000
   ```
   When `NODE_ENV !== 'test'` and `VERCEL !== '1'`, `src/app.ts` starts `initHarnessScheduler(sql)` (`src/harness/runtime.ts`), running `runHarnessTickFromSql` on startup and every `HARNESS_TICK_INTERVAL_MS` (default `60000` ms).

3. **Time-travel in Vitest tests:**
   Call `runHarnessTickFromSql(sql, { clock: () => new Date('2026-12-24T01:00:00Z') })` directly to verify 5:00 PM local recaps, quiet-hours boundaries, and DST transitions instantaneously without waiting for real wall-clock time.

> **Tip for testing EOD recaps & follow-ups locally:** Keep `HARNESS_SCHEDULER_ENABLED=false` during manual runs, backdate a foreman's `next_recap_at` (or a `site_followups.due_at`) to `NOW() - interval '1 minute'`, and fire one `curl` tick to observe that exact execution.

---

## Prerequisites

- Node 20+, `npm install` already run
- A PostgreSQL 14+ database (local or Supabase) that is **empty/disposable** —
  the baseline migration is a fresh-install chain
- `psql` (or any SQL client) for row-level verification
- Optional: ngrok + Twilio credentials for **Mode B** (live phones)

### Two test modes (pick one)

|          | **Mode A — without Twilio**         | **Mode B — with Twilio**                  |
| -------- | ----------------------------------- | ----------------------------------------- |
| Goal     | Prove harness + DB + tick via curl  | Prove real WhatsApp delivery end-to-end   |
| Inbound  | `curl` POST to `/twhook`            | Phone → Twilio → `/twhook` (ngrok/deploy) |
| Outbound | Inspect SQL + tick JSON (no phone)  | Real SMS/WhatsApp on seeded numbers       |
| Tick     | `curl` `/api/internal/harness/tick` | Same curl, or wait for cron               |
| Verify   | TwiML reply + Postgres rows + logs  | Same **plus** messages on devices         |

**Mode A is enough** for intake, System 0, auto-reconcile, quiet-hours Hold &
Release, outbox enqueue, and tick sweeps.\
**Mode B is required** only when you need to confirm a human actually receives a
message.

**Insomnia:** import [docs/insomnia/](./insomnia/README.md) — Mode A/B Postman
collections + local environment.

### Deploying against Supabase (production target)

1. Create a (fresh) Supabase project. "Start fresh" assumes no live data to
   preserve — archive/export first if there is.
2. Apply the baseline with the **session pooler / direct connection** (port
   5432), not the transaction pooler:
   ```bash
   HARNESS_DATABASE_URL="postgresql://postgres.<ref>:<pw>@aws-0-<region>.pooler.supabase.com:5432/postgres" \
     npm run db:harness:migrate
   ```
   The runner uses `prepare: false` and an advisory lock, so repeated
   invocations are safe. The `service_role` RLS policies are created
   automatically when the role exists.
3. Point the app's `DATABASE_URL` at the pooler your runtime needs (transaction
   pooler `:6543` works — `src/index.ts` already sets `prepare: false`).
4. Set env flags in the Vercel project (see **Environment flags** below). At
   minimum: `CRON_SECRET`. Set `HARNESS_SCHEDULER_ENABLED` only for non-Vercel
   hosts. Set `HARNESS_TURN_LOG=true` when you want turn JSON in runtime logs.

---

## Environment flags

| Flag                                                   | Default                                   | Where          | Purpose                                                                                               |
| ------------------------------------------------------ | ----------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | required                                  | App            | Runtime Postgres (pooler OK with `prepare: false`)                                                    |
| `HARNESS_DATABASE_URL`                                 | required for migrate                      | Migrate script | Target for `npm run db:harness:migrate` (prefer direct/session :5432)                                 |
| `HARNESS_TEST_DATABASE_URL`                            | —                                         | Vitest         | Empty disposable DB for `tests/harness/postgres.test.ts`                                              |
| `CRON_SECRET`                                          | required for tick                         | App            | Bearer token for `/api/internal/harness/tick`                                                         |
| `HARNESS_NODE_IDS`                                     | all nodes                                 | App            | Comma-separated IDs for intake and scheduled dispatch. Empty pauses all nodes. `*` enables all nodes. |
| `HARNESS_SCHEDULER_ENABLED`                            | `false`                                   | App            | `true` starts one in-process tick loop (ignored on Vercel; use cron there)                            |
| `HARNESS_TICK_INTERVAL_MS`                             | `60000`                                   | App            | In-process scheduler interval when enabled                                                            |
| `HARNESS_TURN_LOG`                                     | off                                       | App            | `true` → one JSON log line per committed turn (`type: harness.turn_commitment`)                       |
| `DISABLE_TWILIO_VALIDATION` / `SKIP_TWILIO_VALIDATION` | off                                       | App            | Skip Twilio signature checks (**Mode A** / local curl)                                                |
| `PUBLIC_URL`                                           | Vercel production hostname when available | App            | Public base URL used for Twilio signatures and outbound status callbacks (**Mode B**)                 |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`             | —                                         | App            | Required for **Mode B** send + signature validation                                                   |
| `TWILIO_FROM_WHATSAPP` / `TWILIO_FROM_NUMBER`          | sandbox default                           | App            | From-addresses for outbound (**Mode B**)                                                              |

---

## Mode A — without Twilio (curl + SQL)

Use this for day-to-day harness testing. No Twilio account, no ngrok, no phones.

### A.1 Env

Run `npm run env:dev` first (copies `.env.dev` → `.env` with
`CRON_SECRET=test-secret`, `HARNESS_NODE_IDS=*`,
`HARNESS_SCHEDULER_ENABLED=false`, `HARNESS_TURN_LOG=true`, and
`DISABLE_TWILIO_VALIDATION=true`). For strict offline **Mode A** (zero outbound
calls to Twilio), comment out `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` in
`.env`:

```dotenv
DATABASE_URL=postgres://...
HARNESS_DATABASE_URL=postgres://...
CRON_SECRET=test-secret
HARNESS_NODE_IDS=*
HARNESS_SCHEDULER_ENABLED=false
HARNESS_TURN_LOG=true
DISABLE_TWILIO_VALIDATION=true

# Leave these unset/empty so nothing hits Twilio's API:
# TWILIO_ACCOUNT_SID=
# TWILIO_AUTH_TOKEN=
```

Restart after changing env: `npm run dev`.

### A.2 Helpers

**Preferred:** Insomnia — import
[`docs/insomnia/harness-mode-a.postman_collection.json`](./insomnia/harness-mode-a.postman_collection.json) +
[`harness-local.postman_environment.json`](./insomnia/harness-local.postman_environment.json).
See [insomnia/README.md](./insomnia/README.md).

Or shell (these match the defaults seeded by `npm run db:seed:test`):

```bash
# Seeded phones from scripts/seed-test-data.ts — verify with:
#   SELECT id, full_name, phone_number, member_kind, language_preference FROM members;

FOREMAN=+16504186696   # Sam Foreman (member_kind = foreman)
WORKER=+15550000120    # Ana Worker (en)
CARLOS=+15102198037    # Carlos Rodriguez (es)
LEAD=+15550000122      # Mike Lead (Lead Carpenter)

hook() {
  local from="$1" body="$2" sid="$3"
  curl -s -X POST localhost:3000/twhook \
    -d "From=whatsapp:${from}" \
    -d "Body=${body}" \
    -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=${sid}"
  echo
}

tick() {
  curl -s -H "Authorization: Bearer ${CRON_SECRET:-test-secret}" \
    localhost:3000/api/internal/harness/tick | jq
}
```

### A.3 What works / what to expect on outbound

| Path                                    | Without Twilio credentials                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Inbound crew / System 0 / goal commands | Full — TwiML + DB writes                                                                                                  |
| Quiet-hours relay                       | Full — reply “Queued until 6:30”; delivery `HELD`; intent queued with future `due_at`                                     |
| Daytime relay / tick dispatch send      | Provider call fails (`[Twilio] Missing credentials`); intent often **rejected** / delivery not `SENT` with a provider SID |
| Auto-reconcile + outbox **enqueue**     | Full — rows appear in `outbound_intents` / goals update                                                                   |

**Verify Mode A outbound by SQL and tick JSON, not by phone.**

```bash
hook "$WORKER" "3.5 hours framing on Westside" "SM-a-001"
# → TwiML ack; check txns / evidence_events / inbound_receipts
# → with HARNESS_TURN_LOG: console line type=harness.turn_commitment

hook "$FOREMAN" "change Mike's hours to 3" "SM-a-sys0"
# → refuse reply; no payroll write

# Quiet hours (set node timezone, or run when local clock is 18:00–06:29):
hook "$FOREMAN" "ask Carlos if the trench was included" "SM-a-ask-qh"
# → Queued until 6:30; SELECT status, release_at FROM coordination_deliveries …

tick
# → JSON tenants[].dispatched; SELECT effect_key, state FROM outbound_intents …
```

### A.4 Scenario map (Mode A)

| Sections                                             | Mode A?                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| §1 Pre-flight, §2 setup, §3 tick                     | Yes                                                                                  |
| §4 Crew intake (text)                                | Yes (4.7 photo needs a reachable MediaUrl — skip or use a public test image URL)     |
| §5.1 System 0 refuse, §5.3–5.4, §5.6–5.7             | Yes                                                                                  |
| §5.2 / §5.5 “phone receives” / delivery `SENT` + SID | Partial — expect enqueue + **failed send** without creds; use Mode B for real `SENT` |
| §6 Weekly replay through SQL + tick                  | Yes through enqueue / goal status; phone delivery of blocker = Mode B                |
| §7–§9                                                | Yes (no Twilio)                                                                      |
| §10 Live Twilio                                      | Mode B only                                                                          |

---

## Mode B — with Twilio (live WhatsApp)

Use this after Mode A is green, when you need real device delivery.

### B.1 Env

```dotenv
DATABASE_URL=postgres://...
CRON_SECRET=test-secret
HARNESS_SCHEDULER_ENABLED=false
HARNESS_TURN_LOG=true

# Do NOT disable validation once the webhook is public:
# DISABLE_TWILIO_VALIDATION=

TWILIO_ACCOUNT_SID=ACxxxxxxxx
TWILIO_AUTH_TOKEN=xxxxxxxx
TWILIO_FROM_WHATSAPP=whatsapp:+14155238886   # or your approved sender
# TWILIO_FROM_NUMBER=+1...                   # if testing SMS

PUBLIC_URL=https://<your-ngrok-or-deploy-host>
```

Seeded member `phone_number` values must be numbers you control in the Twilio
sandbox (or production allowlist).

### B.2 Wire the webhook

1. `npm run dev` (or deploy).
2. `ngrok http 3000` (local) → set `PUBLIC_URL` to that https origin.
3. Twilio WhatsApp sandbox (or number) webhook: `POST https://<host>/twhook`.
4. Confirm signature validation: omit `DISABLE_TWILIO_VALIDATION`; keep
   `TWILIO_AUTH_TOKEN` set.

### B.3 What to run

Same flows as Mode A, but **inbound from the phone** (or keep curl only for
tick):

| Check              | How                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| Worker report      | Text “3.5 hours framing on Westside” from worker phone → DB as §4                                            |
| Foreman ask        | Text ask from foreman phone (daytime) → worker phone receives relay; delivery `SENT` + `provider_message_id` |
| Blocker escalation | Blocked report → `tick` → foreman phone gets blocker text                                                    |
| Quiet-hours hold   | Ask at night → queued reply; morning `tick` → worker receives (if 24h window / template allows)              |
| Twilio retry       | Re-deliver same `MessageSid` → identical ack; one labor row                                                  |

Tick is still fine via curl in Mode B:

```bash
curl -s -H "Authorization: Bearer $CRON_SECRET" \
  "${PUBLIC_URL:-http://localhost:3000}/api/internal/harness/tick" | jq
```

### B.4 Scenario map (Mode B)

Run §10 checklist. Also re-check §5.2, §5.5, §5.8, §6.3 with real phones after
Mode A SQL checks passed.

---

### Turn commitment logs (`HARNESS_TURN_LOG`)

Inspect the persisted `turn_commitments` rows by node, pack, and source message
ID. Enable the flag to mirror those decisions in runtime logs:

```bash
# .env
HARNESS_TURN_LOG=true
```

Each committed crew turn or System 0 terminal reply emits one line:

```json
{
  "type": "harness.turn_commitment",
  "nodeId": 1,
  "packId": "construction",
  "decidedBy": "pack_handler",
  "source": { "provider": "twilio", "accountId": "ACx", "eventId": "SM-001" },
  "actorId": 120,
  "command": "ACTIVE_TODAY",
  "status": "handled",
  "reply": "…",
  "effectKeys": ["evidence:bucket:11:1"],
  "createdAt": "2026-11-25T18:00:00.000Z"
}
```

`decidedBy` values: `system_0` | `pack_handler` | `reconciler` | `tick`.

Filter locally:

```bash
# while npm run dev is up
# (or pull Vercel/runtime logs and grep)
grep 'harness.turn_commitment'   # or your log shipper query on type=harness.turn_commitment
```

Automated check: `npx vitest run tests/harness/turnLog.test.ts`

---

## Test Scenarios

### 1. Pre-flight (automated suites, ~1 min)

| #   | Scenario            | Command                                                                                                    | Expected                                                    | Status |
| --- | ------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------ |
| 1.1 | Harness unit suites | `npx vitest run tests/harness tests/foreman-agent.test.ts tests/coordination-view.test.ts`                 | All pass (≈73+ harness/foreman; coordination-view separate) | ⬜     |
| 1.2 | Cohesion slices     | `npx vitest run tests/harness/release.test.ts tests/harness/system0.test.ts tests/harness/turnLog.test.ts` | Weekly replay + System 0 gate + turn log flag               | ⬜     |
| 1.3 | Persistence suite   | `HARNESS_TEST_DATABASE_URL=... npx vitest run tests/harness/postgres.test.ts`                              | 7 passed (DB must be empty)                                 | ⬜     |
| 1.4 | API build           | `npm run build:api`                                                                                        | Bundle written under `dist/`                                | ⬜     |

> 1.3 requires an empty disposable database. If you don't have one:
>
> ```bash
> initdb -D /tmp/pgdata -A trust -U postgres
> pg_ctl -D /tmp/pgdata -o "-p 55432" -l /tmp/pg.log start
> createdb -p 55432 -U postgres harness_test
> HARNESS_TEST_DATABASE_URL="postgres://postgres@127.0.0.1:55432/harness_test" npx vitest run tests/harness/postgres.test.ts
> ```

---

### 2. Environment setup

Run `npm run env:dev` (or `npm run env:prod`), adjusting Mode A vs Mode B Twilio
flags if needed (see
[Quick Start](#quick-start-env--migrate--seed--servers--apis)). Then:

| #   | Scenario                  | Command                                                                     | Expected                                                                                                                                                                     | Status |
| --- | ------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 2.1 | Apply baseline            | `npm run db:harness:migrate`                                                | "Harness schema is current." (reads `HARNESS_DATABASE_URL` from `.env`)                                                                                                      | ⬜     |
| 2.2 | Migration idempotency     | Run 2.1 again                                                               | Same message; no errors, no data loss                                                                                                                                        | ⬜     |
| 2.3 | Seed harness test data    | `npm run db:seed:test` (or `npm run db:harness:setup` for 2.1+2.3 together) | Nodes (`America/Los_Angeles`), SU/OM users, `Westside`/`City Hall` projects, active Sam/Ana/Carlos/Mike members created & idempotent on re-run                               | ⬜     |
| 2.4 | Start API (+ optional UI) | `npm run dev` (and `npm run dev --prefix frontend` for §8)                  | Server on :3000; `[HarnessScheduler]` NOT started (flag false)                                                                                                               | ⬜     |
| 2.5 | Schema present            | `psql $DATABASE_URL -c "\dt"`                                               | `inbound_receipts`, `evidence_events`, `coordination_goals`, `coordination_jobs`, `coordination_deliveries`, `actor_sessions`, `outbound_intents`, `turn_commitments` listed | ⬜     |
| 2.6 | Turn log on               | With `HARNESS_TURN_LOG=true`, complete 4.1                                  | Console shows one `harness.turn_commitment` JSON line                                                                                                                        | ⬜     |
| 2.7 | Mode A confirmed          | `TWILIO_ACCOUNT_SID` empty; `DISABLE_TWILIO_VALIDATION=true`                | Curl `/twhook` works; logs may show `[Twilio] Missing credentials` on send attempts                                                                                          | ⬜     |
| 2.8 | Mode B confirmed          | Creds + `PUBLIC_URL` set; `DISABLE_TWILIO_VALIDATION=false`                 | Twilio console webhook reachable; sandbox joined                                                                                                                             | ⬜     |

> Seeded phones:
> `SELECT id, full_name, phone_number, company_id, member_kind, language_preference, status FROM members;`.
> Mode A curl / Insomnia uses `+16504186696` (Sam Foreman), `+15550000120` (Ana
> Worker), `+15102198037` (Carlos Rodriguez), and `+15550000122` (Mike Lead);
> Mode B requires updating those numbers to real Twilio-capable handsets.

---

### 3. Tick endpoint

| #   | Scenario                       | Command                                                                                   | Expected                                                                                              | Status |
| --- | ------------------------------ | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------ |
| 3.1 | Unauthorized                   | `curl -s localhost:3000/api/internal/harness/tick`                                        | 401 `{"error":"Unauthorized"}`                                                                        | ⬜     |
| 3.2 | Authorized GET                 | `curl -s -H "Authorization: Bearer test-secret" localhost:3000/api/internal/harness/tick` | 200 JSON `{ranAt, tenants:[...]}`                                                                     | ⬜     |
| 3.3 | Authorized POST                | same with `-X POST`                                                                       | Same shape (Vercel cron uses GET)                                                                     | ⬜     |
| 3.4 | No side effects on empty store | check `SELECT COUNT(*) FROM outbound_intents;`                                            | 0 (no foreman/goals → no planning prompts)                                                            | ⬜     |
| 3.5 | Goal reconcile on tick         | With an `active` goal whose `next_checkpoint_at` is past, run tick                        | Missing-fact / digest intents appear via pack `reconcileDue` (Construction); no manual reconcile call | ⬜     |

Tick sweeps (order): uncertain-send reconcile → **due goal reconcile (pack)** →
drain outbox → SLA → expire jobs → schedules → post-sweep drain.

---

### 4. Crew webhook intake

```bash
curl -s -X POST localhost:3000/twhook \
  -d "From=whatsapp:+15550000120" \
  -d "Body=3.5 hours framing on Westside" \
  -d "NumMedia=0" -d "AccountSid=ACx" -d "MessageSid=SM-001"
```

| #    | Scenario                      | Input                                                                                                         | Expected                                                                                                                                                    | Status |
| ---- | ----------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 4.1  | Complete labor report         | Above                                                                                                         | 200 TwiML confirmation containing "3.5" and ticket `#id`; `txns`, `evidence_events`, `inbound_receipts` all committed                                       | ⬜     |
| 4.2  | Duplicate webhook retry       | Re-send exact same SID `SM-001`                                                                               | Byte-identical TwiML confirmation; no new rows anywhere                                                                                                     | ⬜     |
| 4.3  | One labor entry               | `SELECT time FROM txns ORDER BY id DESC LIMIT 1;`                                                             | Single row `3.50` for the right member/project                                                                                                              | ⬜     |
| 4.4  | One evidence event            | `SELECT payload->>'hours', payload->>'effectiveDate' FROM evidence_events ORDER BY occurred_at DESC LIMIT 1;` | 3.5, today's local date                                                                                                                                     | ⬜     |
| 4.5  | Durable receipt               | `SELECT state, acknowledgement FROM inbound_receipts;`                                                        | 1 row, `processed`, confirmation ack saved                                                                                                                  | ⬜     |
| 4.6  | Progress-only report          | New SID, `Body=Frame checked at noon`                                                                         | Confirmation reply recorded; **zero** new `txns` rows; evidence `hours = null`                                                                              | ⬜     |
| 4.7  | Photo burst + hours           | Photo (`NumMedia=1` + `MediaUrl0`) ×2, then `Body=3.5 hours`                                                  | Draft confirmation per photo; immediate async Vision extraction replaces `"Site photo"` with extracted trade/scope; one ticket, both photos, 3.5 hours once | ⬜     |
| 4.8  | UNDO                          | New SID, `Body=UNDO` right after 4.1                                                                          | "Undone …" reply (explicit UNDO still confirms); evidence retracted; timesheet zeroed                                                                       | ⬜     |
| 4.9  | Unknown sender                | `From=whatsapp:+19999999999`                                                                                  | Holding-tank flow, no receipt row                                                                                                                           | ⬜     |
| 4.10 | Auto-reconcile after evidence | With an active Westside goal, send a report that includes a blocker (`… still waiting on brackets`)           | Goal → `blocked` **without** calling reconcile by hand; blocker intent queued for tick                                                                      | ⬜     |

---

### 5. System 0 gate + foreman relays (unified outbox)

System 0 runs on text-only `/twhook` turns before foreman/crew handlers.
Terminal outcomes (e.g. refuse foreign payroll edits) reply immediately and can
log `decidedBy: system_0`.

Foreman requests create the job, delivery, and outbox intent in one transaction.
A daytime request can dispatch its own intent immediately. Quiet-hours requests
remain queued until the next local 06:30 or expire first. A quoted worker answer
records `ANSWERED`, completes the job, and queues the reply for the next
dispatch tick. An unquoted yes or no can answer a single open relay after
pending work has had priority.

Use the Mode A `hook` / `tick` helpers, or:

```bash
hook "$FOREMAN" "change Mike's hours to 3" "SM-sys0-1"
hook "$FOREMAN" "ask Carlos if the trench was included" "SM-ask-1"
```

| #    | Scenario                    | Mode                  | Expected                                                                                                                                                                | Status |
| ---- | --------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 5.1  | System 0 refuse payroll     | A/B                   | Reply refuses rewrite; **no** payroll write; turn log → `decidedBy: system_0`                                                                                           | ⬜     |
| 5.2a | Ask worker daytime — outbox | A                     | Intent/delivery rows created; without Twilio creds send fails (`Missing credentials`); foreman may see send-failed reply — still assert SQL enqueue                     | ⬜     |
| 5.2b | Ask worker daytime — phone  | B                     | Reply "Texted …"; delivery `SENT` + `provider_message_id`; worker phone receives body                                                                                   | ⬜     |
| 5.3  | Second ask same shift       | A/B                   | Cap reply ("won't ping"); no second successful send                                                                                                                     | ⬜     |
| 5.4  | Quiet hours Hold & Release  | A/B                   | **Queued until 6:30 AM**; delivery `HELD`; intent `due_at` = release (no provider call yet)                                                                             | ⬜     |
| 5.5a | Morning release — tick      | A                     | `tick` rechecks policy; without creds expect rejected/no SID; job not blindly double-enqueued                                                                           | ⬜     |
| 5.5b | Morning release — phone     | B                     | Worker receives message (or template / skip if outside 24h); delivery → `SENT`                                                                                          | ⬜     |
| 5.6  | Outside 24h window          | A/B                   | Skipped / clear user message; no freeform send                                                                                                                          | ⬜     |
| 5.7  | Project fan-out             | A/B                   | One job, delivery, and intent per matched worker                                                                                                                        | ⬜     |
| 5.8  | Worker reply forward        | A (curl) / B (phones) | Worker gets a queue confirmation ("Got it — I queued your reply for …"). Delivery is `ANSWERED` and job is `COMPLETED`. The next dispatch tick sends the foreman reply. | ⬜     |

---

### 6. Weekly replay (webhook + tick — design worked example)

Prerequisite: foreman goal + crew exist (seeded foreman, or send a plan/goal
command from the foreman's phone).

**Do not** call `reconcileProjectGoals` manually. Crew evidence and tick
`reconcileDue` drive goal status.

```bash
tick() { curl -s -H "Authorization: Bearer test-secret" localhost:3000/api/internal/harness/tick | jq; }
```

| #   | Step                   | Actor / Input                                                      | Expected                                                                                                                                                                                    | Status |
| --- | ---------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 6.1 | Set weekly goal        | Foreman plan / goal command for Westside readiness                 | Goal `active` in `coordination_goals`; **zero** crew intents queued                                                                                                                         | ⬜     |
| 6.2 | Blocked report         | Worker: `Westside framing, 3.5h, still waiting on brackets`        | Timesheet + evidence with blocker; goal → `blocked` **on the webhook path**                                                                                                                 | ⬜     |
| 6.3 | Escalation             | `tick`                                                             | One `purpose=blocker` intent to foreman, body contains "brackets". **Mode A:** intent row + tick JSON (send may reject without creds). **Mode B:** `accepted` + foreman phone receives text | ⬜     |
| 6.4 | Blocker clears         | Worker: `No longer waiting on brackets`                            | Blocker resolved; goal → `active` (auto-reconcile)                                                                                                                                          | ⬜     |
| 6.5 | Lead confirms          | Lead: `Westside framing ready for inspection`                      | Goal → `completed`, linked evidence; result digest to foreman                                                                                                                               | ⬜     |
| 6.6 | Stale nudge suppressed | `tick`                                                             | Queued pre-completion nudge for old revision → `skipped` (`stale_goal`); provider NOT called                                                                                                | ⬜     |
| 6.7 | Missing worker ping    | Second project: only one of two workers reports hours, then `tick` | `purpose=missing_fact` to **only** the missing worker                                                                                                                                       | ⬜     |
| 6.8 | Final digest           | `tick` during local 16:00–18:00                                    | One portfolio digest to foreman listing both projects                                                                                                                                       | ⬜     |

> Automated parity: `npx vitest run tests/harness/release.test.ts` (no manual
> reconcile calls).

---

### 7. Pausing a node and deployment rollback

Remove a node from `HARNESS_NODE_IDS` to pause its intake and scheduled
dispatch. Existing records and queued intents remain available. Re-enable the
node to resume eligible work. To roll back the code, redeploy the previous
build.

| #   | Scenario                | Steps                                                                      | Expected                                                      | Status |
| --- | ----------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------- | ------ |
| 7.1 | Redeploy previous build | `vercel rollback` (or redeploy the last known-good commit)                 | Previous API version serving `/twhook`                        | ⬜     |
| 7.2 | Data intact             | `SELECT COUNT(*) FROM evidence_events; SELECT time FROM txns;`             | Unchanged by the rollback                                     | ⬜     |
| 7.3 | Disable scheduler       | Clear `HARNESS_SCHEDULER_ENABLED`, restart                                 | No in-process ticks; endpoint still answers 401/200 correctly | ⬜     |
| 7.4 | Disable turn log        | Clear `HARNESS_TURN_LOG`, restart, send a report                           | The decision persists in `turn_commitments`                   | ⬜     |
| 7.5 | Pause one node          | Remove its ID from `HARNESS_NODE_IDS`, then send a report and run the tick | Webhook returns the pause reply and the tick skips that node  | ⬜     |

---

### 8. Manager web view

| #   | Scenario                | Steps                                                 | Expected                                                                                                | Status |
| --- | ----------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------ |
| 8.1 | Build & login           | `npm run build:ui` (or dev frontend); login as OM     | Projects list loads                                                                                     | ⬜     |
| 8.2 | Plan & updates page     | Projects → "Plan & updates" on a goal-bearing project | Goals with objective/status/revision/owner/deadline; crew reports with worker, time, hours, ticket link | ⬜     |
| 8.3 | Matches WhatsApp data   | Compare with `coordination_goals` payload             | Same statuses/hours as shown to the foreman                                                             | ⬜     |
| 8.4 | Zero-goal project       | Open a project with no goals                          | "No plan items recorded for this project." — not an error                                               | ⬜     |
| 8.5 | Tenant isolation        | OM from another node opens the project URL            | 404 / "Project unavailable."                                                                            | ⬜     |
| 8.6 | Zero crew announcements | Refresh the page repeatedly                           | No new `outbound_intents` rows                                                                          | ⬜     |

API-only alternative:
`curl -s --cookie "<session>" localhost:3000/api/projects/<id>/coordination | jq`.

---

### 9. Ambient Concierge & Extensible Processes (`concierge.ts`, `processes/construction.ts`)

| #   | Scenario                   | Command / steps                                                                                                                                                                                   | Expected                                                                                                                                    | Status |
| --- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 9.1 | Concierge suite            | `npx vitest run tests/harness/concierge.test.ts`                                                                                                                                                  | 4 passed (coalescing, 4:30 PM receipt, 2-way blocker mediation, custom process plug-in)                                                     | ⬜     |
| 9.2 | Pack registry              | Confirm `getDomainPack('construction')` registers `daily_goals`, `timesheet_hygiene`, `blocker_mediation`, and adjacent packs (`restoration`, `property_maintenance`) share the field-crew policy | Tick scrubs all registered pack processes via `src/harness/pack.ts`                                                                         | ⬜     |
| 9.3 | 4:30 PM crew daily receipt | After silent crew labor intake (§4.1), run `tick` during local 16:30–18:00                                                                                                                        | One consolidated `worker-receipt:...` intent per active worker; re-running tick does not duplicate                                          | ⬜     |
| 9.4 | 2-way blocker mediation    | After blocked goal (§6.2), foreman texts `"Pick them up at Home Depot under PO #44"`                                                                                                              | Foreman receives confirmation; `relay` intent queued back to blocked worker; `Active blockers` appears in foreman's single afternoon digest | ⬜     |
| 9.5 | Multi-pack isolation       | `SELECT * FROM coordination_goals WHERE pack_id='restoration'`                                                                                                                                    | Adjacent packs isolate cleanly in canonical tables with zero core schema changes                                                            | ⬜     |

---

### 10. Live Twilio — Mode B only

Prerequisites: [Mode B env + webhook](#mode-b--with-twilio-live-whatsapp). Do
not leave `DISABLE_TWILIO_VALIDATION=true` on a public URL.

| #    | Scenario                | Steps                                                                | Expected                                                              | Status |
| ---- | ----------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------- | ------ |
| 10.1 | Expose local API        | `ngrok http 3000`; set `PUBLIC_URL`; Twilio webhook → `<url>/twhook` | Signature validation passes                                           | ⬜     |
| 10.2 | Real inbound report     | Worker phone: "3.5 hours framing on Westside"                        | Same DB as §4.1–4.5; optional turn log line                           | ⬜     |
| 10.3 | Real outbound dispatch  | Blocked goal (§6.2), then `tick`                                     | Foreman phone receives blocker escalation; intent `accepted`          | ⬜     |
| 10.4 | Real foreman ask        | Foreman asks worker (daytime, in 24h window)                         | Worker receives relay; delivery `SENT` + Twilio SID                   | ⬜     |
| 10.5 | Duplicate provider POST | Twilio retries same `MessageSid`                                     | Ack identical; single labor entry                                     | ⬜     |
| 10.6 | Quiet-hours → morning   | Ask at night; `tick` after local 06:30                               | Hold then release to worker phone (or skip if window/template blocks) | ⬜     |

---

### 11. Operational Memory, Timezones & EOD Recap (Implemented — `0018_operational_memory.sql`)

Companion docs: [Operational Memory design](./operational_memory_design.md) · [Execution tracker](./operational_memory_tracker.md). Covers ambient multi-day planning, revision tracking, multi-timezone cron execution (`next_recap_at` / `due_at`), and one-reply tomorrow coordination.

| #    | Scenario                               | Steps                                                                                                                               | Expected                                                                                                                   | Status |
| ---- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------ |
| 11.1 | Free-flowing capture & parent linking  | Mon: *"Finish Hillsdale electrical by month-end."* Tue: *"Second floor this week."* Wed: *"Carlos should finish rough-in today."*   | Single living tree created silently (`parent_goal_id` links); zero goal IDs or timeframe prefixes required                 | ⬜     |
| 11.2 | Confirm-before-send & follow-up        | After 11.1 prompt (*"Want me to tell Carlos?"*), reply *"Yes, and check on him after lunch."*                                       | Item promotes to `committed`; relay sent via `tellExecutor`; `site_followups` row created (`due_at` ≈ 13:30 local)         | ⬜     |
| 11.3 | Mid-day pivot & conflict clarification | Wed noon: *"Actually, have Carlos help David after lunch."*                                                                         | Brief clarification asked before changing Carlos's active commitment; pivot logged in `site_goal_revisions` once confirmed | ⬜     |
| 11.4 | Extra scope / potential CO             | Thu: *"GC wants another 12 outlets."*                                                                                               | Created with `scope_kind = 'change_order_candidate'` under Hillsdale; no labor hours fabricated                            | ⬜     |
| 11.5 | Deadline shift & revision history      | Fri: *"Push second floor to next Tuesday."*                                                                                         | `target_window_end` updated; `site_goal_revisions` records old date, new date, actor, and reason                           | ⬜     |
| 11.6 | Multi-TZ EOD recap & idempotency       | Seed East (`America/New_York`) & Pacific (`America/Los_Angeles`) foremen; backdate only East `next_recap_at <= NOW()`; tick twice   | East fires **once**; `last_recap_local_date` blocks duplicate; `next_recap_at` advances to next workday; Pacific untouched | ⬜     |
| 11.7 | One-reply tomorrow coordination        | After EOD recap asks *"Want me to coordinate this?"*, reply *"Yes"* (or *"Just confirm delivery, hold off on Carlos"*)              | Approved actions route through `tellExecutor` & `site_followups` respecting quiet hours and relay limits                   | ⬜     |

#### 11.A Copy-paste Mode A walkthrough (`curl` + SQL + Web UI)

Uses seeded **Sam Foreman** (`+16504186696`, Node #1), project **Westside**, and `CRON_SECRET=test-secret` (with `HARNESS_SCHEDULER_ENABLED=false` in `.env` so ticks only run when you trigger them).

```bash
# 1. Free-flowing multi-sentence capture (creates root objective + auto-linked child milestone)
curl -s -X POST http://localhost:3000/twhook \
  -d "From=whatsapp:+16504186696" \
  -d "Body=Need to finish all electrical at Westside this month. Let's focus on the second floor this week." \
  -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=SM-om-001"

# 2. Ambient worker assignment -> saves internally & asks confirm-before-send (no crew text yet)
curl -s -X POST http://localhost:3000/twhook \
  -d "From=whatsapp:+16504186696" \
  -d "Body=Carlos needs to finish the rough-in today." \
  -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=SM-om-002"

# 3. Confirm outreach + schedule afternoon follow-up (~13:30 local)
curl -s -X POST http://localhost:3000/twhook \
  -d "From=whatsapp:+16504186696" \
  -d "Body=Yes, and check on him after lunch" \
  -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=SM-om-003"

# 4. Extra scope (potential CO candidate) & deadline shift (writes site_goal_revisions)
curl -s -X POST http://localhost:3000/twhook \
  -d "From=whatsapp:+16504186696" \
  -d "Body=GC wants another 12 outlets." \
  -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=SM-om-004"

curl -s -X POST http://localhost:3000/twhook \
  -d "From=whatsapp:+16504186696" \
  -d "Body=We need to push the second floor to next Tuesday." \
  -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=SM-om-005"

# 5. Natural recap time & timezone override via chat
curl -s -X POST http://localhost:3000/twhook \
  -d "From=whatsapp:+16504186696" \
  -d "Body=I'm on Mountain time and send my recap at 6 PM" \
  -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=SM-om-006"
```

Then trigger scheduled follow-ups & EOD recap deterministically in SQL + `curl`:

```sql
-- Backdate Sam's pending follow-up and EOD recap (and make sure at least one item is blocked/completed today)
UPDATE site_followups SET due_at = NOW() - interval '1 minute' WHERE status = 'scheduled';
UPDATE members SET next_recap_at = NOW() - interval '1 minute', last_recap_local_date = NULL WHERE phone_number = '+16504186696';
UPDATE site_goals
SET status = 'blocked', blocker_note = 'awaiting panel delivery'
WHERE id = (SELECT id FROM site_goals WHERE title ILIKE '%rough-in%' ORDER BY id DESC LIMIT 1);
```

```bash
# 6. Fire tick TWICE — first tick sends follow-up + 1 recap; second tick produces 0 duplicates
curl -s -X POST http://localhost:3000/api/internal/harness/tick -H "Authorization: Bearer test-secret" | jq
curl -s -X POST http://localhost:3000/api/internal/harness/tick -H "Authorization: Bearer test-secret" | jq

# 7. Reply "Yes" to the EOD recap to schedule tomorrow morning's coordination check-in
curl -s -X POST http://localhost:3000/twhook \
  -d "From=whatsapp:+16504186696" \
  -d "Body=Yes" \
  -d "NumMedia=0" -d "AccountSid=AClocal" -d "MessageSid=SM-om-007"
```

**8. Web UI checklist:**
- **Crew desk (`/crew`):** Confirm child items indent beneath parent milestones, badges appear (`This week`, `Month-end`, `Carlos`, `At risk`, `Potential CO`, `Provisional`), and clicking **History** loads revisions from `GET /api/site-goals/:id/revisions`.
- **Site activity (`/projects/:id/coordination`):** Confirm the Living Plan tree, risk reasons, and inline **History** drawer match SQL.
- **Nodes (`/nodes` as SU):** Confirm **Company Timezone** selector saves and updates the badge on each node card.
- **Signup (`/signup`):** Create a test company and verify `nodes.timezone` auto-populated from your browser's IANA timezone.

---

## Verification SQL cheat sheet

```sql
-- Intake idempotency
SELECT provider, event_id, state, acknowledgement FROM inbound_receipts ORDER BY received_at DESC;

-- Timesheet labor
SELECT t.id, m.full_name, p.name AS project, t.time, t.created_at FROM txns t
  JOIN members m ON m.id = t.user_id LEFT JOIN projects p ON p.id = t.project_id ORDER BY t.id DESC LIMIT 10;

-- Evidence (hours, blockers, readiness)
SELECT scope_ref, payload->>'hours' hours, payload->'blocker' blocker,
       payload->'readiness' readiness, payload->>'retracted' retracted
FROM evidence_events ORDER BY occurred_at DESC LIMIT 10;

-- Goals & revisions (auto-reconcile should move status after crew reports)
SELECT id, revision, status, objective, deadline_at, next_checkpoint_at FROM coordination_goals ORDER BY id;

-- Outbox state (queued / sending / accepted / rejected / reconcile / expired)
SELECT effect_key, state, due_at, expires_at, provider_message_id FROM outbound_intents ORDER BY due_at;

-- Relays (HELD during quiet hours → SENT after tick release)
SELECT id, job_id, recipient_id, status, release_at, provider_message_id
FROM coordination_deliveries ORDER BY id DESC LIMIT 20;

SELECT id, status, expires_at, payload->>'kind' kind, payload->>'question' question
FROM coordination_jobs ORDER BY id DESC LIMIT 20;

-- Actor sessions (nudges / snooze)
SELECT member_id, session_date, payload->>'nudgeCount', payload->>'snoozeNudgesUntil' FROM actor_sessions;

-- Operational Memory: living plan tree & risk (0018)
SELECT id, project_id, parent_goal_id, title, status, commitment_state, scope_kind, risk_level, target_date
FROM site_goals
ORDER BY project_id, COALESCE(parent_goal_id, id), id;

-- Revision history (why deadlines/assignees changed)
SELECT goal_id, field_changed, old_value, new_value, reason, created_at
FROM site_goal_revisions
ORDER BY created_at DESC LIMIT 20;

-- Scheduled / due follow-ups
SELECT id, goal_id, target_member_id, action_kind, status, due_at, executed_at
FROM site_followups
ORDER BY due_at ASC LIMIT 20;

-- Multi-timezone EOD recap schedule
SELECT id, full_name, timezone, recap_enabled, recap_time_local, next_recap_at, last_recap_local_date
FROM members
WHERE member_kind = 'foreman'
ORDER BY next_recap_at NULLS LAST, id;
```

## Known caveats

- Prefer **Mode A** until SQL/tick look right; only then spend Twilio sandbox
  time on **Mode B**.
- Without `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`, `sendTwilioMessage` logs
  `[Twilio] Missing credentials` and returns failure — that does **not** roll
  back already-committed receipts/evidence/goals. Outbound intents may show
  rejected after drain.
- The existing superuser invitation case in `tests/crud-api.test.ts` omits the
  required node ID and returns HTTP 400.
- Communication-cost check requires live Twilio billing data (**Mode B**); run
  it before enabling dispatch beyond a pilot node.
- Construction quiet hours are **18:00–06:29** node-local. Goal nudges and
  relays **defer** to next 06:30 (Hold & Release). Schedule daytime phone tests
  outside that window, or expect `deferred` / queued-until-6:30 replies.
- Live Jev routing remains shadow/eval-only (`routing.ts`); production uses
  System 0 + existing handlers.
- Twilio status callbacks resolve uncertain send attempts when `PUBLIC_URL` is
  reachable. Attempts without confirmed provider evidence stay in `reconcile`
  for review.
- DomainPack is a thin registry (`policy` / `onEvidence` / `reconcileDue`). Full
  `ToolSpec` bus is intentionally out of scope.
