# Ambient Concierge Harness — Mode A Test Cases (No Twilio)

Focused manual test cases for the **Ambient Concierge** layer of the
Construction coordination harness (`src/harness/concierge.ts`,
`src/harness/processes/construction.ts`, `src/harness/crew.ts`,
`src/harness/tick.ts`), executed strictly in **Mode A** (`curl` + Postgres SQL +
`/api/internal/harness/tick` JSON — no Twilio credentials, no ngrok, no phones).

Companion docs:

- [Design](./coordinator_harness_design.md)
- [Full Harness Manual Test Plan](./coordinator_harness_manual_test.md)
- Automated suite:
  [`tests/harness/concierge.test.ts`](../tests/harness/concierge.test.ts)

---

## 0. Mode A Pre-Flight & Helpers

### 0.1 Environment (`.env`)

Run `npm run env:dev` and ensure `.env` has:

```dotenv
DATABASE_URL=postgresql://...
HARNESS_DATABASE_URL=postgresql://...
CRON_SECRET=test-secret
HARNESS_NODE_IDS=*
HARNESS_SCHEDULER_ENABLED=false
HARNESS_TURN_LOG=true
DISABLE_TWILIO_VALIDATION=true

# Keep unset/commented for strict Mode A (zero outbound calls to Twilio):
# TWILIO_ACCOUNT_SID=
# TWILIO_AUTH_TOKEN=
```

> **Mode A expectation on outbound intents:** Without Twilio credentials,
> `/api/internal/harness/tick` still creates, coalesces, and attempts to
> dispatch `outbound_intents`. The Twilio adapter will log
> `[Twilio] Missing credentials` and mark the attempt rejected/failed rather
> than `SENT` with a provider SID. **Verify Mode A outcomes via TwiML responses,
> `outbound_intents` / `coordination_goals` / `evidence_events` SQL rows, and
> tick JSON.**

### 0.2 Fresh DB & Server

```bash
npm run db:harness:setup
npm run dev
```

### 0.3 Shell Helpers

helper script once in your terminal session:

```bash
source scripts/concierge-mode-a.sh
```

This exports `$FOREMAN` (`+15550000100`, Sam Foreman), `$ANA` (`+15550000120`, Ana Worker, `en`), `$CARLOS` (`+15550000121`, Carlos Rodriguez, `es`), and `$MIKE` (`+15550000122`, Mike Lead), plus `hook <from> <body> [sid]` and `tick`. See [`scripts/concierge-mode-a.sh`](../scripts/concierge-mode-a.sh).

### 0.4 Simulating Time Windows in Mode A

`/api/internal/harness/tick` reads the node's `timezone` column in Postgres
(`nodes.timezone`, default `America/Los_Angeles`). To test time-gated concierge
windows (such as the **16:30–17:59** crew daily receipt or **16:00–17:59**
afternoon digest) at any wall-clock time without waiting:

```sql
-- Check current local time for Node #1:
SELECT id, timezone, NOW() AT TIME ZONE timezone AS node_local_time
FROM nodes WHERE id = 1;

-- Temporarily shift Node #1 timezone so node_local_time lands in your target window
-- (pick an Etc/GMT±N offset; remember POSIX Etc/GMT signs are inverted: Etc/GMT+7 = UTC-7):
UPDATE nodes SET timezone = 'Etc/GMT+7' WHERE id = 1;

-- Always restore after time-window tests:
UPDATE nodes SET timezone = 'America/Los_Angeles' WHERE id = 1;
```

---

## 1. Smart Replies (`$0` Outbound Silent Intake)

**Goal:** Verify the concierge stays silent (`<Response></Response>`) on clean
crew intake and filler, reserving replies for situations that genuinely require
human input.

### TC-01: Clean crew work log returns silent TwiML

**Action:**

```bash
hook "$ANA" "3.5 hours framing on Westside" "SM-c-001"
```

**Expected:**

- HTTP 200 with empty TwiML: `<Response></Response>` (no wasted outbound
  confirmation).
- SQL checks:
  ```sql
  SELECT id, status, hours, project_id, summary
  FROM buckets ORDER BY id DESC LIMIT 3;

  SELECT record_kind, record_id, hours, effective_date, blocker
  FROM evidence_events ORDER BY id DESC LIMIT 3;
  ```
  - 1 new bucket in `ACTIVE_TODAY` with `hours = 3.5` on `Westside`.
  - 1 matching `evidence_events` row for Ana.
  - 1 matching timesheet/txn entry for today's local date.

### TC-02: Second clean work log on another project stays silent

**Action:**

```bash
hook "$ANA" "2 hours trim on City Hall" "SM-c-002"
```

**Expected:**

- Empty TwiML: `<Response></Response>`.
- Second `ACTIVE_TODAY` bucket created on `City Hall` (`hours = 2`).
- Both tickets accumulate for Ana's single 4:30 PM daily receipt (tested in §3).

