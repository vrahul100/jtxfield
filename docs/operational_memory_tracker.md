# Jentyx Work — Operational Memory & Living Site Plan Execution Tracker

Tracks end-to-end implementation of **Operational Memory & Living Site Plan** specified in [`docs/operational_memory_design.md`](./operational_memory_design.md).

---

## Master Summary

| ID | Work Package | Title | Priority | Status | Target Files |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `OM-01` | WP-1 | DB Migration `0018_operational_memory.sql` (Living Plan graph columns, `site_goal_revisions`, `site_followups`, multi-TZ recap & carryover schedule) | P0 | Done | `db/migrations/0018_operational_memory.sql` |
| `OM-02` | WP-1 | Core Operational Memory & Timezone Services (IANA validation, `computeNextRecapAt`, target-window parsing, cycle-safe parenting, revisions, risk rollup, follow-ups) | P0 | Done | `src/services/operationalMemory/timezones.ts`, `src/services/siteGoals.ts` |
| `OM-03` | WP-1 | Zero-Friction IANA Timezone Capture (`/signup` auto-detect, `/api/nodes` + `Nodes.tsx` Company Timezone selector) | P0 | Done | `src/controllers/auth.ts`, `frontend/src/pages/Signup.tsx`, `frontend/src/hooks/useAuth.tsx`, `src/controllers/nodes.ts`, `frontend/src/pages/Nodes.tsx` |
| `OM-04` | WP-2 | Working Site Graph Loader & Ambient Correlator (LLM structured Correlation Patch + deterministic validator) | P0 | Done | `src/services/operationalMemory/correlator.ts` |
| `OM-05` | WP-2 | Authority Bridge & Chat Wiring (confirm-before-send *"Want me to tell Carlos?"*, natural recap time/TZ chat overrides) | P0 | Done | `src/services/foremanAgent/handle.ts`, `src/services/foremanAgent/tellExecutor.ts` |
| `OM-06` | WP-2 | 9-Case Correlation Fixture Suite (EN / ES / Spanglish) | P0 | Done | `tests/operational-memory-correlator.test.ts` |
| `OM-07` | WP-3 | Indexed `site_followups` Tick Worker (`due_at <= NOW() FOR UPDATE SKIP LOCKED LIMIT 50`) | P0 | Done | `src/harness/runtime.ts`, `src/services/operationalMemory/workers.ts` |
| `OM-08` | WP-3 | Per-Company Local-Morning Carryover Sweep (`nodes.next_carryover_at`) & Overdue Risk Propagation | P1 | Done | `src/harness/runtime.ts`, `src/services/operationalMemory/workers.ts`, `src/services/siteGoals.ts` |
| `OM-09` | WP-4 | Intelligent EOD Recap Synthesizer & Indexed Multi-TZ `next_recap_at` Cron Worker (`last_recap_local_date` idempotency) | P0 | Done | `src/services/operationalMemory/recap.ts`, `src/harness/runtime.ts` |
| `OM-10` | WP-4 | One-Reply Tomorrow Coordination (*"Want me to coordinate this?"* → `tellExecutor.ts` + `site_followups`) | P0 | Done | `src/services/foremanAgent/handle.ts`, `src/services/operationalMemory/recap.ts` |
| `OM-11` | WP-4 | Living Plan Nested UI & Revision History Popover (`At risk` / `Potential CO` / `Provisional` badges) | P1 | Done | `frontend/src/pages/CrewDesk.tsx`, `frontend/src/pages/ProjectCoordination.tsx` |
| `OM-12` | WP-4 | Multi-Day Hillsdale E2E Postgres Replay Test & Manual Verification Sign-Off | P0 | Done | `tests/api-crud.test.ts`, `docs/coordinator_harness_manual_test.md` |

---

## Work Package Breakdown & Acceptance Criteria

### WP-1 — Schema, Core Graph & Timezones (Phase 1)

