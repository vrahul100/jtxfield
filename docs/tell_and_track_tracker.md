# Jentyx Field — Tell and Track execution tracker

[Design and tradeoffs](./tell_and_track_design.md) · [Spanglish demo](./chat-test-samples-spanglish.md)

**Architecture decision** — WhatsApp and web chat share one planner and executor. Combine compatible lines per recipient, retain delivery checks and resume the stored plan on retry. See the progress log below for verification.

## Work and dependencies

**All eight items implemented and tested locally.** Delivery and voice recognition were simulated. Live provider delivery and deployment were outside this run.

[Planner](../src/services/foremanAgent/tellPlan.ts) · [Executor](../src/services/foremanAgent/tellExecutor.ts) · [Planner tests](../tests/tell-plan.test.ts) · [PostgreSQL tests](../tests/tell-postgres.test.ts)

| ID | Priority | Deliverable | Depends on | Status |
| --- | --- | --- | --- | --- |
| TT-01 | P0 | Build the ordered plan and apply the eight-action limit | — | Complete |
| TT-06 | P0 | Route eligible turns on both surfaces and isolate own labor | TT-01 | Complete |
| TT-07 | P0 | Persist the plan and recover safely from retries | TT-01 | Complete |
| TT-08 | P0 | Resolve overlapping audiences and report each delivery outcome | TT-01, TT-07 | Complete |
| TT-02 | P0 | Execute the foreman plan and finalize one receipt | TT-06, TT-07, TT-08 | Complete |
| TT-03 | P0 | Run dispatcher tool batches through the shared executor | TT-02 | Complete |
| TT-04 | P0 | Prove behavior across channels, storage and delivery | Final verification after TT-02 and TT-03 | Complete |
| TT-05 | P1 | Update and rehearse the Spanglish demo | TT-04 | Complete |

## Implementation checklist

### TT-01 — Split and classify

Targets — [classify.ts](../src/services/foremanAgent/classify.ts), a pure planner beside it, [goals.ts](../src/services/foremanAgent/goals.ts), [siteGoals.ts](../src/services/siteGoals.ts).

- [x] Preserve source spans, stable clause order, recipient, site and timeframe. Cover English, Spanish, mixed speech and missing punctuation without a model call in the splitter.
- [x] Distinguish assignments from questions, ticket requests, standalone goals, status commands, broadcasts, payroll refusals and own labor. Withhold ambiguous spans.
- [x] Expand deliverables once. Count each title separately and stop at the first clause that would exceed eight actions. Retain the omitted count.

### TT-06 — Entry points and own labor

Targets — [webhook.ts](../src/controllers/webhook.ts), [dispatcherChat.ts](../src/controllers/dispatcherChat.ts), [routing.ts](../src/harness/routing.ts), [crew.ts](../src/harness/crew.ts).

- [x] Exercise both controllers through registered tools and System 0/Jev. Ensure eligible lists reach the planner without swallowing pending answers, quoted replies, role checks or safety refusals.
- [x] Test standalone audio using a stubbed transcript. Preserve caption behavior, visual media routing and ordinary crew compound clarification.
- [x] Run at most one explicit self-report last under a stable child receipt. Assert the actual crew input excludes dispatch text and parent media. Return its result to the parent without a separate user-facing reply.

### TT-07 — Recovery and storage

Targets — [PostgreSQL storage](../src/harness/postgres.ts), [storage contracts](../src/harness/storage.ts), [site goals](../src/services/siteGoals.ts), [migrations](../db/migrations/).

- [x] Demonstrate durable plan and result storage with existing records or supply a migration. Persist source identity, tenant, actor, first receipt time, admitted actions, resolved recipients and stable child IDs.
- [x] Prevent concurrent duplicates at the mutation or enqueue boundary. Preserve active-title reuse without treating a title lookup as a retry lock. Keep provider I/O outside database locks.
- [x] Test crashes after goal creation, after enqueue and after own labor but before parent completion. Resume unfinished work only. Replay the same completed receipt without recomputing recipients or repeating effects.

### TT-08 — Recipient isolation and delivery

Targets — [handle.ts](../src/services/foremanAgent/handle.ts), [snapshot.ts](../src/services/foremanAgent/snapshot.ts), [delivery.ts](../src/harness/delivery.ts).

- [x] Resolve active, company-scoped members by ID. Separate direct, site and team audiences. Deduplicate roster rows. Never widen a missing site to the company.
- [x] Combine compatible instructions and notices per worker in spoken order. Distinguish allowed ticket groups in job keys and retain open-relay limits, reply correlation, quiet hours and channel policy.
- [x] Return sent, queued, held, skipped or failed per recipient. Isolate exceptions inside fan-out. Bound synchronous work and verify large rosters and oversized bodies without silent truncation.

