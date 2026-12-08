# Coordination harness implementation tracker

**Legacy discarded (fresh start):** The legacy intake engine (`workerConversation.ts`), ticket-correction/pending flows, `crew_relays` + `members.pending_relay`, `worker_sessions`, and the `foreman_goals`/`foreman_checkins` prototype have been removed. Foreman relays now run on `coordination_jobs` + `coordination_deliveries`. `/twhook` uses the canonical harness. Set `HARNESS_NODE_IDS` to limit intake and scheduling to pilot nodes. `db/migrations/` is the only schema; `drizzle/` and `supabase/migrations/` chains were deleted. Production target: Supabase, deployed via `HARNESS_DATABASE_URL=... npm run db:harness:migrate`.

**First release:** A foreman sets goals for two construction projects. Crew reports update the appropriate project and daily timesheet. Jentyx follows up on missing evidence and returns blockers and outcomes across both projects. The Events pack and live Jev routing can ship independently after that release. [Canonical design](./coordinator_harness_design.md)

## Starting point

The working tree already contains crew routing, a foreman goal command handler, a check-in runner, a goal migration and app/cron wiring. Treat them as work in progress. Inspect and reuse them before creating a second handler, scheduler or table. The repository also currently mixes migration paths (`drizzle/` and `supabase/migrations/`) and Construction-specific prototype tables (`foreman_goals`, `foreman_checkins`, `crew_relays`, `worker_sessions`). “Existing” below indicates observed source only. Deployment, schema state and test results still need verification. [Crew handler](../src/services/workerConversation.ts) · [Foreman prototype](../src/services/foremanAgent/goals.ts) · [Prototype migration](../supabase/migrations/20261127_foreman_goals.sql)

## Dispatch board

Linked owners are project-scoped Codex agents. Example kickoff request: “Spawn harness_integrator to implement M0 and return the contract handoff.” The integrator maintains this board. When claiming a row, record the actual agent and branch or PR in the last column. Track progress as Queued → In progress → Review → Done. Use Blocked with the specific dependency. Mark Done after merging and linking verification evidence.

| ID | Owner / deliverable | Depends on | State | Assigned agent / PR / evidence |
| --- | --- | --- | --- | --- |
| M0 | [harness_integrator](../.aagents/agents/harness_integrator.toml) · Integrator · baseline and shared contracts | — | Done | harness_integrator (integrator_sol) · contracts and fixtures ready; 63 combined tests passed |
| M1 | [harness_persistence](../.aagents/agents/harness_persistence.toml) · Persistence · schema, receipts and outbox | M0 | Done | harness_persistence · disposable PG15 baseline, concurrent migrate & 7 persistence tests passed |
| M2 | [harness_crew](../.aagents/agents/harness_crew.toml) · Crew · reliable project and timesheet reporting | M0 | Done | Crew intake from 5270568 plus working-tree readiness parsing and ambiguous-project coverage. All 9 crew tests pass. |
| M3 | [harness_foreman](../.aagents/agents/harness_foreman.toml) · Foreman · planning, goals and portfolio | M0 | Done | harness_foreman · 25/25 foreman, plan & coordinator tests passed + strict tsc=0; canonical coordination_goals wired |
| M4 | [harness_delivery](../.aagents/agents/harness_delivery.toml) · Delivery · policy, dispatch and tick | M0 | Done | harness_delivery · 20/20 delivery & tick tests passed (Worked Use Case D, crash reconcile, quiet hours, SLA & concurrent ticks) |
| M5 | [harness_integrator](../.aagents/agents/harness_integrator.toml) · Integrator · Construction cutover and weekly replay | M1–M4 | Done | harness_integrator · per-node crew webhook, duplicate delivery replay, `/api/internal/harness/tick` scheduler, tenant composition and the two-project weekly replay. 7 PostgreSQL tests, 57 harness tests and `build:api` passed. |
| M6 | [harness_routing](../.aagents/agents/harness_routing.toml) · Routing · optional Jev evaluation | M0 for replay, M5 for live shadow | Review (replay slice) | harness_routing · 11 routing/replay tests passed (0 wrong edits/forwards, $0.0154 vs $0.0400/completion); M5 shadow hook ready |
| M7 | [harness_events](../.aagents/agents/harness_events.toml) · Events · readiness and vendor reporting | M5 | Done | harness_events · `src/harness/events.ts` with vendor check-in, incident/resolution, five-zone quorum, SLA, blocker escalation and explicit cue confirmation. 4 Events tests pass with `pack_id = 'events'` and no core schema changes. |
| M8 | Integrator · Evidence → reconcile on live loop | M5 | Done | `src/harness/reconcile.ts`; crew + tick auto-reconcile; weekly replay no longer calls `reconcileProjectGoals` by hand |
| M9 | Integrator · Unified outbound (relays on outbox) | M8 | Done | Requests and replies use the shared outbox. Foreground asks claim only their own intent, and the tick releases quiet-hours holds. |
| M10 | Integrator · Thin DomainPack registry | M9 | Done | `src/harness/pack.ts`; tick/crew select policy + onEvidence by `packId` |
| M11 | Integrator · Production System 0 | M10 | Done | `src/harness/system0.ts` + `/twhook` gate; Jev remains shadow/eval-only in `routing.ts` |
| M12 | Integrator · TurnCommitment ledger | M11 | Done | `turn_commitments` stores crew, foreman, System 0, and relay reply decisions. `HARNESS_TURN_LOG=true` mirrors them in runtime logs. |

