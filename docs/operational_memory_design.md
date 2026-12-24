# Jentyx Field — Operational Memory & Living Site Plan Design

**Status:** Proposed (Design Review)  
**Companion Tracker:** [`operational_memory_tracker.md`](./operational_memory_tracker.md)  
**Proposed Migration:** `db/migrations/0018_operational_memory.sql`  
**Related Docs:** [`fluid_goal_linking_design.md`](./fluid_goal_linking_design.md) · [`tell_and_track_design.md`](./tell_and_track_design.md) · [`coordinator_harness_design.md`](./coordinator_harness_design.md) · [`harness_mental_model.md`](./harness_mental_model.md)

---

## 1. Product Vision & Design Philosophy

**The foreman should never have to consciously manage goals inside Jentyx.** They should simply talk about what they want accomplished — as if thinking aloud to a sharp, reliable assistant — while Jentyx silently maintains the underlying plan.

**Jentyx becomes the operational memory of the foreman.** The foreman can think aloud, change their mind, delegate, forget things, and pick up conversations days later. Jentyx keeps the plan coherent throughout.

### Core Principles

1. **Capture freely.** Accept fragmented thoughts, voice notes, mid-day pivots, and casual remarks without prescribed formats, goal IDs, or explicit creation commands.
2. **Structure silently.** Infer parent/child relationships, assignees, scope changes, and timelines internally behind the scenes.
3. **Clarify sparingly.** Interrupt only when ambiguity or conflicting instructions materially affect execution.
4. **Track continuously.** Reconcile incoming crew updates, photos, blockers, and foreman changes against outstanding commitments across days and weeks.
5. **Act with appropriate authority.** Distinguish recording a thought from authorizing an outbound crew assignment or schedule change.
6. **Remember revisions.** Preserve previous commitments, revised deadlines, and *why* they changed.

### Horizon Unification

Jentyx eliminates any requirement to classify work as a "daily goal," "weekly goal," or "monthly goal." Those are simply **different time horizons of the same underlying work item**, derived from its target date or target window (`target_date`, `target_window_start`, `target_window_end`).

### Free-Flowing Goal Capture

Voice notes and texts arriving across days with zero special syntax:

| When | Foreman says | Jentyx understands |
|---|---|---|
| Monday | "We need to finish Hillsdale electrical by month-end." | Monthly objective (window ending last day of month) |
| Tuesday | "Let's get the second floor done this week." | Intermediate milestone linked under Hillsdale electrical |
| Wednesday | "Carlos should finish the rough-in today." | Daily assignment linked under second-floor electrical |
| Wednesday noon | "Actually, have Carlos help David after lunch." | Assignment adjustment + revision note preserving history |
| Thursday | "GC wants another 12 outlets." | Additional scope flagged as a potential change order |
| Friday | "We need to push the second floor to next Tuesday." | Revised milestone deadline with revision history and schedule impact |

No goal IDs. No mandatory hierarchy. No explicit goal creation commands.

---

## 2. Gap Analysis (Current System vs. Operational Memory)

The existing codebase already has strong building blocks (`site_goals`, `site_goal_events`, Tell & Track, and the Harness scheduler). Operational Memory extends them instead of rewriting them:

| Capability | Today (Implemented) | Target (Operational Memory) |
|---|---|---|
| **Goal capture** | Explicit prefixes (`Today: ...`, `Goal: ...`) or narrow `At <site>, <verb>...` patterns in [`parseGoalCommand`](../src/services/foremanAgent/goals.ts) | Free-flowing ambient capture for thoughts, milestones, pivots, deadlines, scope additions, and follow-ups |
| **Data model** | Flat `site_goals` rows in [`0016_site_goals_and_ticket_linking.sql`](../db/migrations/0016_site_goals_and_ticket_linking.sql) with no parent link, assignee, commitment state, or revision history | Living Site Graph: optional `parent_goal_id`, `assigned_member_id`, `commitment_state`, `scope_kind`, `risk_level`, `is_provisional`, unified target dates/windows |
| **Time horizons** | Rigid enum `horizon IN ('today', 'week', 'custom')` | Unified work item with flexible `target_date` / `target_window_*` / `target_label`; existing `horizon` retained only as a derived compatibility field |
| **Correlation** | Single-turn matching of crew tickets against active `site_goals` in [`goalLinker.ts`](../src/services/goalLinker.ts) | Multi-day correlation across foreman thoughts, revisions, assignments, crew tickets, and blockers |
| **Revision memory** | `site_goal_events` tracks status flips and `UNDO` snapshots | Append-only `site_goal_revisions` tracks deadline shifts, reassignments, parent links, merges, and *why* each changed |
| **Dispatch authority** | [`tellPlan.ts`](../src/services/foremanAgent/tellPlan.ts) / [`tellExecutor.ts`](../src/services/foremanAgent/tellExecutor.ts) executes explicit `"Tell Carlos..."` instructions immediately | Keeps immediate execution for explicit dispatches; adds confirm-before-send (*"Want me to tell Carlos?"*) for ambient thoughts |
| **Proactive follow-ups** | One-shot check-ins in `goals.ts` tied to explicit `collect_crew_hours` / inspection workflows | General `site_followups` queue (*"check on Carlos after lunch"*, *"confirm panel delivery tomorrow morning"*) routed through the Harness scheduler |
| **End-of-day recap** | Flat Q&A status summary grouped by site in [`qa.ts`](../src/services/foremanAgent/qa.ts) | Intelligent site recap with completed work, blockers, pending CO scope, rolled-up milestone risk, and actionable tomorrow plan |
| **Timezones & multi-TZ scheduling** | `nodes.timezone` defaults to `'UTC'` with no signup/UI capture and no per-site or per-foreman override; tick loops all enabled nodes | Browser IANA auto-capture at signup, optional site/foreman overrides, and indexed UTC `next_recap_at` / `due_at` cron queue (`O(due recipients)`) |

---

## 3. Data Model — The Living Plan Graph & Revision Ledger

### 3.1 Living Plan Graph (Hillsdale Example)

Internally, Jentyx continuously maintains this graph — the foreman never creates or edits nodes manually:

```mermaid
flowchart TD
    A["Hillsdale Mall"] --> B["Complete electrical by month-end"]
    B --> C["Second floor electrical"]
    B --> D["Third floor electrical"]
    C --> E["Rough-in — Carlos"]
    C --> F["Panel installation — David"]
    C --> G["12 additional outlets"]
    E --> H["Completed"]
    F --> I["Awaiting delivery"]
    G --> J["Potential change order"]
```

### 3.2 System Architecture

```mermaid
flowchart LR
    subgraph Input["Natural Field Input"]
        I1["Foreman Voice / WhatsApp / Web Chat"]
        I2["Crew Tickets, Photos & Voice Notes"]
    end

    subgraph Route["Routing & Correlation"]
        T1["Stage A: Deterministic Fast Lane<br/>(Explicit Tell & Track, Crew Logs, UNDO, Safety)"]
        T2["Stage B: Ambient Correlator<br/>(Structured Patch over Working Site Graph)"]
    end

    subgraph Memory["Operational Memory Store"]
        G1[("site_goals<br/>(Living Plan Graph)")]
        G2[("site_goal_revisions<br/>(History & Why)")]
        G3[("site_followups<br/>(Scheduled Check-Ins)")]
        G4[("site_goal_events<br/>(Ticket Links & UNDO)")]
    end

    subgraph Act["Execution & Visibility"]
        A1["tellExecutor.ts<br/>(Outbound Crew Relays & Policy)"]
        A2["Harness Scheduler<br/>(Due Follow-Ups & Quiet Hours)"]
        A3["EOD Recap & Tomorrow Planner"]
        A4["Crew Desk & Site Coordination UI"]
    end

    I1 --> T1
    I1 --> T2
    I2 --> T1
    T1 -->|"Explicit dispatches"| A1
    T1 -->|"Crew evidence"| G4
    T2 -->|"Auto-apply internal patches"| G1
    T2 -->|"Record changes"| G2
    T2 -->|"Propose outreach"| A1
    T2 -->|"Schedule reminders"| G3
    G3 --> A2 --> A1
    G1 --> A3
    G2 --> A3
    G4 --> A3
    G1 --> A4
    G2 --> A4
    G3 --> A4
```

### 3.3 Proposed Schema Evolution (`db/migrations/0018_operational_memory.sql`)

All changes are additive and preserve full backward compatibility with existing `site_goals`, `site_goal_events`, `buckets.goal_id`, and Harness persistence tables.

#### A. Extending `site_goals`