### TT-02 — Foreman execution and receipt

Targets — [handle.ts](../src/services/foremanAgent/handle.ts), [goals.ts](../src/services/foremanAgent/goals.ts), both controllers in TT-06.

- [x] Plan before whole-note goal or relay matching. Reject an unmatched explicit site even for a company with one project. Resolve unique goal updates and use company-local planning periods.
- [x] Save asks before sending, continue independent actions on failure, then run any isolated self-report. Never pass an already executed note back to the crew logger.
- [x] Render one ordered English or Spanish receipt from structured results. Show existing goals, delivery exceptions, omitted work and clarification prompts. Persist one parent reply with effect references.

### TT-03 — Dispatcher tool batches

Target — [qa.ts](../src/services/foremanAgent/qa.ts).

- [x] Keep read-only rounds intact. Validate and deduplicate the complete action batch before effects. Apply TT-01 limits and TT-08 recipient checks to model proposals.
- [x] Exercise `create_goal`, `update_goal_status`, `relay_to_worker`, `relay_to_project_crew` and `handoff_to_work_log`. A handoff cannot short-circuit the batch or turn a model reason into payroll input.
- [x] Preserve authoritative single-tool replies. A malformed middle call gets a failure result while later safe actions run. No second execution through another model round or fallback.

### TT-04 — Automated proof

Start tests alongside each item. Mark complete only when every scenario below has executable coverage. Use [foreman tests](../tests/foreman-agent.test.ts), [webhook tests](../tests/controllers/webhook.test.ts), [dispatcher tests](../tests/controllers/dispatcherChat.test.ts), [harness tests](../tests/harness/foreman.test.ts) and [linker tests](../tests/goal-linker.test.ts). Add PostgreSQL integration coverage for the site ledger and recovery. Stub provider sends.

## Acceptance scenarios