**Parallel schedule.** Start M0 first. After its interfaces land, M1–M4 can run concurrently against the same fixtures and storage interfaces. M2–M4 use fakes until M1 supplies the real implementation. With three available implementers, assign M1–M3 first and pick up M4 when a slot opens. M5 owns integration of the four branches. Keep Jev outside the Construction release dependency chain.

## Agent work packets

### M0 · Freeze the integration contracts

Own the shared types in proposed `src/harness/types.ts`, workflow definitions/config validation and shared test fixtures. Inventory the current webhook, edge processor, foreman commands, scheduled route, queue and migrations. Capture current test results and existing local changes before delegating. **Canonicalize both schema contracts and migration tooling before M1–M4 fan out:**
- Lock the canonical pack-agnostic harness storage contracts (`coordination_goals`, `coordination_jobs`, `coordination_deliveries`, `actor_sessions`, inbound receipts, evidence events and outbound intents), all keyed by `node_id`, `pack_id`, generic `coordinator_id` and `scope_ref` so Construction (`pack_id = 'construction'`) and Events (`pack_id = 'events'`) run on the same core engine instead of vertical-specific tables.
- Use one versioned SQL baseline under `db/migrations/` with a postgres.js transaction runner for fresh installations in every environment. M1 must include the domain tables the supported entry points require. Historical data migration is out of scope.
- Agree on versioned payloads for inbound receipts, route proposals, project/scope evidence changes (including the pre-Jev blocker-signal shape), goal assessments and outbound intents. Include tenant, pack, actor, scope, source identity, record revision and correlation keys where applicable. Publish storage and dispatcher interfaces with fakes, and one fixture spanning two projects. Validate config revisions and revision pinning for newly opened runs. Handoff when each downstream owner can compile a consumer without editing shared types.

### M1 · Own persistence and migration

Own harness storage adapters, schema declarations and migrations using the single migration mechanism and canonical pack-agnostic table contracts frozen in M0. Build a fresh baseline that provisions domain and harness tables on an empty database. Support durable inbound receipts, evidence events, versioned goals, jobs, deliveries, sessions and outbound intents. Provide scoped reads, conditional writes, unique logical effect keys and claim leases. Supply the baseline and a reproducible clean-install command. Demonstrate with a disposable database that concurrent workers claim one intent, replay creates one work effect, and rerunning the migration runner preserves a newly created session. Hand off repository adapters and migration evidence to M5.

### M2 · Own crew report completion

Own the crew conversation, intake/lifecycle services, edge work-record logic and crew-focused tests. Expose a handler that M5 can call from the webhook. Keep existing explicit IDs, pending hours, photo bursts, project selection and undo behavior. Reconcile the edge engine’s eight-hour default with worker-stated hours. Commit labor and publish its project evidence atomically through the M1 contract. Support progress-only updates and configured report requirements. Pass a replay of three photos, one stated quantity, edit and undo. Verify one ticket, one correct timesheet entry and one evidence revision per committed change. Show that a status-only update creates zero labor hours.