### TC-03: Webhook retry idempotency (duplicate `MessageSid`)

**Action:**

```bash
hook "$ANA" "3.5 hours framing on Westside" "SM-c-001"
```

**Expected:**

- Empty TwiML: `<Response></Response>`.
- No duplicate `buckets`, `txns`, or `evidence_events` rows created.
- `inbound_receipts` still has exactly 1 row for `SM-c-001`.

### TC-04: Explicit ticket edit & `UNDO` DO reply (active attention required)

**Action:** (replace `<ID>` with the bucket ID from TC-01)

```bash
hook "$ANA" "#<ID> change to 4 hours" "SM-c-003"
hook "$ANA" "UNDO" "SM-c-004"
```

**Expected:**

- First call returns a non-empty TwiML confirmation updating `#<ID>` to `4`
  hours (and stores an undo receipt in `actor_sessions.last_undoable_action`).
- Second call returns a non-empty TwiML confirmation restoring `#<ID>` to `3.5`
  hours.
- SQL check:
  ```sql
  SELECT id, hours FROM buckets WHERE id = <ID>;
  -- Expected: 3.5
  ```

### TC-05: Non-work / ambiguous input gets a targeted prompt (no ghost ticket)

**Action:**

```bash
hook "$ANA" "hey" "SM-c-005"
```

**Expected:**

- Non-empty helpful TwiML reply (greeting/guidance), **0** new rows in `buckets`
  or `evidence_events`.

---

## 2. Process 1 — `daily_goals` (Silent Live Evidence Reconciliation)

**Goal:** Verify `daily_goals.onSignal` silently updates goal state as crew
reports arrive, and `daily_goals.scrub` catches overdue goals on tick.

### TC-06: Foreman sets an inspection readiness goal (silent to crew)

**Action:**

```bash
hook "$FOREMAN" "Westside framing ready for inspection by Friday 4pm" "SM-c-010"
```

**Expected:**

- Foreman receives a short readback acknowledging the Westside goal.
- **Zero** `outbound_intents` created targeting crew members (plan creation is
  silent to crew).
- SQL check:
  ```sql
  SELECT id, objective, status, workflow_template, scope_ref, deadline_at
  FROM coordination_goals ORDER BY id DESC LIMIT 3;
  ```
  - Goal exists with `status = 'active'` (or `'draft'` if clarification
    requested — answer the clarification before proceeding).

### TC-07: Blocker report auto-reconciles goal to `blocked` and enqueues escalation

**Action:**

```bash
hook "$ANA" "3.5 hours framing on Westside, still waiting on brackets" "SM-c-011"
```

**Expected:**

- Ana receives empty TwiML `<Response></Response>` (or clean ack if required).
- `daily_goals.onSignal` runs silently in the background:
  ```sql
  SELECT id, status, revision, linked_evidence
  FROM coordination_goals WHERE scope_ref = (SELECT id::text FROM projects WHERE name = 'Westside' AND node_id = 1);

  SELECT effect_key, purpose, recipient_id, body, state
  FROM outbound_intents ORDER BY id DESC LIMIT 5;
  ```
  - Westside goal transitions to `status = 'blocked'`.
  - `evidence_events` captures `blocker` with `state = 'reported'` and quote
    mentioning `brackets`.
  - An `outbound_intents` row with `purpose = 'blocker'` targeting Sam Foreman
    (`recipient_id` = Sam) is enqueued.

### TC-08: Lead readiness confirmation completes goal

**Action:** (run after completing §4 Blocker Mediation tests, or on a fresh
goal)

```bash
hook "$MIKE" "Westside framing is ready for inspection" "SM-c-012"
```

**Expected:**

- Westside goal reconciles to `status = 'completed'`.
- Completion notice intent is enqueued once for Sam Foreman.
- Any stale pending nudges for the prior goal revision are suppressed.

### TC-09: Overdue goal detected by `daily_goals.scrub` on tick

**Setup:** Backdate an active goal's deadline into the past:

```sql
UPDATE coordination_goals
SET status = 'active', deadline_at = NOW() - INTERVAL '1 hour'
WHERE id = <GOAL_ID>;
```

**Action:**

```bash
tick
```

**Expected:**

- `coordination_goals.status` updates to `'overdue'`.
- Shortfall notification intent is enqueued once for Sam Foreman; re-running
  `tick` does not duplicate it.

---

## 3. Process 2 — `timesheet_hygiene` (4:30 PM Consolidated Crew Daily Receipt)

**Goal:** Verify that silent all-day crew intake is paired with **one**
end-of-day receipt per active worker between `16:30` and `17:59` local time,
localized to the worker's language, and deduplicated across ticks.