Use the [design example](./tell_and_track_design.md#1-what-the-field-lead-should-experience) with Jose, Carlos, Ana and Luis. Start with both sites active, no matching goals, no blocking relays and all three workers eligible unless a row overrides that setup.

| Check | Input or variation | Required observation |
| --- | --- | --- |
| A1 | Original three-clause note as text, uncaptained audio and web chat | Same ordered plan. Two site goals, two direct relays and one broadcast. Three worker messages and one Jose receipt. Only audio calls transcription once. |
| A2 | Inspect every A1 body and reply | Carlos receives rough-in plus inspection, Ana gate plus inspection, Luis inspection only. Nobody receives receipts or another worker’s assignment. Office sees both asks at the right sites. |
| A3 | “Dile a Carlos que termine el rough-in en Hillsdale hoy y dile a Ana que arregle la puerta en Westside esta semana” | Two assignments, four actions, daily and weekly respectively. Repeat without punctuation and near local midnight. |
| A4 | “Tell Carlos to finish the rough-in and fix the back gate at Hillsdale” | Two distinct goals and one relay. “Install trim and baseboards” remains one deliverable. Repeating an active title reports already tracked. |
| A5 | Separately try “Ask Carlos if the rough-in is done”, “At Hillsdale, get the rough-in done”, “Goal done rough-in” and “Ask the Hillsdale crew for an update” | Respectively one question, one goal, one unique status change and one site-only broadcast. No extra effects. |
| A6 | Seven actions followed by a two-action assignment and another clause. Repeat with exactly eight actions. | First case executes seven and reports two omitted clauses. Second executes all eight. No partial assignment or leaked omitted text. |
| A7 | Unknown site with one active project, duplicate Carlos names, missing site crew, unsafe boundary or different tenant | No guessed site, recipient or wider broadcast. Save or send only independently safe parts. Clarify uncertain spans. |
| A8 | Fail a middle save, block a general relay, hold one worker, queue another, throw during fan-out | Later independent work runs. Receipt matches persisted goals and actual per-recipient outcomes. Existing ticket reply routing still works. |
| A9 | Mix a dispatch, a request to change Ana’s hours and “I did 2 hours site walk at Hillsdale” | Dispatch runs, payroll edit is refused, only Jose’s two hours reach the logger once. Two ambiguous self-reports produce no payroll write. |
| A10 | Mock a read round then goal, direct relay, project relay and handoff in one model response | All grounded actions run once, labor last. Test duplicate, invalid and single-call variants. No model-generated labor. |
| A11 | Retry the same Twilio SID or web client message ID concurrently, after each TT-07 crash point and after completion | One durable result per effect, unchanged audience, no duplicate jobs or tickets, identical final acknowledgement. |
| A12 | Crew-only compound log, photo, captioned voice, pending answer, quoted ticket, plain question and later matching crew evidence | Existing guards and routes remain intact. Later evidence links to the correct site ask. |
| A13 | Large team, long instruction and mixed delivery results | Bounded synchronous sends, accurate counts, explicit unsent instructions and one readable receipt retaining failures and omitted work. |

- [x] Attach test results for A1–A13 and verify stored goals, jobs, ticket contents and messages, including absence of unintended effects.
- [x] Verify legacy single-action tests still pass and capture the PostgreSQL run separately.

**Baseline at review** — 45 tests passed across five files with the following command. This does not verify the proposed multi-action scenarios.

```sh
npm test -- tests/foreman-agent.test.ts tests/controllers/webhook.test.ts tests/controllers/dispatcherChat.test.ts tests/goal-linker.test.ts tests/harness/foreman.test.ts
```

### TT-05 — Demo proof

- [x] Update the [Spanglish script](./chat-test-samples-spanglish.md) with a single uncaptained note containing more than two actions. Remove the redundant separate goal step for the same assignment.
- [x] Rehearse with a clean roster. Show one combined receipt, actual recipient-specific messages, both site asks and a later linked crew update. The one-note script replaces the two-step demo after local verification.

## Verification results

| Checks | Evidence | Result |
| --- | --- | --- |
| A1–A2 | Controller runs with standalone audio, typed text, captions and web chat. Assertions on message bodies, goals and the dispatcher thread. | Passed |
| A3–A6 | Language and punctuation fixtures, alias resolution, company-local midnight, active title reuse, unique goal status, questions and whole-clause limit. | Passed |
| A7–A9 | Duplicate names, unknown sites, cross-company isolation, injected failed goal write, delivery exceptions and isolated labor receipts. | Passed |
| A10 | Mock read round followed by the action batch with a duplicate relay, malformed call and labor handoff. | Passed |
| A11 | Concurrent web and Twilio identities, crash before staging commit, retry after dispatch or labor, uncertain provider response and completed replay. | Passed |
| A12–A13 | Existing routing and media tests, simulated Spanglish rehearsal and goal linking, ten recipients with four immediate attempts, long instruction rejection. | Passed |

Run the focused tests with `npm test -- tests/tell-plan.test.ts tests/tell-postgres.test.ts`. Set `TELL_TEST_SOCKET` to the full Unix socket filename of a **disposable** PostgreSQL cluster with all migrations applied to the `postgres` database. The integration suite creates fixtures and a temporary failure trigger. It skips when the socket is unset. Provider and transcription mocks prevent live traffic.

The implementation stores the batch in `inbound_receipts.payload.tellTrack`. Parent receipt locking, goal savepoints and durable delivery jobs reuse existing schema. No additional migration is needed. Only four groups are attempted immediately. The harness scheduler must run for the remainder and for quiet-hour releases.

### Regression checks

- The general Vitest run passed 209 tests with database suites run separately. The isolated API CRUD suite passed 17 tests. API and frontend production builds passed.
- The optional [PostgreSQL harness suite](../tests/harness/postgres.test.ts) passed six tests and failed four. An independent run of commit `f9ea4ac` reproduced all four failures. They cover an inactive worker fixture, empty tick configuration, the outdated migration list and a legacy goal acknowledgement. Its relay and quoted-reply check passed.
- The repository-wide TypeScript check still reports errors outside the new planner and executor, including the root config applying Hono JSX types to React components. The frontend build uses its own TypeScript config.

## Progress log

- Started TT-01 and TT-04 with the planner contract and regression fixtures. The existing 45-test run is the pre-change baseline.

- TT-01 passed six planner tests in tests/tell-plan.test.ts, including bilingual inputs, clause boundaries, duplicate tools and whole-clause limits.

- Six isolated PostgreSQL checks passed with mocked delivery. Verified web, typed WhatsApp, standalone voice, caption priority, simultaneous retries and one isolated labor ticket. Fixed JSON encoding revealed by the initial database run.

- TT-02, TT-03, TT-07 and TT-08 passed the 14-case PostgreSQL run. Parent receipt locking commits goal writes, group membership and the outbox together. Existing JSONB receipts and job keys were sufficient. Same-worker sends now run sequentially.

- TT-06 passed controller tests for mixed dispatch and payroll, client message ID reuse, one visible conversation pair, and unchanged caption handling. The expanded PostgreSQL run passed 19 tests.

- TT-05 rehearsed with Jose, Carlos, Ana and Luis on an isolated database. The mock dispatcher captured three distinct messages and the existing linker connected later evidence to the Westside goal. No live texts were sent.

- TT-04 passed eight planner tests and 21 PostgreSQL tests. The final two cases verify complete rollback before the first commit and no cross-company messages or ambiguous payroll writes.