#### `OM-01` — Migration `0018_operational_memory.sql`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Extends `site_goals` with `parent_goal_id`, `commitment_state`, `target_date`, `target_window_start`, `target_window_end`, `target_label`, `assigned_member_id`, `scope_kind`, `is_provisional`, `risk_level`, `risk_reason`, `last_activity_at` + lookup indexes.
  - Creates `site_goal_revisions` (append-only revision history) and `site_followups` (scheduled check-ins) with RLS & `service_role` policies.
  - Adds `projects.timezone`, `members.timezone`, `members.recap_enabled`, `members.recap_time_local`, `members.next_recap_at`, `members.last_recap_local_date` + partial index `members_due_recap_idx`, and `nodes.next_carryover_at`.
  - Applies cleanly to dev DB (`ourvebdzvojdexygcmbl`) via `npm run db:harness:migrate`.

#### `OM-02` — Core Timezone & Living Plan Services
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `src/services/operationalMemory/timezones.ts` validates IANA zones, resolves effective timezone (`COALESCE(member, project, node, 'UTC')`), computes DST-safe `next_recap_at`, and parses EN/ES target window phrases (`today`/`hoy`, `tomorrow`/`mañana`, `this week`/`esta semana`, `month-end`/`fin de mes`, weekdays).
  - `src/services/siteGoals.ts` supports optional graph metadata on `createSiteGoals()` (100% backward-compatible), cycle/depth-safe `linkSiteGoalParent()`, revision-tracked deadline/assignee/scope mutations, ancestor `propagateMilestoneRisk()`, revision reads, and `site_followups` scheduling.

#### `OM-03` — Zero-Friction IANA Timezone Capture
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `/signup` silently detects `Intl.DateTimeFormat().resolvedOptions().timeZone` and persists it on `nodes.timezone` during `POST /api/auth/signup`.
  - `POST /api/nodes` and `PUT /api/nodes/:id` validate and persist `timezone`.
  - `Nodes.tsx` provides an editable **Company Timezone** selector and displays each node's configured timezone.

---

### WP-2 — Intelligent Correlation Engine & Authority Bridge (Phase 2)

#### `OM-04` — Working Site Graph & Ambient Correlator
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Loads bounded Working Site Graph (≤ 30 active items/site, last 10 revisions, open follow-ups, crew roster).
  - Validates structured Correlation Patch operations deterministically before applying any DB writes.

#### `OM-05` — Authority Bridge & Chat Wiring
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Auto-applies internal plan updates silently; asks *"Want me to tell <Worker>?"* for ambient assignments before sending any crew message.
  - Supports natural chat updates to foreman `recap_time_local` and `timezone`, recomputing `next_recap_at`.

#### `OM-06` — 9-Case Correlation Fixture Suite
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Covers new objective, related link, duplicate merge, changed deadline, conflicting instructions, crew progress, blocker risk rollup, unfinished carryover, and ambiguous provisional link across EN/ES/Spanglish.

---

### WP-3 — Scheduled Follow-Ups & Carryover (Phase 3)

#### `OM-07` — Indexed `site_followups` Tick Worker
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Queries due rows via `site_followups_due_idx` with `FOR UPDATE SKIP LOCKED LIMIT 50` and dispatches through `tellExecutor.ts` / Harness policy.

#### `OM-08` — Local-Morning Carryover & Overdue Risk Rollup
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Runs once per company local morning using `nodes.next_carryover_at`; propagates overdue/blocked risk to parent milestones without fabricating completions.

---

### WP-4 — Intelligent EOD Recap & Living Plan UI (Phase 4)

#### `OM-09` — EOD Recap Synthesizer & Multi-TZ Cron Worker
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Uses deterministic SQL rollups + single concise LLM pass; runs via `members_due_recap_idx` (`FOR UPDATE SKIP LOCKED LIMIT 50`) with `last_recap_local_date` idempotency and quiet-activity skip.

#### `OM-10` — One-Reply Tomorrow Coordination
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Persists proposed next-day actions on `ActorSession`; replying *"Yes"* executes via `tellExecutor.ts` and `site_followups`.

#### `OM-11` — Living Plan Nested UI & Revision History
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Collapsible milestone/assignment rows, `At risk` / `Blocked` / `Potential CO` / `Provisional` chips, and revision history view on `CrewDesk.tsx` and `ProjectCoordination.tsx`.

#### `OM-12` — Multi-Day Hillsdale E2E Replay & Sign-Off
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Automated Postgres integration test replays Mon–Fri Hillsdale sequence + Thu recap + `"Yes"` coordination reply; confirms zero stray sends and zero fabricated labor hours.
