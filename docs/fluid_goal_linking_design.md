# Jentyx Work — Fluid Goal Linking ("Digital Office Manager") Design

**Status:** Proposed (Ready for Implementation)  
**Companion Tracker:** [`docs/fluid_goal_linking_tracker.md`](./fluid_goal_linking_tracker.md)  
**Related Docs:** [`docs/coordinator_harness_design.md`](./coordinator_harness_design.md) · [`docs/ga_readiness_design.md`](./ga_readiness_design.md)

---

## 1. Product Philosophy: Zero Jira, Pure Office-Manager Glue

In SMB construction and field trades, neither the Boss nor the Crew wants task-management software:
- **The Boss** speaks in quick outcomes: *"At Westside, get the north trench dug and fix the back gate."*
- **The Crew** speaks in raw work updates (English, Spanish, voice notes, photos): *"4 horas excavando lado norte"*, *[photo] "2h back gate latches fine now"*, *"3h unloading lumber"*.
- **A sharp human Office Manager** sits in the middle with a notepad:
  1. Jots down the Boss's asks under each site.
  2. Reads incoming crew logs, checks off **Fix back gate** (attaching Carlos's 2h + photo as proof), notes **North trench** has 4h in motion, and logs Juan's 3h of *unloading lumber* for payroll as general/other site work.
  3. Never invents a match when a worker sends a bare `"4 hours"` with no context.
  4. Flags the Boss right away if someone hits a blocker (*"hit a water pipe, stopped"*) or if late afternoon arrives and an urgent today-ask still has zero activity.

### Why Current Goals Feel Disconnected Today
1. **Tickets (`buckets`) only link to `project_id`:** There is no `goal_id` on work logs in [`0001_domain.sql`](../db/migrations/0001_domain.sql), so hours, labor cost, and photos never roll up under what the Boss asked for.
2. **Rigid workflow templates reject normal asks:** [`plan.ts`](../src/services/foremanAgent/plan.ts) (`inferConstructionWorkflow`) only recognizes `collect_crew_hours` and narrow `inspection_readiness` regexes; normal asks (*"clear the loading dock"*) fall into `draft` and nag for an "observable milestone."
3. **Exact project-name substring matching:** [`goals.ts`](../src/services/foremanAgent/goals.ts) requires `"Westside Mall Expansion"` verbatim instead of fuzzy/Jev matching `"Westside"` or `"RV"`.
4. **Per-coordinator goal silos:** `coordination_goals` in [`0002_harness.sql`](../db/migrations/0002_harness.sql) keys goals by `coordinator_id`, whereas under Jentyx's flat SMB role model (`Office` / `Field Lead` / `Crew`), site asks belong to the **Site (`project_id`)** and must be visible to every Boss, Office Manager, and Field Lead in the company.

---

## 2. Non-Goals (Guardrails Against "Jira Creep")

- **Never block or delay crew hours logging** to ask which goal a ticket belongs to.
- **No goal IDs, hash codes, or dropdown pickers** pushed onto crew WhatsApp chats.
- **No multi-level task hierarchies**, sub-tasks, story points, or mandatory multi-person sign-off workflows.
- **No forced matches:** General site labor or extra GC requests naturally remain `goal_id = NULL` (*Other / Unplanned Site Work*), doubling as Change Order visibility.

---

## 3. End-to-End Architecture

```mermaid
flowchart LR
    subgraph Boss["Boss / Office / Field Lead"]
        B1["WhatsApp / Voice<br/>'At Westside, dig north trench & fix back gate'"]
        B2["Web AI Dispatcher or<br/>Crew Desk 1-line Quick Add"]
    end

    subgraph Store["Site-Scoped Goal Ledger"]
        SG[("site_goals<br/>(node_id, project_id)")]
        SGE[("site_goal_events<br/>(audit + UNDO trail)")]
    end

    subgraph Crew["Crew WhatsApp / SMS"]
        C1["Photo + Text / Voice<br/>'finished back gate, 2h'"]
    end

    subgraph Glue["Jentyx Semantic Glue"]
        EX["Ticket Extractor<br/>(buckets row committed)"]
        GL["goalLinker.ts<br/>Jev JSON pass + keyword fallback"]
    end

    subgraph Views["Boss & Office Visibility"]
        V1["Crew Desk & Site Activity<br/>✅ Fix back gate (2h · 1 photo)<br/>🔄 North trench (4h)"]
        V2["Work Logs Table & Edit Modal<br/>🎯 Fix back gate pill + 1-click override"]
        V3["Chat Q&A ('How's Westside?')<br/>Grouped by Boss Asks + Other Work"]
    end

    B1 --> SG
    B2 --> SG
    C1 --> EX --> GL
    SG --> GL
    GL -->|"link goal_id + status flip"| SG
    GL -->|"append event + prev snapshot"| SGE
    SG --> V1
    SG --> V2
    SG --> V3
```

---

## 4. Data Model (`db/migrations/0016_site_goals_and_ticket_linking.sql`)

Rather than breaking existing 7-column foreign keys on `coordination_goals` (preserving 100% compatibility with existing harness persistence tests), we introduce a clean relational **`site_goals`** ledger keyed at the `(node_id, project_id)` level, plus direct linking columns on `buckets`.

### 4.1 `site_goals` Table
```sql
CREATE TABLE IF NOT EXISTS site_goals (
    id serial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title text NOT NULL,
    status varchar(24) NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'in_progress', 'completed', 'blocked', 'cancelled')),
    horizon varchar(16) NOT NULL DEFAULT 'today'
        CHECK (horizon IN ('today', 'week', 'custom')),
    due_date date,
    blocker_note text,
    blocker_bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL,
    completed_at timestamptz,
    completed_by_bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL,
    created_by_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    created_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    source varchar(24) NOT NULL DEFAULT 'whatsapp', -- 'whatsapp' | 'sms' | 'web_chat' | 'web_ui'
    source_message_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS site_goals_active_lookup_idx
    ON site_goals (node_id, project_id, status, id);
```

### 4.2 `site_goal_events` Table (Multi-Goal Support + Lossless `UNDO`)
A single crew message can occasionally touch two asks (*"6h: finished the back gate and started digging the north trench"*). `site_goal_events` records every automated or manual transition with the previous goal state so `UNDO` on a ticket cleanly restores prior state:
```sql
CREATE TABLE IF NOT EXISTS site_goal_events (
    id serial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    goal_id integer NOT NULL REFERENCES site_goals(id) ON DELETE CASCADE,
    bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL,
    actor_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    event_type varchar(24) NOT NULL
        CHECK (event_type IN ('created', 'progress', 'completed', 'blocked', 'reopened', 'unlinked', 'cancelled', 'undone')),
    confidence numeric(4, 3),
    match_source varchar(16), -- 'ai' | 'heuristic' | 'manual'
    note text,
    prev_status varchar(24),
    prev_blocker_note text,
    prev_completed_at timestamptz,
    prev_completed_by_bucket_id integer,
    reverted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS site_goal_events_bucket_idx
    ON site_goal_events (bucket_id) WHERE bucket_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS site_goal_events_goal_idx
    ON site_goal_events (goal_id, created_at DESC);
```

### 4.3 `buckets` Columns
```sql
ALTER TABLE buckets
    ADD COLUMN IF NOT EXISTS goal_id integer REFERENCES site_goals(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS goal_signal varchar(24)
        CHECK (goal_signal IS NULL OR goal_signal IN ('progress', 'completed', 'blocked')),
    ADD COLUMN IF NOT EXISTS goal_match_confidence numeric(4, 3),
    ADD COLUMN IF NOT EXISTS goal_match_source varchar(16)
        CHECK (goal_match_source IS NULL OR goal_match_source IN ('ai', 'heuristic', 'manual'));

CREATE INDEX IF NOT EXISTS buckets_goal_id_idx
    ON buckets (node_id, goal_id) WHERE goal_id IS NOT NULL;
```

---

## 5. Boss / Office Goal Capture (Fluid Input)

### 5.1 Natural Chat Capture (WhatsApp, Voice Notes & Web AI Dispatcher)
Bosses and Field Leads should not have to memorize `"Today: ..."`. We accept:
1. **Explicit prefixes (existing):** `"Today: ..."`, `"This week: ..."`, `"Hoy: ..."`, `"Esta semana: ..."`.
2. **Natural directive speech (new via Tier-1 + Tier-2 LLM router / `qa.ts` actions):**
   - *"At Westside, get the north trench dug and fix the back gate"*
   - *"Goal for RV: finish framing upstairs by Friday"*
   - *"We need the loading dock cleared at Westside today"*
   - *"Mark back gate done"* / *"Back gate is done"* (fuzzy-matches goal title, not just `#ID`!)
   - *"Reopen north trench"* / *"Drop the back gate goal"*
3. **Compound Ask Splitting:**
   - When the Boss states 2–3 distinct deliverables in one sentence (*"get north trench dug and fix the back gate"*), Jev splits them into separate `site_goals` rows (`"Dig north trench"`, `"Fix back gate"`) on the target site so each tracks and completes independently.
4. **Fuzzy + Jev Site Resolution:**
   - Reuses the existing fuzzy + Jev project matcher so `"Westside"` resolves to `"Westside Mall Expansion"` and `"RV"` resolves to `"Project RV"` without asking the Boss to retype the full project name.
   - Only asks *"Which site?"* when the company has 2+ active sites, no site was mentioned, and there is no unambiguous recent site context in conversation memory.

### 5.2 Concise Boss Confirmation
- Single ask: `🎯 Noted for Westside Mall Expansion: "Fix back gate". I'll tie crew updates to it automatically.`
- Compound ask:
  ```text
  🎯 Tracking 2 asks on Westside Mall Expansion:
  • Dig north trench
  • Fix back gate
  I'll match incoming crew logs automatically.
  ```

---

## 6. Semantic Goal Linker (`src/services/goalLinker.ts`)

### 6.1 When It Runs
`linkBucketToSiteGoals()` runs right after a crew ticket (`bucket`) has a resolved `project_id` and work text/transcript/photo summary:
1. **On initial ticket commit** (`crew.ts` — whether committed immediately via MRU/named project, or right after the worker picks project `1` or confirms GPS picker).
2. **On detail append / voice follow-up / photo verification completion** (`crew.ts` / `media.ts`) — e.g., if a worker first sent `[photo] "4h"` (unmatched) and 30 seconds later sent `"finished fixing the back gate"`, the linker upgrades the ticket to match **Fix back gate** (`completed`)!
3. **Zero-overhead fast path:** If the site has **0 active goals** (`status IN ('open', 'in_progress', 'blocked')`), `linkBucketToSiteGoals()` returns immediately with **0 LLM calls and 0ms external latency**.

### 6.2 Matching Contract & "Office Manager Anti-Hallucination Rules"
We call Jev (`GENERAL_MODEL = openai/gpt-oss-20b` via `jevOpenRouter.ts`, recording usage in `usage_cost_events`) with a compact JSON prompt (~150 input tokens):

- **Inputs:**
  - `siteName`
  - `ticket`: `{ summary, rawText, transcript, photoSummary, hours }`
  - `openGoals`: `[{ id, title, status, blockerNote }]` (capped at 15 active site goals)
- **Structured JSON Output:**
  ```json
  {
    "matches": [
      {
        "goalId": 12,
        "signal": "completed",
        "confidence": 0.93,
        "blockerQuote": null,
        "reason": "Crew reported back gate is fixed and latches"
      }
    ]
  }
  ```
- **Strict Thresholds (Never Fake Certainty):**
  1. **Context-free guard:** If the cleaned text/transcript has no trade/task noun or verb beyond generic hours/time words (`"4 hours"`, `"worked 6h"`, `"today"`) and no descriptive photo summary, skip matching (`goal_id = null`).
  2. **`progress` threshold (`confidence >= 0.65`):** Links `buckets.goal_id = goalId`, `goal_signal = 'progress'`. If goal was `open`, flips goal to `in_progress`.
  3. **`completed` threshold (`confidence >= 0.78` + explicit completion cue):** Requires clear completion semantics in EN or ES (*finished, done, completed, wrapped up, fixed, installed all, listo, terminado, terminamos, ya quedó, completado*). Links ticket and flips goal to `completed` (`completed_at = now()`, `completed_by_bucket_id = bucket.id`). If confidence is `0.65–0.77` without a clear completion cue, downgrades safely to `progress`!
  4. **`blocked` threshold (`confidence >= 0.70` + blocker cue):** Requires impediment semantics (*stuck, waiting on, ran out of, missing material, hit pipe, failed inspection, no hay, falta, bloqueado, esperando*). Links ticket, flips goal to `blocked` with `blocker_note`, and emits a high-priority heads-up to Boss / Office.
  5. **Deterministic Heuristic Fallback:** When `OPENROUTER_API_KEY` is unset (unit tests / offline dev), a bilingual token-overlap + completion/blocker cue classifier runs deterministically so tests never depend on live network calls.

### 6.3 Crew Receipt Format (Zero Extra Messages)
No second message is sent. The single existing receipt simply includes a compact `🎯` tag when matched:
- Progress match: `Got it. 4h on ticket #42 · Westside Mall Expansion (🎯 Dig north trench). Reply UNDO to revert.`
- Completion match: `Got it. 2h on ticket #43 · Westside Mall Expansion (✅ Fix back gate). Reply UNDO to revert.`
- Unmatched (general work): `Got it. 3h on ticket #44 · Westside Mall Expansion. Reply UNDO to revert.` *(unchanged)*

### 6.4 Lossless `UNDO` Rollback
When a worker replies `UNDO` on ticket `#43`:
1. `revertGoalEventsForBucket(sql, bucketId)` looks up non-reverted rows in `site_goal_events WHERE bucket_id = #43`.
2. Restores each affected `site_goals` row to `(prev_status, prev_blocker_note, prev_completed_at, prev_completed_by_bucket_id)` (unless a newer event superseded it, in which case it recalculates from remaining active linked buckets).
3. Marks those `site_goal_events` rows `reverted_at = now()` and clears `buckets.goal_id / goal_signal`.

---

## 7. Surfaces: How Boss & Office Experience It

### 7.1 Chat Status & Q&A (`qa.ts` / `goals.ts` — *"How's Westside?"* / *"Goals"*)
Instead of a flat list of disconnected logs, status replies group naturally:
```text
📍 Westside Mall Expansion — Today
Asks:
• ✅ Fix back gate — Done (Carlos · 2h · #43: "back gate latches fine now")
• 🔄 Dig north trench — In progress (Miguel · 4h · #42: "excavando lado norte")
• ⚠️ Pour west pad — Blocked (Luis · 1h · #45: "waiting on rebar inspection")
Other site work:
• 3.0h across 1 log (Juan · #44: "unloading lumber")
```

### 7.2 Crew Desk (`CrewDesk.tsx` & `GET /api/crew/overview`)
Add an **"Active Site Asks"** panel right above/beside Recent Field Logs:
- **1-line Quick Add bar:** `[ Site dropdown ] [ What needs to get done? (e.g. Fix back gate) ] [ + Add Ask ]`
- **Live Goal Rows:**
  - Status icon (`⏳ Open`, `🔄 In Progress`, `✅ Completed`, `⚠️ Blocked`)
  - Site pill (`Westside Mall`) + Goal title
  - Live rollup badges: `6.0h logged` · `2 logs` · `3 photos` (clickable to filter Work Logs to that goal)
  - Blocker quote banner if `blocked`, or completion proof snippet if `completed`
  - 1-click Office override buttons: **Mark Done** / **Reopen** / **Archive (×)**

### 7.3 Site Activity & Reports (`ProjectCoordination.tsx` & `ProjectProgressReportView.tsx`)
- `GET /api/projects/:id/coordination` reads from `site_goals` (with rolled-up `totalHours`, `ticketCount`, `photoCount`, `latestSummary`, and linked `bucketIds`), plus any legacy `coordination_goals` rows.
- `ProjectProgressReportView.tsx` optionally highlights completed & active Site Asks at the top of the executive summary.

### 7.4 Work Logs (`Tickets.tsx`, `TicketDrawer.tsx`, `TicketDetail.tsx`, `EditModal.tsx`)
- **Work Logs Table (`Tickets.tsx`):** Shows a compact `🎯 Fix back gate` badge beneath or beside the summary when `bucket.goal_id` is present, plus a Goal filter (`All Work` / `Linked to Ask` / `Other / Unplanned Work` / specific goal).
- **Manual Office Override (`EditModal.tsx` & `PATCH /api/worklogs/:id`):** Adds a `Site Ask (Goal)` select dropdown (`None (General / Unplanned)` + open/recent goals for that ticket's site) so an Office Manager can link, re-link, or clear a ticket's goal in 2 seconds (`goal_match_source = 'manual'`).

---

## 8. Edge Cases & Safeguards

| Scenario | Behavior |
| :--- | :--- |
| Worker moves ticket `#42` from *Westside* to *Project RV* (voice/text/UI) | Existing goal link on *Westside* is cleanly reverted via `revertGoalEventsForBucket`, and `linkBucketToSiteGoals` re-runs against *Project RV*'s active goals. |
| Two crew members work on the same ask (*Miguel 4h* + *Carlos 3h* on *North trench*) | Both tickets link to *North trench*; goal shows `7.0h · 2 logs`. Goal stays `in_progress` until someone reports completion (or Office clicks Done). |
| Crew says *"almost done with north trench, 4h"* | Negation/partial qualifier (`almost`, `nearly`, `not quite`, `casi`, `falta poco`) keeps signal as `progress` — never prematurely marks `completed`! |
| Boss creates duplicate ask (*"Fix back gate"* twice) | Deduplicates case-insensitively against active (`open`/`in_progress`/`blocked`) goals on the same site instead of creating duplicates. |
| Old completed goals cluttering matcher | Auto-matcher only considers active goals (`open`, `in_progress`, `blocked`) + goals completed within the last 12 hours (so late same-day crew logs for a just-finished ask still attach their hours!). |