```sql
ALTER TABLE site_goals
    ADD COLUMN IF NOT EXISTS parent_goal_id integer REFERENCES site_goals(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS commitment_state varchar(20) NOT NULL DEFAULT 'planned'
        CHECK (commitment_state IN ('thought', 'planned', 'committed', 'provisional')),
    ADD COLUMN IF NOT EXISTS target_date date,
    ADD COLUMN IF NOT EXISTS target_window_start date,
    ADD COLUMN IF NOT EXISTS target_window_end date,
    ADD COLUMN IF NOT EXISTS target_label varchar(64),
    ADD COLUMN IF NOT EXISTS assigned_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS scope_kind varchar(28) NOT NULL DEFAULT 'planned'
        CHECK (scope_kind IN ('planned', 'change_order_candidate', 'approved_change')),
    ADD COLUMN IF NOT EXISTS is_provisional boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS risk_level varchar(16) NOT NULL DEFAULT 'none'
        CHECK (risk_level IN ('none', 'at_risk', 'blocked')),
    ADD COLUMN IF NOT EXISTS risk_reason text,
    ADD COLUMN IF NOT EXISTS last_activity_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS site_goals_parent_idx
    ON site_goals (node_id, parent_goal_id) WHERE parent_goal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS site_goals_target_idx
    ON site_goals (node_id, project_id, target_date) WHERE status IN ('open', 'in_progress', 'blocked');

CREATE INDEX IF NOT EXISTS site_goals_assignee_idx
    ON site_goals (node_id, assigned_member_id) WHERE assigned_member_id IS NOT NULL;
```

Notes:
- **Existing `status`** (`open`, `in_progress`, `completed`, `blocked`, `cancelled`) continues to represent execution lifecycle.
- **Existing `horizon`** stays populated (derived from target window length) for backward compatibility with existing API consumers until deprecated.
- **Prevent cycles:** Application logic enforces that `parent_goal_id` cannot reference itself or any descendant and caps graph depth at 4 levels (Site Objective -> Phase/Area Milestone -> Task -> Sub-detail).

#### B. `site_goal_revisions` (Append-Only History & Rationale)

Preserves prior commitments and *why* they changed so Jentyx can answer *"When did we push second floor?"* or explain schedule drift in the EOD recap:

```sql
CREATE TABLE IF NOT EXISTS site_goal_revisions (
    id bigserial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    goal_id integer NOT NULL REFERENCES site_goals(id) ON DELETE CASCADE,
    field_changed varchar(40) NOT NULL, -- 'target_date' | 'target_window' | 'assigned_member_id' | 'parent_goal_id' | 'commitment_state' | 'scope_kind' | 'status' | 'merged_into' | 'title'
    old_value jsonb,
    new_value jsonb,
    reason text,
    source_message_id text,
    source_excerpt text,
    actor_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS site_goal_revisions_goal_idx
    ON site_goal_revisions (goal_id, created_at DESC);

ALTER TABLE site_goal_revisions ENABLE ROW LEVEL SECURITY;
```

#### C. `site_followups` (Scheduled Check-Ins & Reminders)

Captures time-delayed operational commitments (*"check on Carlos after lunch"*, *"confirm panel delivery tomorrow morning"*):

```sql
CREATE TABLE IF NOT EXISTS site_followups (
    id serial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    goal_id integer REFERENCES site_goals(id) ON DELETE CASCADE,
    requested_by_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    requested_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    target_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    action_kind varchar(24) NOT NULL
        CHECK (action_kind IN ('check_worker', 'remind_foreman', 'confirm_delivery', 'ask_status')),
    prompt_text text NOT NULL,
    due_at timestamptz NOT NULL,
    status varchar(16) NOT NULL DEFAULT 'scheduled'
        CHECK (status IN ('scheduled', 'sent', 'completed', 'cancelled', 'held')),
    source_message_id text,
    executed_at timestamptz,
    outcome_note text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS site_followups_due_idx
    ON site_followups (status, due_at) WHERE status = 'scheduled';

ALTER TABLE site_followups ENABLE ROW LEVEL SECURITY;
```

#### D. Timezone & EOD Recap Schedule Columns

All scheduled triggers store **precomputed UTC `timestamptz` timestamps** alongside **IANA timezone names** (never fixed UTC offsets) so DST adjusts automatically and cron queries run in `O(due recipients)`:

```sql
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS timezone varchar(64); -- nullable site override (auto-derivable from geofence lat/lng)

ALTER TABLE members
    ADD COLUMN IF NOT EXISTS timezone varchar(64), -- nullable per-foreman override
    ADD COLUMN IF NOT EXISTS recap_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS recap_time_local varchar(5) NOT NULL DEFAULT '17:00', -- HH:MM in effective timezone
    ADD COLUMN IF NOT EXISTS next_recap_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_recap_local_date varchar(10); -- YYYY-MM-DD idempotency guard

CREATE INDEX IF NOT EXISTS members_due_recap_idx
    ON members (next_recap_at)
    WHERE recap_enabled = true AND status = 'active' AND next_recap_at IS NOT NULL;

ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS next_carryover_at timestamptz; -- per-company local-morning unfinished-work sweep
```

### 3.4 Epistemic State Model (Intentions vs. Commitments vs. Accomplishments)

Jentyx must never conflate a passing remark with a confirmed field result:

| Layer | Stored Representation | How It Enters | Outbound Side Effects |
|---|---|---|---|
| **Intention / Thought** | `commitment_state = 'thought'` | *"We should probably look at panel location next week."* | Saved silently. Never texts crew. |
| **Provisional Link** | `commitment_state = 'provisional'`, `is_provisional = true` | *"Need to finish the lighting"* when two sites/floors plausibly match | Kept linked provisionally; surfaced for clarification only if execution depends on it. |
| **Plan / Commitment** | `commitment_state = 'planned'` or `'committed'` | *"Let's get the second floor done this week"* / *"Carlos should finish the rough-in today"* (and `'committed'` once authorized/relayed) | Tracked against deadlines and crew activity; eligible for risk rollups and carry-forward. |
| **Confirmed Accomplishment** | `status = 'completed'` + evidence link (`completed_by_bucket_id` or `site_goal_events` with ticket/photo) | Crew ticket/photo linked by [`goalLinker.ts`](../src/services/goalLinker.ts), or explicit foreman confirmation (*"Rough-in is done"*) | Distinguished in recaps: **evidence-verified** (worker ticket/photo) vs. **verbally marked done**. |

---

## 4. The Intelligent Correlation Engine

### 4.1 Hybrid Two-Stage Pipeline

To stay fast, predictable, and cost-efficient, incoming messages flow through two clean stages:

- **Stage A — Deterministic Fast Lane (existing):** Handles authentication, safety refusals, explicit `UNDO`, pending confirmation replies (*"Yes"*, *"1"*, *"0"*), crew work logs/photos, and explicit multi-clause Tell & Track commands (`"Tell Carlos to..."`).
- **Stage B — Ambient Correlator (`src/services/operationalMemory/correlator.ts`):** Runs when a foreman/office message expresses operational intent, plans, pivots, deadlines, scope changes, blockers, or questions without matching a strict command. It receives a compact **Working Site Graph** and returns a validated **Correlation Patch** (strict JSON schema).

#### Compact Working Site Graph Input (Token-Bounded)
- Active projects (`id`, `name`, aliases) and the foreman's current active project from session memory.
- Up to **30 most-relevant active items** (`id`, `title`, `parent_goal_id`, `status`, `commitment_state`, `target_date`/`target_label`, `assigned_member_id`, `scope_kind`, `risk_level`).
- Last **10 `site_goal_revisions`** and open **`site_followups`** for context on recent pivots.
- Company active crew roster (`id`, `firstName`, `fullName`).
- Recent conversation turns bounded by the existing `chat_context_messages` dial.
- Company-local current timestamp & timezone (`zonedDayBounds`).

#### Structured Correlation Patch Operations
Every LLM proposal is validated deterministically (valid IDs, active tenant scope, no cycles, valid dates, valid crew IDs) before applying:
1. `create_item` — Create a new node in `site_goals` (with optional `parent_goal_id`, `target_*`, `assigned_member_id`, `commitment_state`, `scope_kind`).
2. `link_parent` — Attach an existing item beneath a broader milestone.
3. `merge_duplicate` — Acknowledge/merge a repeated objective rather than creating a duplicate card.
4. `revise_deadline` — Update `target_date` / `target_window_*` / `target_label` and append a `site_goal_revisions` entry with the prior value and reason.
5. `reassign_worker` — Update `assigned_member_id` (or attach a secondary helper note) and log a revision.
6. `flag_scope_change` — Mark an item `scope_kind = 'change_order_candidate'` (never silently blends extra GC work into baseline scope).
7. `record_blocker` — Set `status = 'blocked'` + `blocker_note`, propagate `risk_level = 'at_risk'` to ancestor milestones with `risk_reason`.
8. `schedule_followup` — Insert a `site_followups` entry (e.g., `"after lunch"` -> `13:30` company local time, `"first thing tomorrow"` -> next workday `07:30` local time).
9. `propose_outreach` — Store a pending draft action in `ActorSession` so Jentyx can ask *"Want me to tell Carlos?"* without texting prematurely.
10. `ask_clarification` — Store a concise question in `ActorSession` only when an instruction conflicts materially with an existing commitment.