### TC-10: Before 16:30 local time — zero worker receipts enqueued

**Setup:**

1. Ensure Ana has logged TC-01 (`3.5h Westside`) and TC-02 (`2h City Hall`)
   today.
2. Ensure Node #1's local time is **before 16:30** (e.g., 14:00–16:15 local;
   adjust `nodes.timezone` per §0.4 if needed).

**Action:**

```bash
tick
```

**Expected:**

- SQL check:
  ```sql
  SELECT effect_key, recipient_id, purpose, body, state
  FROM outbound_intents
  WHERE effect_key LIKE 'worker-receipt:%'
  ORDER BY id DESC;
  ```
  - **0 rows** for today's `worker-receipt:...`.

### TC-11: Inside 16:30–17:59 local time — ONE consolidated English receipt for Ana

**Setup:** Shift `nodes.timezone` so Node #1 local time is between `16:30` and
`17:59` (e.g., `16:35`).

**Action:**

```bash
tick
```

**Expected:**

- Exactly **1** `outbound_intents` row for Ana:
  - `effect_key` =
    `worker-receipt:1:construction:member:<ANA_ID>:date:<YYYY-MM-DD>`
  - `purpose` = `'digest'`
  - `body` lists **both** tickets and total hours in one message:
    `Today (<YYYY-MM-DD>): #<id1> Westside 3.5h · #<id2> City Hall 2h (5.5h total). Reply "#<id1> change to 4h" if anything looks off.`

### TC-12: Bilingual Spanish daily receipt for Carlos

**Setup:** While still in the daytime before or during the receipt window:

```bash
hook "$CARLOS" "4 horas drywall en Westside" "SM-c-020"
tick
```

**Expected:**

- Carlos receives **1** `outbound_intents` row
  (`worker-receipt:1:construction:member:<CARLOS_ID>:date:<YYYY-MM-DD>`) in
  **Spanish**:
  `Resumen de hoy (<YYYY-MM-DD>): #<id> Westside 4h (4h en total). Responde "#<id> cambiar a 4h" si algo falta.`

### TC-13: Receipt deduplication across repeated ticks

**Action:** Run `tick` a second time 1 minute later (still inside
`16:30–17:59`).

**Expected:**

- `SELECT COUNT(*) FROM outbound_intents WHERE effect_key LIKE 'worker-receipt:1:construction:member:<ANA_ID>:date:%';`
  remains **`1`** (no duplicate receipt).

### TC-14: Quiet hours (`18:00–06:29`) suppresses worker receipt scrub

**Setup:** Shift `nodes.timezone` so Node #1 local time is `19:00` (quiet
hours), and log a fresh ticket for Mike Lead (`$MIKE`).

**Action:**

```bash
hook "$MIKE" "3 hours inspection prep on Westside" "SM-c-021"
tick
```

**Expected:**

- Inbound crew log still succeeds immediately (inbound work logs bypass quiet
  hours).
- `timesheet_hygiene.scrub` emits **0** `worker-receipt` intents for Mike during
  quiet hours.
- Restore `nodes.timezone = 'America/Los_Angeles'` afterward.

---

## 4. Process 3 — `blocker_mediation` (2-Way Foreman ↔ Crew Mediation & Digest)

**Goal:** Verify a foreman can reply naturally to an escalated blocker without
typing `ask <name> ...`, have the concierge relay the instruction straight back
to the blocked worker, keep explicit commands un-hijacked, and fold active
blockers into the single afternoon digest.

### TC-15: Natural foreman reply mediates directly to the blocked worker

**Precondition:** TC-06 and TC-07 have run so Westside has 1 active `blocked`
goal reported by Ana (`"still waiting on brackets"`).

**Action:**

```bash
hook "$FOREMAN" "Pick them up at Home Depot under PO #44" "SM-c-030"
```

**Expected:**

- Foreman's TwiML reply confirms mediation:
  `Passed your update to Ana Worker on Westside: "Pick them up at Home Depot under PO #44".`
- SQL check:
  ```sql
  SELECT effect_key, purpose, recipient_id, correlation_key, body, state
  FROM outbound_intents
  WHERE effect_key LIKE 'blocker-mediation:%'
  ORDER BY id DESC LIMIT 3;
  ```
  - 1 `interrupt_now` intent created with:
    - `recipient_id` = Ana's member ID
    - `purpose` = `'relay'`
    - `correlation_key` = `blocker:<goalId>:<revision>`
    - `body` =
      `Update from Sam (Westside — ...brackets...): Pick them up at Home Depot under PO #44`

### TC-16: Explicit commands & questions are NOT hijacked by `blocker_mediation`

**Precondition:** Westside goal is still `blocked`.

**Action:** Run each of the following as Sam Foreman:

```bash
hook "$FOREMAN" "status" "SM-c-031"
hook "$FOREMAN" "who worked on Westside today?" "SM-c-032"
hook "$FOREMAN" "ask Carlos if the trench is done" "SM-c-033"
hook "$FOREMAN" "2 hours site walk on Westside" "SM-c-034"
```

**Expected:**

- **None** of these produce a `blocker-mediation:...` intent.
- `"status"` and `"who worked on Westside today?"` route to Foreman Q&A /
  snapshot.
- `"ask Carlos ..."` routes to explicit relay dispatch (`coordination_jobs` /
  `coordination_deliveries`).
- `"2 hours site walk on Westside"` logs Sam's own working-foreman hours.

### TC-17: Disambiguation when TWO projects have active blockers

**Setup:** Create a second `blocked` goal on `City Hall` (e.g., Carlos reports
`"3 hours electrical on City Hall, waiting on panel delivery"` while Westside is
still blocked on brackets).

**Action A (ambiguous reply):**

```bash
hook "$FOREMAN" "Go ahead and order it" "SM-c-035"
```

**Expected A:**

- `blocker_mediation` does **not** guess between Westside and City Hall (**0**
  `blocker-mediation` intents created).

**Action B (project/keyword-scoped reply):**

```bash
hook "$FOREMAN" "City Hall panel delivery is approved for 2pm" "SM-c-036"
```

**Expected B:**

- Matches City Hall uniquely, replies
  `Passed your update to Carlos Rodriguez on City Hall: ...`, and enqueues 1
  `blocker-mediation` intent targeting Carlos.

### TC-18: Active blockers fold into Sam's single afternoon digest (`$0` extra messages)

**Setup:** With Westside still `blocked`, either:

- Shift `nodes.timezone` into the afternoon digest window (`16:00–17:59`),
  **OR**
- Trigger a due checkpoint at any daytime hour:
  ```sql
  UPDATE coordination_goals
  SET next_checkpoint_at = NOW() - INTERVAL '1 minute'
  WHERE id = <WESTSIDE_GOAL_ID>;
  ```

**Action:**

```bash
tick
```

**Expected:**

- SQL check:
  ```sql
  SELECT effect_key, recipient_id, purpose, body
  FROM outbound_intents
  WHERE purpose = 'digest' AND recipient_id = (SELECT id FROM members WHERE phone_number = '+15550000100')
  ORDER BY id DESC LIMIT 3;
  ```
  - Exactly **1** digest intent for Sam Foreman.
  - `body` includes the `Active blockers` section referencing Westside
    (`Westside (#<goalId>): ...brackets...`) inside the **same** portfolio
    digest message.

---

## 5. Attention Budget, Quiet Hours & Plugin Extensibility

### TC-19: Quiet-hours hold vs. daytime release (Policy Gate)

**Setup:** Shift `nodes.timezone` so Node #1 local time is `22:00` (quiet hours
`18:00–06:29`).

**Action:**

```bash
hook "$FOREMAN" "ask Carlos if drywall is finished" "SM-c-040"
```

**Expected:**

- Foreman reply indicates the ask is held/queued until `06:30`.
- SQL check:
  ```sql
  SELECT status, release_at, policy_reason
  FROM coordination_deliveries ORDER BY id DESC LIMIT 3;
  ```
  - Delivery row has `status = 'HELD'` and `release_at` set to next `06:30`
    local time.
- Restore `nodes.timezone = 'America/Los_Angeles'`.

### TC-20: Automated Mode A verification (coalescer + custom `ConciergeProcess` plugin)

Batch coalescing across multiple processes (`coalesceBatchedIntents`) and
registering a new business process plugin
(`registerPackProcess('construction', changeOrderProcess)`) run in-process with
zero external services:

```bash
npx vitest run tests/harness/concierge.test.ts
```

**Expected:** All 4 tests pass:

1. Multiple `nudge_batched` intents for the same recipient merge into **1**
   bulleted WhatsApp message.
2. Silent daytime intake → **0** messages at 4:00 PM → **1** consolidated
   receipt at 4:30 PM → **0** duplicates at 4:45 PM.
3. End-to-end 2-way blocker mediation + `Active blockers` inside Sam's single
   afternoon digest.
4. Custom `change_order_capture` plugin executes `silent_fix`, emits a batched
   nudge, and adds `Draft Change Orders` to Sam's single digest (`$0` extra
   messages).

---

## 6. Quick Cleanup / Reset Between Runs

```sql
-- Restore Node #1 timezone if shifted during §3–§5:
UPDATE nodes SET timezone = 'America/Los_Angeles' WHERE id = 1;

-- Inspect all concierge outbound intents created during testing:
SELECT id, effect_key, purpose, recipient_id, state, left(body, 90) AS body_preview, created_at
FROM outbound_intents
ORDER BY id DESC
LIMIT 20;
```