### M3 · Own foreman goals and portfolio

Own `src/services/foremanAgent/`, Construction goal evaluators and foreman-focused tests. Refactor and extend the current `goals.ts` prototype to read and write through M0/M1’s canonical `coordination_goals` repository (`pack_id = 'construction'`, `scope_kind = 'project'`) rather than direct `foreman_goals` / `foreman_checkins` SQL. Support daily/weekly planning, scoped assignments, deadlines, evidence rules, cumulative plan deltas, manager clarification of conflicts, cancellation and portfolio reads. Plan edits update tracking silently for crew. Implement the first two evaluators for crew hours and inspection readiness. Produce outbound intents through the shared interface. Treat “3.5 hours framing, waiting on brackets” as a labor entry and blocker signal using the M0 pre-Jev blocker contract. Require the authorized lead’s readiness confirmation to close the inspection goal. Pass tests for independent project updates, overdue goals, cancellation of stale outreach and loss of supervisory scope.

### M4 · Own policy and delivery

Own channel adapters, transport/translation helpers, queue handlers and the tick service. Reuse existing Twilio and Groq paths. Check current goal revision, missing evidence, quiet hours, channel eligibility, TTL, snooze and caps before sending. Batch eligible crew prompts where the configured workflow permits. Implement due planning prompts, release, expiry, SLA notifications and portfolio digests. Keep the clock and provider injectable. Prove that a qualifying report suppresses a queued nudge, overlapping ticks produce one intent, and unknown provider acceptance goes to reconciliation before retry. Provide a tick entry point and suggested scheduling changes to M5.

### M5 · Own entry points and first release

The integrator alone edits shared composition files (`src/controllers/webhook.ts`, `src/app.ts`, `vercel.json`, package manifests and lockfiles). Preserve pending working-tree changes. Wire handlers and adapters, register one active scheduler per tenant, and preserve current import paths. Run the Construction release checks below, document the per-node enable/rollback procedure and link results on the board. Coordinate manifest edits for later modules through this owner.

**Crew webhook handoff.** Set `HARNESS_NODE_IDS` to comma-separated node IDs for a pilot. An unset value or `*` enables all nodes. An empty value pauses all nodes. Paused nodes retain their records and receive a pause response.

**Scheduler cutover.** `/api/internal/harness/tick` (GET/POST, `Authorization: Bearer $CRON_SECRET`) composes tenant configs from `nodes`, `projects`, `members` and `coordination_goals`, then runs the shared tick sweeps. `vercel.json` schedules it every five minutes. Outside Vercel, set `HARNESS_SCHEDULER_ENABLED=true` to start exactly one in-process scheduler for all tenants (`HARNESS_TICK_INTERVAL_MS`, default 60s). Remove a node from `HARNESS_NODE_IDS` to pause its intake and scheduled dispatch.

**Verification.** All 57 harness tests outside the database suite passed. All seven PostgreSQL tests passed against a fresh disposable database, including a repeated Twilio POST that returned the same acknowledgment, recorded one 3.5-hour project report, and exercised tenant composition plus the protected tick endpoint. The API production build passed. After the legacy discard: 148 unit tests pass with zero failures, the 7-test PostgreSQL suite passes on a fresh baseline without legacy tables, and foreman relays run on `coordination_jobs`/`coordination_deliveries`. The two-project weekly replay is covered by `tests/harness/release.test.ts` through the crew coordinator and tick entry points; it restarts midweek, preserves the worker's local-date timesheets, dispatches the brackets escalation, suppresses a stale lead nudge, contacts only the outstanding City Hall worker and emits one final portfolio digest. The rollback procedure is a redeploy of the previous build (harness tables are additive), as described above.

### M6 · Evaluate Jev on ambiguous replies