### 4.2 Correlation Behavior Matrix

| Incoming information | Agent behavior |
|---|---|
| **New objective** | Create item silently with inferred site, target window, and `commitment_state`; link under any clear active parent. |
| **Related objective** | Link to existing work via `parent_goal_id` (e.g., "second floor" -> "Hillsdale electrical"). |
| **Repeated objective** | Merge or acknowledge existing item (`"Already tracking rough-in for Hillsdale."`) — never create duplicates. |
| **Changed deadline** | Update target date/window, write `site_goal_revisions` row preserving prior date and stated reason, and flag downstream/ancestor impact. |
| **Conflicting instructions** | Ask one brief clarification (e.g., *"Carlos is on rough-in — move him off it after lunch, or finish rough-in first?"*). |
| **Crew progress** | Associate incoming tickets/photos via [`goalLinker.ts`](../src/services/goalLinker.ts); refresh `last_activity_at`; promote `status` (`open` -> `in_progress` -> `completed`). |
| **Blocker** | Mark item `blocked`, roll up `risk_level = 'at_risk'` to parent milestone(s), and queue/propose follow-up with the responsible person or foreman. |
| **Unfinished work** | Nightly sweep keeps overdue incomplete items active (`status IN ('open', 'in_progress', 'blocked')`), carries them into tomorrow's briefing, and flags slipped deadlines. |
| **Ambiguous relationship** | Keep item with `is_provisional = true` / `commitment_state = 'provisional'` rather than guessing wrong or nagging immediately. |

### 4.3 Authority & Confirmation Matrix

| Action Class | Policy | Example |
|---|---|---|
| **Internal plan writes** | **Auto-apply silently** (reversible via `UNDO` / revisions) | Saving objectives, linking parents, shifting dates, tagging potential CO scope |
| **Explicit dispatch** (`"Tell Carlos..."`, `"Dile a Ana..."`) | **Execute immediately** via [`tellExecutor.ts`](../src/services/foremanAgent/tellExecutor.ts) | Single receipt showing saved ask + delivery outcome |
| **Ambient assignment** (`"Carlos should finish rough-in today"`) | **Save internally, offer outreach** | *"Added to Hillsdale's second-floor work. Want me to tell Carlos?"* |
| **Follow-up scheduling** (explicit *"check on him after lunch"*) | **Schedule immediately** in `site_followups` | *"Will do — I'll check on Carlos around 1:30 PM."* |
| **Material conflict** (mutually exclusive instructions or ambiguous worker/site) | **Clarify sparingly** (1 short question) | *"Move Carlos off the rough-in after lunch, or only after he wraps it?"* |
| **EOD / destructive / scope approval actions** | **Always confirm before acting** | Approving a Change Order, cancelling a milestone, or executing tomorrow's proposed coordination plan |

---

## 5. Natural Multi-Day Conversation Walkthrough

This traces the exact user experience over five days at **Hillsdale Mall**, showing what Jose sees versus what Jentyx silently maintains:

1. **Monday**
   - **Jose:** *"Need to finish all electrical at Hillsdale this month. Let's focus on the second floor this week."*
   - **Jentyx:** *"Got it. Hillsdale electrical by month-end, second floor this week."*
   - *Internal:* Creates `#101 Complete electrical` (`target_window_end: month-end`, `planned`) and child `#102 Second floor electrical` (`parent_goal_id: 101`, `target_window_end: Friday`, `planned`). Sets active site = Hillsdale in session.

2. **Wednesday morning (two days later)**
   - **Jose:** *"Carlos needs to finish the rough-in today."*
   - **Jentyx:** *"Added to Hillsdale's second-floor work. Want me to tell Carlos?"*
   - *Internal:* Resolves site from session context (still Hillsdale), links `#103 Rough-in` under `#102` with `assigned_member_id: Carlos`, `target_date: today`, `commitment_state: planned`. Stores pending outreach proposal in `ActorSession`.

