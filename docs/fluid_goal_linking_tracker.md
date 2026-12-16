# Jentyx Work — Fluid Goal Linking Execution Tracker

Tracks end-to-end implementation of **Fluid Goal Linking ("Digital Office Manager")** specified in [`docs/fluid_goal_linking_design.md`](./fluid_goal_linking_design.md).

---

## Master Summary

| ID | Work Package | Title | Priority | Status | Target Files |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GL-01` | WP-1 | DB Migration `0016_site_goals_and_ticket_linking.sql` (`site_goals`, `site_goal_events`, `buckets.goal_*`) | P0 | Done | `db/migrations/0016_site_goals_and_ticket_linking.sql` |
| `GL-02` | WP-1 | Site Goals Domain Service (CRUD, compound ask splitting, deduplication, rollup queries, lossless `UNDO` revert) | P0 | Done | `src/services/siteGoals.ts` |
| `GL-03` | WP-2 | Semantic Goal Linker (`goalLinker.ts` — Jev/Groq JSON matcher + EN/ES heuristic fallback + `almost done` & vague-log guards) | P0 | Done | `src/services/goalLinker.ts` |
| `GL-04` | WP-2 | Wire Crew Ticket Lifecycle to Goal Linker (commit, project picker, media/photo extraction, `UNDO` rollback, `🎯` receipt tag) | P0 | Done | `src/harness/crew.ts`, `src/harness/media.ts`, `src/controllers/locationCheck.ts` |
| `GL-05` | WP-3 | Fluid Boss Goal Capture & Status in Chat (natural phrasing, compound splitting, fuzzy site match, mark done / reopen by title, grouped Q&A) | P0 | Done | `src/services/foremanAgent/goals.ts`, `src/services/foremanAgent/qa.ts`, `src/services/foremanAgent/handle.ts` |
| `GL-06` | WP-3 | Blocker Alert & Digest Goal Rollup (immediate blocker heads-up via `outbound_intents`) | P0 | Done | `src/services/goalLinker.ts`, `src/services/foremanAgent/goals.ts` |
| `GL-07` | WP-4 | REST APIs for Site Goals & Worklog Goal Override (`GET/POST/PATCH /api/site-goals`, `/api/crew/overview`, `/api/projects/:id/coordination`, `PUT /api/worklog/:id`) | P0 | Done | `src/controllers/siteGoals.ts`, `src/controllers/crewOverview.ts`, `src/controllers/projectCoordination.ts`, `src/controllers/worklog.ts`, `src/app.ts` |
| `GL-08` | WP-4 | Crew Desk "Active Site Asks" Panel (1-line quick add, live hours/logs/photos rollup, 1-click Done / Reopen / Filter logs) | P0 | Done | `frontend/src/pages/CrewDesk.tsx` |
| `GL-09` | WP-4 | Work Logs & Site Activity UI (`🎯` goal chip, `Other / Unplanned` filter, manual Goal selector in `EditModal`, `ProjectCoordination`) | P0 | Done | `frontend/src/pages/Tickets.tsx`, `frontend/src/components/TicketDrawer.tsx`, `frontend/src/pages/ProjectCoordination.tsx` |
| `GL-10` | WP-5 | Seed Data (`scripts/seed-test-data.ts` — completed, in-progress, open site asks + linked & off-goal logs for Apex Builders) | P1 | Done | `scripts/seed-test-data.ts` |
| `GL-11` | WP-5 | Unit & Integration Tests (Jev/heuristic matching, EN/ES completion & `"almost done"` guard, compound splitting, `UNDO` rollback, real-Postgres CRUD) | P0 | Done | `tests/goal-linker.test.ts`, `tests/api-crud.test.ts` |

---

## Work Package Breakdown & Acceptance Criteria

### WP-1 — Schema & Core Site Goals Ledger

#### `GL-01` — Migration `0016_site_goals_and_ticket_linking.sql`
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - Creates `site_goals` (`id`, `node_id`, `project_id`, `title`, `status`, `horizon`, `due_date`, `blocker_note`, `blocker_bucket_id`, `completed_at`, `completed_by_bucket_id`, `created_by_member_id`, `created_by_user_id`, `source`, `source_message_id`, timestamps) with RLS enabled.
  - Creates `site_goal_events` audit/rollback table with RLS enabled.
  - Alters `buckets` to add `goal_id`, `goal_signal`, `goal_match_confidence`, `goal_match_source` + partial index on `(node_id, goal_id)`.
  - Runs idempotently on existing dev DB (`npm run db:harness:migrate`) and fresh test DB (`npm run test:crud`).

#### `GL-02` — Site Goals Domain Service (`src/services/siteGoals.ts`)
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - `createSiteGoals()`: supports single or compound objectives, case-insensitive active duplicate prevention on `(node_id, project_id)`, and records `created` event.
  - `listSiteGoalsWithRollups()`: returns goals enriched with aggregated `totalHours`, `ticketCount`, `photoCount`, `latestWorkerName`, and `latestSummary` from non-deleted `buckets`.
  - `updateSiteGoalStatus()`: supports manual/chat `completed`, `open` (reopen), `blocked`, `cancelled` transitions with `site_goal_events` audit entries.
  - `revertGoalEventsForBucket()`: losslessly restores `site_goals` state when a ticket is undone (`UNDO`), deleted, or moved to another site.

---

### WP-2 — Semantic Goal Linker & Crew Ticket Lifecycle

#### `GL-03` — Semantic Goal Linker (`src/services/goalLinker.ts`)
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - Zero-cost fast path (`0` LLM calls) when target site has no eligible goals (`open`, `in_progress`, `blocked`, or completed within last 12h).
  - Jev structured JSON pass (`GENERAL_MODEL`, tracked in `usage_cost_events`) + deterministic EN/ES heuristic fallback when offline/test.
  - Enforces **Office Manager Anti-Hallucination Rules**:
    - Context-free logs (`"4 hours"`, `"worked today"`) stay `goal_id = null`.
    - Partial/negated phrases (`"almost done"`, `"not finished"`, `"casi listo"`, `"falta poco"`) classify as `progress`, never `completed`.
    - Completion cues (`"finished back gate"`, `"terminé la puerta"`, `"back gate latches now"`) classify as `completed` and flip goal status.
    - Blocker cues (`"hit water pipe"`, `"waiting on inspector"`, `"faltan materiales"`) classify as `blocked` with extracted `blockerQuote`.
  - Supports multi-goal updates in a single message (primary goal saved on `buckets.goal_id`, all matched goal transitions recorded in `site_goal_events`).

#### `GL-04` — Crew Ticket Lifecycle Wiring
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - Calls `linkBucketToSiteGoals()` on immediate ticket commit, numbered/fuzzy project-picker completion, GPS location-picker project resolution, and detail/voice/photo append.
  - Appends compact `(🎯 <Goal Title>)` or `(✅ <Goal Title>)` tag to existing single-line crew receipt (0 extra WhatsApp messages).
  - Re-links cleanly when a worker moves a ticket to a different project (`"change project on ticket #41 to RV"`).
  - Reverts goal status & clears `buckets.goal_*` when worker replies `UNDO`.

---

### WP-3 — Fluid Boss Chat Capture, Alerts & Q&A

#### `GL-05` — Fluid Boss Goal Capture & Grouped Status Q&A
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - Boss / Office / Field Lead can set asks via WhatsApp, voice note, or Web AI Dispatcher using natural phrasing (*"At Westside, dig north trench and fix back gate"*, *"Today on RV: clean yard"*) — no `"draft goal / observable milestone"` nagging.
  - Uses fuzzy + Jev project matching (`"Westside"` → `"Westside Mall Expansion"`).
  - Splits compound asks into individual `site_goals` rows.
  - Supports closing/reopening/cancelling by fuzzy goal title (*"mark back gate done"*, *"reopen north trench"*) as well as ID.
  - Status queries (*"How's Westside?"*, *"goals"*, *"where do things stand?"*) summarize each Boss ask (`✅ Done`, `🔄 In progress`, `⚠️ Blocked`, `⏳ Open`) with linked hours/workers, followed by `Other site work` hours.

#### `GL-06` — Blocker Alerts & Digest Rollup
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - Crew update that flips a Boss ask to `blocked` enqueues an immediate concise alert to Boss / Site Digest Lead (respecting quiet hours / outbox dedupe).
  - Daily site digest includes completed asks, blocked asks, and open today-asks with `0h` logged.

---

### WP-4 — Web APIs & Office UI

#### `GL-07` — REST Endpoints
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - `GET /api/site-goals` (optional `?projectId=&status=`) returns site goals with live ticket/hour/photo rollups scoped to company (`OM` locked to `user.nodeId`, `SU` filterable by `nodeId`).
  - `POST /api/site-goals` creates single or compound site asks from Web UI.
  - `PATCH /api/site-goals/:id` updates title, status (`open` / `completed` / `blocked` / `cancelled`), or `dueDate`.
  - `PATCH /api/worklogs/:id` accepts `goalId` (`number | null`) for manual Office override (`goal_match_source = 'manual'`).
  - `GET /api/crew/overview` and `GET /api/projects/:id/coordination` include enriched `siteGoals` + `goalTitle`/`goalSignal` on recent logs.

#### `GL-08` — Crew Desk "Active Site Asks" Panel (`CrewDesk.tsx`)
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - Displays active & today-completed Site Asks with 1-line Quick Add input (`Site` + `What needs to get done?`).
  - Shows rolled-up hours, ticket count, photo count, blocker quote / completion proof, and 1-click check-off / reopen actions.
  - Clicking a goal's log count navigates to `/tickets?goalId=<id>`.

#### `GL-09` — Work Logs & Site Activity Integration
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - `Tickets.tsx`, `TicketDrawer.tsx`, and `TicketDetail.tsx` display `🎯 <Goal Title>` badge (`✅` when `goal_signal = 'completed'`, `⚠️` when `'blocked'`) on linked logs.
  - `Tickets.tsx` filter bar supports filtering by a specific goal or **`Other / Unplanned Work` (`goalId=unlinked`)** to spot Change Order candidates.
  - `EditModal.tsx` allows Office to set or clear a ticket's `Site Ask (Goal)`.
  - `ProjectCoordination.tsx` displays live `site_goals` rollups cleanly.

---

### WP-5 — Seed Data & Automated Verification

#### `GL-10` — Seed Data & Chat Test Samples
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - `scripts/seed-test-data.ts` seeds realistic Site Asks on *Apex Builders* (1 completed with linked ticket, 1 in-progress with hours, 1 untouched, plus 1 unlinked off-goal work log).
  - `docs/chat-test-samples.md` includes copy-paste Boss & Crew WhatsApp test flows demonstrating fluid goal tie-in.

#### `GL-11` — Unit & Real-Postgres E2E Tests
- [ ] **Status:** `Pending`
- **Acceptance Criteria:**
  - `tests/goal-linker.test.ts` covers: clear progress match, EN & ES completion match, `"almost done"` partial guard, vague `"4 hours"` non-match guard, blocker extraction, compound ask splitting, project-move re-link, and `UNDO` rollback.
  - `tests/api-crud.test.ts` verifies `site_goals` CRUD, `OM` tenant isolation, automatic ticket-to-goal rollup, and manual `PATCH /api/worklogs/:id` goal override against real PostgreSQL.
  - `npm run build:api`, `npm run build --prefix frontend`, `vitest`, and `npm run test:crud` all pass 100%.