Own the optional router adapter, labeled replay fixtures and routing metrics. Respect explicit references and pending questions first. Compare candidate workflow/target pairs with the existing handler on the same inputs. Test abstention, outages, Spanish and ambiguous dual-purpose replies. Shadow mode must have zero business effects. Report correct target rate, wrong edits/forwards, unresolved runs, completion by deadline and Twilio spend per correct completion. Deliver the evaluation even if the decision is to keep Jev disabled.

### M7 · Add the Events pack

Own Events templates, authorized lead/vendor scopes, quorum rules and pack-specific tests. Plug directly into the canonical harness tables (`coordination_goals`, `coordination_jobs`, `coordination_deliveries`, `actor_sessions`) with `pack_id = 'events'` and zero core harness schema changes, adding only thin Events domain tables if needed. Verify an incident report can complete while its resolution goal remains open. Replay a five-zone roll call with duplicate READY, an outstanding AV blocker and one SLA notification. Event cue shifts require explicit confirmation. Handoff any shared contract change to M0’s owner.

## Production path verification

- The webhook resolves the coordinator's registered phone to a member ID. Project evidence and scheduled digests use the goals owned by that active coordinator in the same node. The digest takes the latest evidence revision per report.
- Apply `0003_harness_delivery_and_audit.sql` with the canonical migration runner. It repairs previously stored relay payloads and recovers delivery IDs for relays already accepted by Twilio.
- With `PUBLIC_URL` set, the Twilio adapter attaches a signed status callback to each outbound attempt. The tick uses confirmed provider acceptance to settle uncertain sends. Attempts without provider evidence remain in reconciliation.
- Postgres regressions cover phone-linked evidence reconciliation, revision-aware digests and node isolation, an immediate/fan-out relay, quiet-hours release, a replayed quoted answer, and signed callback reconciliation.

## Integration and release checks

Manual verification steps for every item below: [Manual test plan](./coordinator_harness_manual_test.md)

- [x] **Baseline.** Record results of `npm test -- tests/foreman-agent.test.ts tests/ticket-lifecycle.test.ts tests/fast-intake.test.ts tests/jgraph/hours-extraction.test.ts` before and after integration. Kickoff baseline on November 28, 2026: 42 passed across four files. After crew webhook integration, 47 tests passed across the same four files.
- [x] **Database.** `HARNESS_TEST_DATABASE_URL=... npx vitest run tests/harness/postgres.test.ts` on an empty PG15 database: 7 passed. The runner is invoked twice in `beforeAll`; concurrent receipts, rollback/replay, one intent claim, retry, session preservation and the tick endpoint all pass.
- [x] **Daily plan revision.** `tests/harness/foreman.test.ts` and `tests/foreman-plan.test.ts` replay the [Project X wall exchange](./coordinator_harness_design.md#the-daily-plan-belongs-to-the-project): cumulative deltas preserve unrelated goals, the disputed deadline emits one manager clarification, crew evidence updates the project and timesheet once, the resolved revision suppresses stale nudges, and plan edits emit zero crew sends.
- [x] **Manager web view.** `tests/coordination-view.test.ts` verifies tenant isolation, the 404 unavailable-project state, the unavailable goal-store state and the zero-goal state. The existing `/projects/:id/coordination` page renders accepted revisions, owners, deadlines, ticket links and reported hours from the same canonical goals and reports.
- [x] **Weekly replay.** `tests/harness/release.test.ts` plans Westside readiness and City Hall hours, restarts midweek, and asserts Ana's Wednesday 3.5h and Friday 4h local-date timesheets, the brackets escalation to Sam, the outstanding City Hall worker, suppression of a stale lead nudge after completion, and one final portfolio digest covering both projects.
- [ ] **Communication cost.** Harness fixtures run against `FakeDispatcher`; no billing data is available in this environment. Record real Twilio inbound/outbound counts and cost per correctly completed goal before enabling live dispatch.
- [x] **Release evidence.** The API build, all 10 PG15 harness tests, and the legacy relay upgrade check passed. The full suite on seeded disposable databases passed 160 of 161 tests. The existing member-invite test omits the node ID required for a superuser invitation. The new provider flow was verified with simulated Twilio responses and signed callbacks.

For a handoff, include the row ID, branch or PR, owned files, test command and outcome, open dependencies and any contract change requested. Proposed module paths can be adapted to existing code by agreement with the integrator.