3. **Wednesday morning (follow-up reply)**
   - **Jose:** *"Yes, and check on him after lunch."*
   - **Jentyx:** *"Will do."*
   - *Internal:* Claims pending outreach proposal -> promotes `#103` to `committed` -> sends relay to Carlos through `tellExecutor.ts` -> creates `site_followups` row (`action_kind: check_worker`, `target_member_id: Carlos`, `due_at: 13:30 local`).

4. **Wednesday noon (pivot)**
   - **Jose:** *"Actually, have Carlos help David after lunch."*
   - **Jentyx:** *"Got it. Did Carlos finish the rough-in, or should he pick it back up tomorrow?"* *(Brief clarification only because the instruction changes Carlos's active commitment.)*
   - *Internal:* Records proposed reassignment linked to David's active item (`#104 Panel installation`), updates pending afternoon check-in to match, and logs the pivot in `site_goal_revisions` once confirmed.

5. **Thursday (extra scope)**
   - **Jose:** *"GC wants another 12 outlets."*
   - **Jentyx:** *"Noted under Hillsdale as extra scope (potential change order). Want me to flag it for the office?"*
   - *Internal:* Creates `#105 12 additional outlets` (`parent_goal_id: 102`, `scope_kind: change_order_candidate`, `commitment_state: thought`).

6. **Friday (deadline shift)**
   - **Jose:** *"We need to push the second floor to next Tuesday."*
   - **Jentyx:** *"Updated — second floor moved from Friday to next Tuesday. Hillsdale's month-end electrical target is still intact."*
   - *Internal:* Updates `#102.target_window_end` -> next Tuesday, appends `site_goal_revisions` (`field_changed: 'target_window'`, `old_value: Friday`, `new_value: Tuesday`), and recomputes parent `#101` schedule health.

### Multi-Day Context & Coreference Rules
- Store `activeSiteId` and `activeGoalIds` on `ActorSession` (persisted in Postgres, not volatile memory) alongside the configurable `chat_context_messages` dial.
- If a message omits the site name:
  - Reuse the active site if there is a clear recent match or a uniquely matching active work item (e.g., *"the rough-in"* matches only `#103` at Hillsdale).
  - If multiple sites have similarly named active items, keep `is_provisional = true` or ask a single short disambiguation question — never silently write to the wrong site.

---

## 6. Intelligent End-of-Day Recap & Tomorrow Coordination

### Target Recap Format

> **Hillsdale | Thursday recap**
>
> ✅ Carlos completed the rough-in.  
> ⚠️ Panel installation awaiting delivery.  
> 📋 12 additional outlets awaiting approval.
>
> **This week's objective**
>
> Second-floor completion is at risk. Panel delivery is still unconfirmed.
>
> **Tomorrow**
>
> I suggest confirming delivery first thing and moving Carlos to the third floor if the panel is delayed.
>
> Want me to coordinate this?

### How Recap Generation Works (`src/services/operationalMemory/recap.ts`)

1. **Aggregate per active site** (deterministic SQL rollup first — zero hallucinated statuses or hours):
   - **Completed today:** items transitioned to `completed` today, noting linked ticket/photo proof vs. verbal close.
   - **Blocked / Waiting:** items with `status = 'blocked'` + `blocker_note` + age of blocker.
   - **Pending scope / Change Order candidates:** items with `scope_kind = 'change_order_candidate'`.
   - **At-risk milestones:** any parent milestone (`target_window_end` within 7 days) that has a `blocked` child or an overdue incomplete child.
   - **Available crew / carryover:** unfinished items from today plus workers whose assigned task finished (e.g., Carlos finished rough-in -> available for third floor).
2. **Synthesize concise narrative + Tomorrow proposal** (one structured LLM pass over the deterministic rollup):
   - Generates the plain-English summary and up to **2 concrete next-day actions** (e.g., morning delivery check-in + reassignment contingent on delay).
   - Stores the proposed action bundle as a pending `ActorSession` confirmation (`proposedActions[]`).
3. **One-reply coordination:**
   - If Jose replies *"Yes"* / *"Go ahead"*, the bundle routes straight into [`tellExecutor.ts`](../src/services/foremanAgent/tellExecutor.ts) and `site_followups` — respecting quiet hours, company authorization, and relay rate limits.
   - If Jose replies *"Just confirm delivery, hold off on Carlos"*, the correlator trims the proposal and executes only the approved piece.

### 6.2 Timezone Capture, Resolution & Efficient Multi-Timezone Cron Architecture

#### Effective Timezone Resolution
Every recap, deadline, `"after lunch"` follow-up, and quiet-hours check resolves using a single deterministic fallback chain with **IANA timezone identifiers** (e.g., `America/Los_Angeles`, `America/Chicago`, `America/New_York`) so Daylight Saving Time transitions are handled automatically:

```text
Effective Timezone = COALESCE(member.timezone, project.timezone, node.timezone, 'UTC')
```

#### Zero-Friction Capture
1. **Company default (`nodes.timezone`):** Silently detect `Intl.DateTimeFormat().resolvedOptions().timeZone` from the browser on `/signup` (and backfill on first web login if `nodes.timezone === 'UTC'`). Keep an editable timezone selector in Company/Node settings as a fallback.
2. **Optional site override (`projects.timezone`):** Nullable override for contractors working across states. Can be auto-derived when a site's GPS geofence (`latitude`/`longitude`) is saved.
3. **Optional per-foreman override & recap time (`members.timezone`, `recap_time_local`):** Adjustable naturally in WhatsApp with zero settings screens (e.g., *"Send my recap at 6 PM"*, *"I'm on Mountain time this week"*), immediately recomputing `members.next_recap_at`.
4. **Never guess from phone area codes:** Mobile numbers frequently retain out-of-state area codes; always prefer browser IANA detection, site geofence, or explicit user preference.

#### Efficient Multi-Timezone Cron Execution (Precomputed UTC Queue)
Rather than scanning every tenant and converting local times on every hourly tick, each scheduled row stores its next due UTC timestamp (`members.next_recap_at`, `site_followups.due_at`, `nodes.next_carryover_at`). A single UTC cron trigger processes **only due recipients**:

- **Cadence choice:**
  - Piggyback on the existing `*/5 * * * *` `/api/internal/harness/tick` cron in [`vercel.json`](../vercel.json) so both exact `:00` recaps, `:30` / `:45` timezones (e.g., `Asia/Kolkata`, `America/St_Johns`), custom recap times (`17:30`), and `"after lunch"` follow-ups fire promptly.
  - If recaps are restricted to whole-hour local times, a dedicated `0 * * * *` hourly cron works identically with the exact same indexed query.
- **Query (`O(due recipients)` via partial index):**

```sql
SELECT id, company_id, timezone, recap_time_local, last_recap_local_date
FROM members
WHERE recap_enabled = true
  AND status = 'active'
  AND next_recap_at <= NOW()
ORDER BY next_recap_at ASC
LIMIT 50
FOR UPDATE SKIP LOCKED;
```

- **Operational properties:**
  - **Near-zero idle cost:** Overnight ticks return `0` rows from `members_due_recap_idx` in under 1 ms with zero LLM calls.
  - **Idempotency & DST safety:** Guard with `last_recap_local_date !== todayLocalDate` before sending, stamp `last_recap_local_date = todayLocalDate`, and recompute `next_recap_at` for the next workday in the foreman's IANA timezone (DST-safe).
  - **Burst protection:** Bounded batch size (`LIMIT 50`) plus `FOR UPDATE SKIP LOCKED` prevents Vercel serverless timeouts and duplicate sends when many foremen hit 5:00 PM simultaneously in a major timezone (e.g., `America/New_York`). Remaining due rows drain automatically on the next tick.
  - **Quiet-activity skip:** If a foreman has zero site activity and zero open/at-risk asks for the day, skip sending noise while still advancing `next_recap_at`.

---

## 7. Web UI Visibility (Living Plan Without Jira Creep)

The UI reflects the silent hierarchy automatically while requiring zero manual planning work:

- **Crew Desk ([`CrewDesk.tsx`](../frontend/src/pages/CrewDesk.tsx)):**
  - Group active site asks in clean collapsible rows (milestone header with rolled-up status chip, nested assignments showing worker initials + target label).
  - Visual badges for **`At risk`**, **`Blocked`**, **`Potential CO`**, and **`Provisional`** (distinct from solid committed work).
  - Keep the existing 1-line quick-add input for Office Managers who prefer typing directly.
- **Site Coordination View ([`ProjectCoordination.tsx`](../frontend/src/pages/ProjectCoordination.tsx)):**
  - Show the full Living Plan tree (parent milestones, child work items, linked tickets/photos/hours, and scheduled `site_followups`).
  - Provide a lightweight **History / Revisions** drawer on any item displaying `site_goal_revisions` entries (e.g., *"Deadline moved Fri → Tue · Jose · 'push second floor to next Tuesday'"*).
  - Allow one-click overrides (mark done, approve CO scope, reassign worker, cancel scheduled follow-up) without mandatory forms.

---

## 8. Guardrails, Invariants & Cost Controls

1. **Payroll isolation:** Foreman thoughts, assignments, milestones, and follow-ups **never** create `buckets` rows or billable hours. Only crew work logs create payroll entries.
2. **Full reversibility:** Every automated graph mutation writes a `site_goal_revisions` row (or `site_goal_events` snapshot). Replying `UNDO` restores the prior state cleanly.
3. **No silent spamming:** Ambient thoughts never send outbound crew messages without explicit dispatch phrasing or confirmation (*"Want me to tell Carlos?"*).
4. **Harness delivery safeguards:** All outbound assignments and due `site_followups` execute through `tellExecutor.ts` and the Harness scheduler — enforcing quiet hours, active membership checks, open-relay limits, and localized EN/ES formatting.
5. **No hallucinated completion:** A sent relay or overdue deadline never marks a task `completed`. Only linked crew evidence or an explicit foreman close does.
6. **Token & cost discipline:**
   - Fast deterministic skip gate avoids LLM calls for bare greetings, numeric menu choices, and standard crew hour logs.
   - Working Site Graph is hard-capped at 30 active items per site to bound prompt cost.
   - All LLM calls run inside `runWithCostContext` so usage rolls up cleanly under existing Usage & Costs analytics.

---

## 9. Phased Rollout Plan & Evaluation Strategy

### Phases

| Phase | Scope | Key Deliverables |
|---|---|---|
| **Phase 1 — Schema & Ambient Capture** | Extend data model without changing crew behavior | `0018_operational_memory.sql`, `site_goal_revisions`, `site_followups`, browser IANA timezone capture on `/signup` & Node settings, unified target date/window helpers in [`siteGoals.ts`](../src/services/siteGoals.ts) |
| **Phase 2 — Correlation Engine & Authority Bridge** | Natural multi-day goal capture, parent linking, revisions, CO flagging, confirm-before-send | `src/services/operationalMemory/correlator.ts`, deterministic patch validator, natural chat overrides for recap time/timezone, pending outreach confirmation wired into [`handle.ts`](../src/services/foremanAgent/handle.ts) and `tellExecutor.ts` |
| **Phase 3 — Scheduled Follow-Ups & Carryover** | Time-delayed check-ins and automatic unfinished-work carryover | Indexed `due_at` / `next_carryover_at` tick worker (`FOR UPDATE SKIP LOCKED LIMIT 50`) processing due `site_followups`, local-morning overdue rollup & parent-milestone `risk_level` propagation |
| **Phase 4 — Intelligent EOD Recap & Living Plan UI** | Actionable site recaps and silent hierarchy views | `src/services/operationalMemory/recap.ts`, precomputed UTC `next_recap_at` cron worker (`O(due recipients)`), one-reply tomorrow coordination, updated [`CrewDesk.tsx`](../frontend/src/pages/CrewDesk.tsx) and [`ProjectCoordination.tsx`](../frontend/src/pages/ProjectCoordination.tsx) |

### Evaluation Strategy

- **Unit & Patch-Validator Tests:** Verify cycle rejection, duplicate merging, horizon-to-target-date normalization, epistemic state transitions (`thought` -> `planned` -> `committed` -> `completed`), and `risk_level` propagation from blocked child to parent milestone.
- **9-Case Correlation Fixture Suite:** Replay deterministic test utterances covering every row in the Section 4.2 Correlation Behavior Matrix (EN + ES + Spanglish).
- **Multi-Day Hillsdale E2E Replay:** Automated Postgres integration test replaying Monday through Friday of Section 5 (plus Thursday's EOD recap and `"Yes"` coordination reply), asserting graph structure, revision trail, zero stray crew messages before confirmation, and zero fabricated labor hours.
