# Jentyx Work — AI Dispatcher (Unified Coordination Harness)

**Status:** Canonical design for the coordination harness. Use this document for
architecture and workflow behavior.\
**Mental Model:**
[Coordination Harness Mental Model](./harness_mental_model.md)\
**Initial Vertical:** Construction (`foreman` + `crew` — **AI Dispatcher**)\
**Next Adjacent Verticals:** Restoration & Insurance Cleanup (`restoration`),
Property Maintenance & Commercial Facilities (`property_maintenance`), Solar /
Roofing / HVAC Field Installers

---

## 1. Workflow goals

A manager gives Jentyx a plan in their own words. Jentyx turns each outcome into
a scoped goal, establishes the assigned crew, then coordinates on the manager’s
behalf. Crew members keep reporting in their usual thread. Each report attaches
to the relevant project or site scope and advances any goals whose evidence
rules it satisfies.

**Plan → assign crew → start coordination.** The manager can name people in the
plan or delegate to an existing project crew or site team. Resolve named people
and teams against the authorized roster. If the plan leaves the team open,
propose eligible assignees and ask the manager who should own the work. Activate
each goal as soon as its scope, assignments, deadline and completion rule are
settled. Other draft goals in the same plan can wait for clarification. The
manager communicates assignments and expectations directly to the crew. Jentyx
monitors incoming evidence, follows up on outstanding facts under the configured
workflow and escalates decisions to the manager.

**Correlating unsolicited updates.** A quote or ticket reference supplies its
bound scope after authorization. An explicit project or property in the report
can identify the scope directly. Otherwise use the sender’s applicable
assignments at the time of the work. If two scopes fit, retain the report and
ask one question before posting it. Once resolved, write one source report and
let each relevant goal evaluate it independently. A crew member can submit a
normal project report even when the manager has no active goal for that project.

**1. Complete the crew member’s report.** A field worker can log work, hours,
and photo/voice evidence across construction, restoration, or property
maintenance sites. The pack defines the required facts and the record to commit
for each report type. Apply the facts already supplied, persist the draft across
turns, and ask for the missing information. A labor log completes when the work
entry with worker-stated hours is committed. A progress or inspection update
completes when its supplied evidence is recorded, even if resolving a reported
blocker takes a separate manager workflow. Replaying the input must yield the
same record and outcome.

**2. Fulfill the manager’s coordination goal.** A foreman or field supervisor
starts a scoped job with a question to settle, a completion condition, a
deadline and a result recipient. Evaluate current reports first. Ask eligible
people only for outstanding information, correlate each answer to the job, and
re-evaluate after each reply or relevant crew update. On success, persist the
result and queue its delivery to the manager. At the deadline, apply the job’s
timeout policy and retain exactly what is outstanding. Track delivery of the
result separately so a retry cannot reopen a settled question.

| Manager request                                      | Existing evidence                                       | Next action and completion condition                                                                                                                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| “Get today’s hours for the Westside crew.”           | Two of three assigned workers have completed logs.      | Ask the third worker for the missing hours. If they complete their log independently before dispatch, suppress the ping. Return the scoped totals when all three have reported, or identify the outstanding worker at expiry. |
| “Westside framing ready for inspection by Thu noon.” | Crew logged hours and reported `"waiting on brackets"`. | Escalate the blocker to the foreman, relay authorization back to the crew, and close the goal once the authorized site lead confirms readiness.                                                                               |

Both workflows share a thread. A single explicit crew report can complete a
ticket and supply evidence for a manager job. A quoted answer to a manager
question authorizes a reply to that job. Apply an additional ticket edit only
when the worker requests or confirms it. The pack owns completion criteria, and
the harness owns identity, correlation, timers and durable effects. Jev can help
resolve an ambiguous target if evaluation shows fewer unnecessary exchanges.
Measure correct completions, overdue work and Twilio spend per completed
workflow separately for crew and managers.

### The daily plan belongs to the project

For “What’s the plan for Project X today?”, show the effective goals, crew
assignments and latest progress for that project and local work day, including
unfinished goals due later. The foreman’s portfolio combines these project
views. A crew member keeps using the same message thread even when the plan
changes.

**How changes become the current plan.** Record each manager instruction as a
delta against the project plan, with its source message, author, effective time
and affected goal. Apply compatible additions, explicit replacements and
cancellations once, preserving every accepted field the delta leaves untouched.
The current plan is the cumulative result of the accepted deltas. Retain earlier
revisions so a late crew report can be interpreted against the expectations in
effect when the work occurred.

If instructions conflict and the intended replacement is unclear, record the
disputed change as pending. Ask the responsible manager one question naming the
competing expectations. Keep the last accepted value visible with a pending
clarification, pause reminders and completion decisions that depend on it, and
continue tracking independent items. The manager’s answer resolves the conflict
and advances the plan revision. Re-evaluate relevant crew evidence already
received.

| Project X exchange                                                                 | What happens                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sam says “Need to get the east wall done today at Project X.”                      | Track the wall against today’s shift-end deadline and the assigned crew. Sam handles crew communication. Recording the plan produces zero crew messages.                                                    |
| Sam adds “Also get the frame checked.”                                             | Add the frame check. Keep the existing wall target, assignment and deadline.                                                                                                                                |
| Another manager says “Panels tomorrow,” while today’s wall target includes panels. | Ask Sam “Does tomorrow replace today’s panel deadline, with only the frame check due today?” Keep receiving project updates while the panel deadline is disputed.                                           |
| Ana reports “Frame checked at noon. I spent three hours on it.”                    | Attach the report to Project X, apply the authorized lead’s check to the frame milestone and record three hours once on Ana’s timesheet. The panel deadline remains a manager decision.                     |
| Sam confirms “Yes, frame today, panels tomorrow.”                                  | Apply the clarified delta, retain the completed frame check and move panels to tomorrow. Supersede any stale reminder. Sam sees the current plan and its evidence. The revision creates zero crew messages. |

**Messaging rule.** Crew members learn changes in expectations through their
normal management channels. Jentyx correlates their ordinary updates with
project, assignment, work time and milestone. Plan creation, amendment and
conflict resolution are silent to crew. A separate authorized request for a
missing fact or a clarification needed to file a worker’s report can still
produce a targeted message. A work report updates progress and timesheets
without changing manager intent.

### Manager web view

Projects opens a read-only plan and crew activity view. Keep the customer
progress report, individual ticket and timesheet workflows available for their
existing audiences. The project view reads the same canonical goals and crew
reports that WhatsApp updates. An operations manager sees projects within their
node. Distinguish an unavailable goal store, a project with zero goals and an
error loading the project.

Display accepted objectives with revision, owner, deadline and status. Show
source tickets with worker, report time and recorded hours, including
progress-only evidence. Project membership establishes which reports appear in
the feed. A goal-specific evidence link requires the evaluator’s recorded
correlation. When revision history and conflict records become available, show
accepted changes and pending manager questions separately and allow resolution
through the same policy-checked command used for a WhatsApp reply. Viewing the
page, refreshing it or resolving a plan conflict generates zero crew
announcements.

### Web Chat Bar (In-App AI Dispatcher Surface)

Users are never forced onto either WhatsApp or the web app—each person uses the
surface that is easiest in the moment. Foremen and managers working in **Jentyx
Work** can interact with the **AI Dispatcher** through a collapsible side chat
bar without switching to WhatsApp.

- **Same harness, zero Twilio routing:** Messages sent from the side chat bar
  hit an authenticated app endpoint (e.g., `POST /api/dispatcher/chat` and
  `GET /api/dispatcher/messages`) and enter the same harness pipeline
  (`System 0` → pack/foreman/concierge handlers → atomic commits →
  `turn_commitments`) with `provider = 'web_chat'` and `channel = 'web_chat'`.
- **Direct persistence & rendering (`$0` Twilio spend):** Inbound web chat
  messages and AI Dispatcher replies back to that user are persisted in Postgres
  and rendered directly in the chat bar—**never** routed through Twilio and
  unconstrained by the WhatsApp 24-hour session window.
- **Cross-party outreach still uses the recipient's channel:** When a foreman
  asks the AI Dispatcher in the web chat bar to contact a crew member (e.g.,
  asking Carlos a question or relaying a blocker decision), only that outbound
  crew ping enters the normal policy-gated outbox on the recipient's preferred
  channel (`whatsapp` or `sms`).
- **Shared session continuity:** `web_chat` shares `actor_sessions`,
  `coordination_goals`, and `turn_commitments` with WhatsApp so a foreman can
  start a conversation in the field on WhatsApp and continue it seamlessly in
  the web chat bar.

### From a foreman’s priorities to a project watchlist

At the configured start of the day or week, Jentyx opens one planning
conversation per foreman and period. For a new week it asks “What do you want
the crew to get done this week?” During an active plan it mentions outstanding
goals and asks what has changed. A foreman can also set, amend or cancel a goal
at any time. An unanswered planning prompt leaves current goals in force.

1. **Capture the delegation.** Resolve each requested outcome to a supervised
   project, accountable person or crew, due time and observable completion
   condition. Use known assignments and ask one focused question when scope or
   success is unclear. Send a short readback of what Jentyx will monitor. An
   unsupported goal stays in clarification until the foreman defines a checkable
   milestone.
2. **Observe all supervised projects.** Keep a read-only view of recent work,
   blockers, open goals and last update per project. Crew text, photos and voice
   attach to the resolved project. Labor entries with worker-stated hours feed
   that worker’s daily timesheet for the local work date. Progress-only reports
   can settle a milestone without creating labor hours. Link the goal to the
   original report so later corrections trigger re-evaluation.
3. **Follow through.** On a relevant project update or due checkpoint, compare
   current evidence with the goal. Contact the responsible person only for a
   specific outstanding action or fact, within the configured cap and quiet
   hours. Recheck before sending. Escalate blockers requiring authority, such as
   approving a delivery change, to the foreman. A project with no delegated goal
   still appears in the portfolio view. Show its last known status and use
   explicit standing rules for proactive outreach.
4. **Close the loop.** Deliver one portfolio update at the agreed checkpoint
   with completed outcomes, outstanding items, owners and decisions due. The
   foreman can ask “Where do things stand?” between updates. Record completion
   against the stated condition. When a deadline passes, report the shortfall
   and let the foreman extend, reassign or close the goal.

**Weekly example.** On Monday Sam says “Westside framing ready for inspection by
Thursday noon. Get the City Hall crew’s hours in by Friday at four.” Jentyx
records two goals. Ana’s Wednesday update “Westside framing, 3.5h, still waiting
on brackets” attaches to Westside and adds 3.5 hours to her Wednesday timesheet.
Westside remains blocked. Sam receives “Westside needs brackets before
Thursday’s inspection. Can you authorize pickup?” When the assigned lead later
confirms inspection readiness, Jentyx closes that goal. On Friday it checks City
Hall’s timesheets, contacts only the worker still missing hours, and sends Sam
the final status for both projects.

### Configurable workflow definitions

Each pack registers named workflow templates with typed parameters and existing
handlers for reading facts, checking completion and committing results. A tenant
enables a template and publishes settings within its schema. Each actual ticket
or coordination job carries the workflow ID and published revision. Roles
control who can start or answer a workflow. The same person can participate in
several workflows.

Example Construction tenant configuration, shown as YAML for readability:

```yaml
workflows:
  - template: work_log
    revision: 2
    additional_required_fields: [photo]
    prompt_style: combine_missing_fields
  - template: collect_crew_hours
    revision: 3
    scope: assigned_project_crew
    evidence: completed_work_logs
    completion: all_assigned_workers_reported
    reminder_limit: 1
    on_timeout: report_outstanding_to_requester
```

The work-log template always requires worker-stated hours. A tenant enabling the
photo requirement also needs the photo before submission. If Ana sends “3.5
hours framing on Westside,” the draft keeps her hours, project and work
description. The next prompt asks only for the photo. Its arrival runs the
existing commit handler and emits a work-log completion event. With no photo
requirement, the initial message can complete the same workflow.

For “Get today’s Westside hours,” bind the project, local work date, requester
and expected crew to the new job. Compare those workers with completed logs for
that project and date. Ana’s completion event can remove her from the
outstanding set before dispatch. A reminder limit is a ceiling across retries
and remains subject to pack caps. The event pack can use the same coordination
mechanism with required zones, eligible leads and milestone-specific READY
confirmations.

Start with pack-owned definitions in the repository and a validated per-node
override. Publish only supported fields, evidence sources, completion rules and
template keys. A new kind of evidence or business action requires a registered
pack handler. Persist the resolved revision when opening a draft or job so edits
take effect on new runs. The router, including optional Jev matching, selects
among enabled workflows and open runs. The selected definition determines which
fact is missing and whether another message is necessary.

## 2. Runtime

1. Authenticate and normalize the inbound message, timer or scheduled
   occurrence. Record its stable identity before acknowledging asynchronous
   work.
2. Resolve the actor and tenant, then try the deterministic routes below. For
   unresolved turns, a router may propose an action and candidate targets.
3. Validate the action against current membership, scope, ownership and resource
   version. Commit the domain change, consumed event and any outbound intent
   together.
4. A dispatcher claims due intents, checks current policy and sends through the
   channel adapter. Interactive confirmations, scheduled reminders and forwarded
   replies use the same dispatch rules.

### Data flow and media interpretation

```mermaid
flowchart TD
    message["WhatsApp or SMS message"] --> intake["Authenticate sender, deduplicate and retain original"]
    intake -->|Text or caption| rules["Resolve actor context and apply deterministic routes"]
    intake -->|Media with known destination| rules
    intake -->|Media requiring interpretation| media["Queue speech recognition, OCR or video frame analysis"]
    media -->|Source-linked transcript or observations| rules
    rules -->|Resolved action| gate{"Check role, scope and pack policy"}
    rules -->|Unresolved intent or target| jev["Jev evaluates scoped candidates"]
    jev -->|Proposed action| gate
    jev -->|Ambiguous| prompt["Save pending turn and propose a prompt"]
    prompt -->|Prompt dispatch| gate
    gate -->|Confirmation required| prompt
    gate -->|Denied| audit[("Decision ledger")]
    gate -->|Deferred| held[("Held delivery and release time")]
    tick["Cron or burst timer"] --> reconcile["Read due work and evaluate pack rules"]
    held -->|Due delivery| reconcile
    reconcile -->|Proposed action| gate
    gate -->|Allowed| commit["Commit authorized change and any outbound intent"]
    commit --> state[("Tickets, jobs, deliveries and sessions")]
    state -->|Current context| rules
    commit --> audit
    commit -->|Outbound intent| dispatch["Check channel eligibility, translate or use template"]
    dispatch -->|Eligible send| recipient["Worker or coordinator"]
    dispatch -->|Send result| state
    recipient -->|Reply or confirmation| message
```

| Input                   | Interpretation path                                                                                                                                            | Evidence supplied to routing                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Typed text or caption   | Preserve the original. Parse exact commands, ticket references and EN/ES quantities. Use Jev for unresolved intent or entities.                                | Original text and candidate slots with their source spans.                                                         |
| Audio                   | Queue speech recognition after durable intake. Pass the transcript through the text path.                                                                      | Audio reference, transcript and time offsets when available. Ask about an unclear quantity before recording hours. |
| Photo or document image | Attach directly when a ticket or active burst already identifies the destination. Use OCR or a vision model when the request depends on visible content.       | Image reference and extracted text or observations, with the relevant image region when available.                 |
| Video                   | Queue processing. Transcribe the audio track when present and inspect relevant frames with a vision or multimodal model when the request depends on the scene. | Clip reference and timestamped observations. Keep spoken statements distinct from visual inferences.               |

Extend the existing Groq LLM summary translation path to the recipient’s
language for cross-language relays. Preserve the source wording, check critical
numbers and ticket references, and ask for clarification when inputs disagree.
Run expensive interpretation asynchronously and correlate the result with the
original inbound receipt so a retried media job cannot repeat a business action.

**Example.** A stage lead sends a clip captioned “AV update.” A frame shows a
lit console, but the audio says “still waiting on the mic check.” Attach the
clip to the scoped AV update and surface the transcript to the producer. AV
stays outstanding. If the audio is unintelligible and readiness is required, ask
the assigned lead “Is AV ready for doors?”

Link each observation to the original message. A clip showing powered equipment
can support a progress report. The designated lead’s readiness confirmation
settles the milestone.

## 3. Routing

### System 0 — Deterministic routes

Handles unambiguous state transitions with zero model calls:

1. **MessageSid idempotency:** Deduplicate Twilio webhook retries immediately.
2. **Active pending state (`actor_sessions`):**
   - Exact `UNDO` within the short optimistic-edit window (e.g., crew work
     correction).
   - Explicit `YES` / `NO` on an armed `effect_confirm` or Hold & Release
     prompt.
   - Armed 3-minute media/hours expectation
     (`"I'm about to send a photo for #11"` → next photo attaches directly).
   - Active burst window (`DRAFTING` bucket < 60–90s old + incoming photo →
     appends directly).
3. **Explicit references & transport IDs:**
   - WhatsApp quick-reply buttons or quote-replies matching
     `provider_message_id` → direct `coordination_deliveries` correlation.
   - Explicit `#11` / `ticket 11` with clean numeric edit
     (`"#11 change to 6 hours"`).
   - Trivial greetings (`"hey"`), `"help"`, `"wrap up"`, `"stop"` / `"busy"`
     (nudge snooze).

### System 1 — Jev as the optional ambiguity router

Run the existing deterministic handlers first. On an unresolved turn, build a
short list of legal **workflow and target pairs** from the enabled pack, actor
memberships and open runs. Each candidate carries a turn-local key, a
plain-language description, a stable resource reference and its observed
revision. Examples include answering Sam’s current relay, adding hours to Ana’s
Westside draft, opening a new work log, creating a foreman goal and amending a
specific active goal. Include an explicit unclear option. When a candidate list
is incomplete, clarify the scope before automatic routing.

The model selects a candidate key. The server looks up the workflow and target
together. This prevents combining a plausible intent with an unrelated project
selected in a second question. Use a separate compound-intent signal to detect
multiple requests. Exact hours, deadlines and quotes come from source-linked
extraction or explicit user input. The active workflow validates those values.

```ts
type RouteDecision =
  | { kind: "matched"; candidateKey: string; source: "rules" | "jev" }
  | { kind: "clarify"; candidateKeys: string[]; promptKey: string }
  | { kind: "unresolved" };
```

**Resolution order.** After deduplication, bind explicit ticket IDs, prompt
buttons and quoted provider IDs to eligible resources. A bare response can
consume one compatible pending question. If an explicit reference conflicts with
a pending prompt, keep the pending prompt open and validate the explicit target.
If multiple incompatible references remain, clarify. Apply unambiguous pack
routes next. Invoke Jev only for the remaining eligible candidates when the
feature is enabled. On timeout or abstention, use the existing handler where its
normal preconditions hold, otherwise retain the input and ask one targeted
question. A clarification stores the original input and candidate keys so “the
second one” can resume the original request without making the worker repeat
hours or resend media.

**Execution boundary.** Resolve the selected key against the server-side
candidate list and re-read membership, target version and workflow state before
committing. A stale selection triggers re-evaluation. Store the routing source,
selected candidate, model/config revision and resulting effects with the
receipt. On a webhook replay, resume the committed decision. Scheduled
checkpoints already carry a goal ID and revision and go directly to
reconciliation.

#### Decision rules

Only ask questions relevant to the candidate action. Offer an explicit “none /
unclear” choice and skip empty candidate lists. A valid roster ID can still
identify the wrong Carlos. Clarify ambiguous recipients before forwarding any
text.

Use per-question results. For a choice, inspect the selected option and
confidence. For a yes/no question, read the numeric `noul` field. Establish
thresholds per action on held-out construction conversations, including Spanish
and voice transcripts. On model timeout or insufficient evidence, ask the
smallest question that resolves the turn. Use extraction when the text contains
missing structured detail.
[TypeSafe SDK contract](https://docs.typesafe.ai/introduction/quickstart)

In the parity release, an open hours draft retains its existing precedence over
an unquoted relay. For the later dual-purpose flow, a worker replying “3.5 hours
framing” to a quoted relay can have that answer forwarded. Ask “Also log 3.5
hours on #11?” before applying an inferred second action. An explicit request
for both actions may proceed after each passes its own checks. Record each
effect against the inbound event so a retry can resume either independently.

### System 2 — Narrow Generative Specialist (Groq, Only When Text Must Be Generated/Extracted)

Because **Jev does not generate text**, a tiny, fast Groq call is reserved
strictly for three narrow text-producing tasks:

1. **Edge Auto-Translation (`src/harness/translate.ts`):** Only when
   `sender.lang !== recipient.lang`. Translates outbound questions into the
   recipient's language and inbound replies back into the coordinator's language
   (always preserving the original quote alongside the translation).
2. **Complex Span / Slot Extraction:** Only when Jev flags
   `needsStructuredExtraction` (e.g., rambling multi-clause voice notes like
   _"hey tell Carlos we moved the trench to tomorrow and I did 3 hours on
   Westside—actually make it 3.5"_). Simple text (`"4 hours drywall"`,
   `"ask Carlos if inspection passed"`) is parsed deterministically with zero
   LLM calls.
3. **Optional Multi-Reply Synthesis (Events only):** Condensing 5+ verbose
   vendor replies into a 2-line Producer summary when
   `aggregation_mode === 'rollup'`.

---

## 4. Core Harness Contracts (`src/harness/types.ts`)

### Policy Verdicts

Evaluate authorization and expiry first, then confirmation, then pack timing and
caps, then channel formatting. A template can only format an eligible send.
Repeat authorization, expiry, timing and transport checks at release. Inbound
work logging bypasses outbound timing rules.

```ts
export type PolicyVerdict =
  | { decision: "ALLOW_FREEFORM" }
  | {
    decision: "USE_TEMPLATE";
    templateKey: string;
    variables: Record<string, string>;
  }
  | { decision: "DEFER"; releaseAt: Date; reason: string; autoQueue: boolean }
  | { decision: "CONFIRM"; prompt: string }
  | { decision: "DENY"; reasonCode: string; userMessage: string };
```

### Tool Risk Tiers (Unified Across Coordinator & Crew)

```ts
export type ToolRiskTier =
  | "read" // Always allowed within actor scope
  | "effect_auto" // Executes immediately if Policy Gate allows
  | "effect_undoable" // Optimistic apply + short UNDO window (e.g. crew own-work edits)
  | "effect_confirm"; // Saves pending_turn and requires explicit YES before executing

export interface ToolSpec<TArgs = unknown, TResult = unknown> {
  name: string;
  allowedRoles: string[];
  risk: ToolRiskTier;
  inputSchema: z.ZodType<TArgs>;
  confirmPrompt?: (args: TArgs, ctx: ActorContext) => string;
  execute: (args: TArgs, ctx: ActorContext) => Promise<TResult>;
  undo?: (receipt: unknown, ctx: ActorContext) => Promise<void>;
}
```

### Domain Pack Interface

```ts
export interface DomainPack {
  id: "construction" | "restoration" | "property_maintenance" | string;

  /** Resolve actor roles, node timezone, roster, scopes, open tickets & deliveries. */
  resolveContext(
    actor: ActorRef,
    now: Date,
    deps: HarnessDeps,
  ): Promise<ActorContext>;

  /** System 0 deterministic fast-path (UNDO, pending confirmations, exact commands, media bursts). */
  fastRoute(input: InboundEvent, ctx: ActorContext): FastRouteResult | null;

  /** Role-scoped intent choices passed to Jev System 1. */
  intentChoicesFor(role: string): Record<string, string>;

  /** Tools available to roles in this vertical. */
  tools: ToolSpec[];

  /** Domain policies layered on top of channel transport policies. */
  policies: PolicyRule[];

  /** Dispatch defaults (TTL, SLA escalation, aggregation, dual-purpose reply behavior). */
  dispatchDefaults: {
    ttlMinutes: number;
    slaMinutes?: number;
    onTimeout: "silent" | "notify_coordinator" | "escalate";
    aggregation: "stream" | "rollup";
    onDualReply: "forward_only" | "confirm_inferred_update";
  };

  /** Declarative cron schedules (e.g. 9:30 AM alert, 4:30 PM worker daily receipt). */
  schedules: ScheduleDefinition[];
}
```

### Channel Adapter Interface

```ts
export type SendResult =
  | { status: "accepted"; providerMessageId: string }
  | { status: "rejected"; retryable: boolean }
  | { status: "unknown" };

export interface ChannelAdapter {
  channel: "whatsapp" | "sms" | "web_chat" | "slack";
  evaluateTransportPolicy(recipient: Participant, now: Date): PolicyVerdict;
  sendFreeform(to: string, body: string): Promise<SendResult>;
  sendTemplate?(
    to: string,
    templateKey: string,
    variables: Record<string, string>,
  ): Promise<SendResult>;
}
```

### Ambient Concierge & Extensible Business Processes (`src/harness/concierge.ts`)

Beyond tickets and daily goals, the harness acts as an **Ambient Concierge**
that continuously scrubs operational drift in the background for both the
coordinator and the crew—absorbing administrative work silently and surfacing
only what needs human judgment.

Each vertical pack (`DomainPack.processes`) registers pluggable
**`ConciergeProcess`** modules (e.g., `daily_goals`, `timesheet_hygiene`,
`blocker_mediation`, and future processes such as `change_order_capture`,
`safety_checkin`, or `insurance_photo_proof`) using one narrow contract:

```ts
export type ConciergeAction =
  | { kind: "silent_fix"; key: string; apply: () => Promise<void> }
  | {
    kind: "digest_item";
    recipientId: number;
    sectionTitle: string;
    line: string;
  }
  | { kind: "nudge_batched"; intent: OutboundIntent }
  | { kind: "interrupt_now"; intent: OutboundIntent };

export interface ConciergeProcess {
  id: string;
  packId: PackId;

  /** 1. React silently to live evidence or inbound signals. */
  onSignal?(
    signal: ConciergeSignal,
    ctx: ConciergeSignalContext,
  ): Promise<ConciergeAction[]>;

  /** 2. Background scrub on cron tick — detect drift, missing facts, overdue items, daily receipts. */
  scrub?(now: Date, ctx: ConciergeScrubContext): Promise<ConciergeAction[]>;

  /** 3. Mediate a human decision back to the other party (e.g. foreman answering a blocker or CO). */
  onDecision?(
    decision: ConciergeDecisionInput,
    ctx: ConciergeDecisionContext,
  ): Promise<ConciergeDecisionOutcome | null>;

  /** 4. Contribute lines to a recipient's single scheduled digest ($0 extra messages). */
  summarizeForDigest?(
    ctx: ConciergeDigestContext,
  ): Promise<DigestSection | null>;
}
```

#### Shared Attention Budget & Messaging Cost Control

Because WhatsApp bills **per outbound message** (not message length), processes
never call Twilio directly. Every action passes through a shared
**Attention-Budget Coalescer**:

1. **`silent_fix` (\$0 outbound):** Background DB housekeeping (closing bursts,
   routing stale drafts, suppressing obsolete nudges, auto-drafting records).
   Paired with **Smart Replies**—clean crew intake, photo bursts, progress
   updates, filler (`"ok"`, `"thanks"`, `"👍"`), and worker relay replies return
   silent `<Response></Response>`.
2. **`digest_item` / `summarizeForDigest` (\$0 extra):** All active processes
   contribute lines into **one** scheduled brief per recipient (the foreman's
   afternoon portfolio digest and the crew member's single **4:30 PM daily
   receipt** verifying all tickets logged today).
3. **`nudge_batched` (1 shared message):** Non-urgent prompts emitted by
   multiple processes for the same `(nodeId, packId, recipientId, channel)` in
   the same tick are coalesced into a single concise WhatsApp message rather
   than sending N separate pings.
4. **`interrupt_now` (immediate, policy-gated):** Reserved for true blockers,
   safety issues, or authority decisions (e.g., escalating
   `"waiting on brackets"` to the foreman, and relaying the foreman's
   authorization straight back to the blocked worker via
   `blocker_mediation.onDecision`).

Adding a new business process (e.g., Change Order Capture or Safety Tailgate
Checks) requires only registering a new `ConciergeProcess` in the pack—it
automatically inherits cron scrubbing, per-recipient coalescing, digest
aggregation, quiet-hours policy, translation, and audit logging without
increasing baseline messaging volume.

---

## 5. Edge Auto-Translation (`src/harness/translate.ts`)

- **Zero overhead for same-language pairs:** Only runs when
  `sourceLang !== targetLang`.
- **Outbound (Coordinator → Crew/Vendor):** Translates the question body into
  `recipient.language` while preserving proper nouns (project names, stage/zone
  names, measurements, `#ticket` IDs).
- **Inbound (Crew/Vendor → Coordinator):** Translates the reply into
  `coordinator.language` and renders both so nuance is never lost:
  ```text
  Carlos Diaz replied to "was the trench included?":
  "Yes, finished the trench at noon" (orig: "Sí, terminamos la zanja al mediodía")
  ```
- **Graceful degradation:** If translation fails or times out, send the original
  text rather than dropping a live operational message.

---

## 6. Durable data model

The following domain tables unify coordinator state and crew session state
alongside existing domain SoR tables (`buckets`, `txns`, `co_packets`,
`projects` for Construction and adjacent field-ops packs):

### Canonical pack-agnostic goals and child jobs

To let Construction (`pack_id = 'construction'`) and adjacent field-crew
verticals (`pack_id = 'restoration'`, `pack_id = 'property_maintenance'`) share
one reconciliation engine, all core harness tables use pack-agnostic identifiers
(`node_id`, `pack_id`, `coordinator_id`, `scope_kind`, `scope_ref`) rather than
vertical-specific names (`foreman_id`, `project_id`, `work_day`):

Start from an empty database with one canonical schema baseline. M0 chooses one
migration runner for development and production. M1 creates the base project,
member, work-record and timesheet structures required by the supported
application flows, followed by the harness tables and constraints. Historical
migration chains and existing records are outside the installation path. Apply
later schema changes forward from this baseline.

Persist each delegated outcome in `coordination_goals` with a readable
`objective`, `node_id`, `pack_id`, `coordinator_id`, `scope_kind`, `scope_ref`,
`owner_id`, `workflow_template`, `workflow_revision`, local planning period,
`deadline_at`, `next_checkpoint_at`, `completion_rule`, `status`, `revision` and
`linked_evidence`. A project plan groups applicable goal revisions by tenant,
pack, scope and local planning period. A coordinator’s portfolio aggregates the
project plans they supervise. Each goal can spawn several short-lived
coordination jobs through a nullable `coordination_jobs.goal_id`. The eight-hour
Construction dispatch TTL applies to each child job. A weekly goal remains
active across shifts until completed, cancelled or overdue. Deduplicate planning
prompts by coordinator, pack and period and follow-ups by goal revision,
recipient and checkpoint. On revision or cancellation, invalidate queued
outreach for the old revision.

Track the accountable owner separately from the participating crew. For each
goal revision, retain the resolved participant IDs, their roles and the
effective time of the assignment. Reassignment advances the revision, preserves
attribution of earlier reports and invalidates unsent outreach to former
assignees. Current authorization still applies to every new read, write and
dispatch.

#### Goal lifecycle and reconciliation

| State     | Trigger                                              | Decision and durable outcome                                                                                                                                                                                                |
| --------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Draft     | A foreman delegates an outcome                       | Bind the workflow template, authorized project, accountable party, deadline in node time and accepted evidence. Persist missing fields and ask only for those needed to activate the goal.                                  |
| Active    | Scope, crew assignments and required fields resolved | Pin the template revision and persist the original delegation. Read current project evidence immediately. If the rule is already satisfied, queue the result without contacting crew. Otherwise record the next checkpoint. |
| Blocked   | An eligible update reports a dependency              | Store the blocker and its source, identify who can resolve it and deliver one decision request for that blocker. A response or corrected report re-evaluates the goal.                                                      |
| Completed | Accepted evidence satisfies the rule                 | Link the qualifying records, cancel outstanding outreach and enqueue the result once. A later evidence correction that invalidates completion creates a revision and informs the foreman.                                   |
| Overdue   | Deadline passes with an outstanding requirement      | Persist the missing facts and report them. Suspend routine reminders until the foreman extends or revises the goal.                                                                                                         |
| Cancelled | Authorized foreman cancels                           | Invalidate queued child work and retain the evidence and history.                                                                                                                                                           |

Use one reconciliation entry point for goal creation, project evidence changes,
foreman amendments and clock ticks. The report transaction stores a durable
event with the tenant, project, source record ID and revision. For labor, the
existing work transaction supplies the timesheet entry. A progress-only update
carries status or evidence independently of hours. Find affected goals by
tenant, project and evidence type. Each evaluator reads current authoritative
records and returns qualifying evidence, outstanding requirements, blockers and
a next checkpoint. Serialize commits per goal revision. Recheck the outstanding
requirement before sending a reserved nudge. A report committed before that
check suppresses the nudge. A report arriving after provider acceptance can
settle the goal while the already-sent question remains in delivery history.

**Two initial evaluators.** For hours collection, bind the expected worker set,
project and local work date when the goal opens. Count distinct expected workers
with qualifying committed work entries. Preserve the actual sum of their entries
for the result. For inspection readiness, bind the milestone and designated
lead. A progress photo or a labor entry can support the timeline. Completion
requires that lead’s explicit readiness report for the milestone. A manager
request such as “keep things moving” stays in draft until the foreman supplies
an observable outcome.

### 1. `coordination_jobs` (Coordinator Asks, Fan-Outs, Scheduled Sweeps)

| Column             | Type                        | Purpose                                                            |
| :----------------- | :-------------------------- | :----------------------------------------------------------------- |
| `id`               | `serial PK`                 | Job ID                                                             |
| `node_id`          | `integer NOT NULL`          | Tenant / organization                                              |
| `pack_id`          | `varchar(32) NOT NULL`      | `'construction'`, `'events'`                                       |
| `coordinator_id`   | `integer NOT NULL`          | Initiating coordinator (or system actor for sweeps)                |
| `kind`             | `varchar(32) NOT NULL`      | `'relay_one' \| 'fan_out' \| 'scheduled_nudge' \| 'held_dispatch'` |
| `scope_ref`        | `varchar(128)`              | Optional project / event / zone                                    |
| `prompt_text`      | `text NOT NULL`             | Original prompt in coordinator's language                          |
| `prompt_lang`      | `varchar(8) NOT NULL`       | `'en' \| 'es' \| ...`                                              |
| `aggregation_mode` | `varchar(16) NOT NULL`      | `'stream' \| 'rollup' \| 'quorum'`                                 |
| `on_timeout`       | `varchar(24) NOT NULL`      | `'silent' \| 'notify_coordinator' \| 'escalate'`                   |
| `sla_at`           | `timestamptz`               | When SLA alert / escalation triggers                               |
| `expires_at`       | `timestamptz NOT NULL`      | Hard job deadline, including held time                             |
| `idempotency_key`  | `varchar(128) UNIQUE`       | Prevents duplicate cron runs                                       |
| `status`           | `varchar(20) NOT NULL`      | `'OPEN' \| 'HELD' \| 'COMPLETED' \| 'EXPIRED' \| 'CANCELLED'`      |
| `created_at`       | `timestamptz DEFAULT now()` |                                                                    |

### 2. `coordination_deliveries` (Per-Participant Ping Inside a Job)

| Column                  | Type                              | Purpose                                                             |
| :---------------------- | :-------------------------------- | :------------------------------------------------------------------ |
| `id`                    | `serial PK`                       | Delivery ID                                                         |
| `job_id`                | `integer FK -> coordination_jobs` | Parent job                                                          |
| `recipient_id`          | `integer NOT NULL`                | Target participant ID                                               |
| `channel`               | `varchar(16) NOT NULL`            | `'whatsapp' \| 'sms' \| ...`                                        |
| `status`                | `varchar(24) NOT NULL`            | `'HELD' \| 'SENT' \| 'ANSWERED' \| 'TIMED_OUT' \| 'SKIPPED_POLICY'` |
| `policy_reason`         | `varchar(64)`                     | `'quiet_hours'`, `'outside_24h_window'`, `'daily_cap'`, `'snoozed'` |
| `release_at`            | `timestamptz`                     | Release time for `HELD` deliveries                                  |
| `outbound_text`         | `text`                            | Final translated text sent                                          |
| `outbound_lang`         | `varchar(8)`                      | Recipient language                                                  |
| `provider_message_id`   | `varchar(128)`                    | Twilio SID for reply correlation                                    |
| `reply_text`            | `text`                            | Raw participant reply                                               |
| `reply_translated_text` | `text`                            | Reply translated into coordinator's language                        |
| `sent_at`               | `timestamptz`                     |                                                                     |
| `answered_at`           | `timestamptz`                     |                                                                     |
| `sla_notified_at`       | `timestamptz`                     | Records confirmed SLA notification                                  |
| `created_at`            | `timestamptz DEFAULT now()`       |                                                                     |

### 3. `actor_sessions` (Unified Daily Session for Both Crew & Coordinators)

Replaces separate `worker_sessions` and `coordinator_sessions` with one unified
daily table scoped to node, pack and member in `nodes.timezone`:

| Column                 | Type                                      | Purpose                                                                 |
| :--------------------- | :---------------------------------------- | :---------------------------------------------------------------------- |
| `id`                   | `serial PK`                               |                                                                         |
| `member_id`            | `integer NOT NULL REFERENCES members(id)` | Either crew or coordinator                                              |
| `node_id`              | `integer NOT NULL`                        |                                                                         |
| `pack_id`              | `varchar(32) NOT NULL`                    | Active vertical                                                         |
| `session_date`         | `date NOT NULL`                           | Local work/event date in `nodes.timezone`                               |
| `pending_turn`         | `jsonb`                                   | Armed expectation (3m photo/hours), disambiguation, or `effect_confirm` |
| `last_undoable_action` | `jsonb`                                   | Short-lived UNDO receipt (`{ tool, receipt, expiresAt }`)               |
| `recent_turns`         | `jsonb`                                   | Sliding window of last 4–6 compact turns for Jev state                  |
| `recent_targets`       | `jsonb`                                   | Recently referenced members/scopes/tickets                              |
| `nudge_count`          | `integer DEFAULT 0`                       | Enforces 1 unsolicited nudge/shift                                      |
| `last_nudge_at`        | `timestamptz`                             |                                                                         |
| `snooze_nudges_until`  | `timestamptz`                             | Set to +8h on `"busy"` / `"driving"` / `"stop"`                         |
| `shift_reconciled`     | `boolean DEFAULT false`                   | Crew 4:30 PM checkpoint (cleared on later edits)                        |
| `updated_at`           | `timestamptz DEFAULT now()`               |                                                                         |

**Unique index** on `(node_id, pack_id, member_id, session_date)`. Bind each
pending confirmation to a prompt, actor, exact arguments, target version and
expiry. Consume it once in the mutation transaction. Accept a bare YES only when
there is one eligible prompt. Resolve unexpired prompts across local midnight.
Apply UNDO only while the recorded post-edit version still matches.

### Decision audit ledger

| Column             | Type                        | Purpose                                                             |
| :----------------- | :-------------------------- | :------------------------------------------------------------------ |
| `id`               | `serial PK`                 |                                                                     |
| `node_id`          | `integer NOT NULL`          | Tenant                                                              |
| `pack_id`          | `varchar(32) NOT NULL`      | `'construction'`, `'events'`                                        |
| `trigger_kind`     | `varchar(24) NOT NULL`      | `'inbound_msg' \| 'burst_close' \| 'cron_tick'`                     |
| `actor_id`         | `integer`                   | Sender or target member                                             |
| `decided_by`       | `varchar(16) NOT NULL`      | `'system_0' \| 'jev_system_1' \| 'reconciler'`                      |
| `jev_scores`       | `jsonb`                     | Exact choices, scores, and calibrated probabilities returned by Jev |
| `confidence_band`  | `varchar(16)`               | `'execute' \| 'clarify' \| 'fallback'`                              |
| `policy_verdicts`  | `jsonb`                     | Every `PolicyVerdict` issued during the tick                        |
| `effects_executed` | `jsonb`                     | Tool/dispatch IDs committed                                         |
| `latency_ms`       | `integer`                   | End-to-end turn latency                                             |
| `created_at`       | `timestamptz DEFAULT now()` |                                                                     |

Link each decision to its source receipt or scheduled occurrence and its
resulting effect keys for replay and calibration.

### Processing and delivery guarantees

- Keep a durable inbound receipt unique by provider account and message ID.
  Persist recoverable input before returning success. Serialize turns per actor
  or compare session versions on commit. A repeated webhook returns the saved
  acknowledgement or resumes pending processing.
- Persist outbound intents with a unique logical effect key, including one per
  job and recipient for an initial ping. Claim due work atomically with a lease.
  Keep provider attempt state separate from the participant’s answer state.
  Retry confirmed transient failures with bounded backoff. If a crash or timeout
  leaves provider acceptance unknown, reconcile from provider evidence or flag
  for review before retrying.
- Apply the same effect-key rule to SLA notifications and final rollups. A
  timestamp alone cannot prevent concurrent sends. Reserve the daily cap
  atomically across jobs targeting the same worker.
- Bind quoted replies to the authenticated recipient, node, active job and
  provider message. Check ticket ownership and editable state inside the write
  transaction for explicit IDs, model suggestions and undo alike.

---

## 7. Cron & Timer Execution (`runHarnessTick`)

Domain packs express scheduled work through rules that find outstanding
requirements and propose actions for policy evaluation.

```ts
export interface DesiredStateRule {
  id: string;
  /** When to evaluate in node/event local time (e.g. every tick, or at 09:30 / T-30m). */
  schedule: "every_tick" | { localTime: string } | {
    relativeToMilestoneMinutes: number;
  };
  /** Pure SQL/state check returning gaps between Observed and Desired State. */
  findGaps(now: Date, deps: HarnessDeps): Promise<ReconciliationGap[]>;
  /** Deterministic action to close each gap (always flows through Policy Gate). */
  reconcile(gap: ReconciliationGap, ctx: ReconciliationContext): ProposedAction;
}
```

Two distinct timing classes keep latency tight without abusing cron:

1. **Sub-minute / Short Burst Timers (SQS / Delayed Job Queue):**
   - Crew 60–90s photo burst close (`DRAFTING` → `PENDING_HOURS` /
     `ACTIVE_TODAY`) and async Whisper voice transcription so `/twhook` always
     acknowledges Twilio in <500ms.
2. **Minute-Scale Cron Tick (`POST /api/internal/harness/tick`, protected by
   `CRON_SECRET`):** Runs every 1–5 minutes and executes four idempotent sweeps:
   - **Drain Held Deliveries:** `status = 'HELD' AND release_at <= now` → skip
     expired jobs before sending → re-evaluate Policy Engine (e.g., 24h window /
     template check) → dispatch.
   - **SLA Timeouts & Escalations:** `SENT` deliveries past `job.sla_at` with
     `sla_notified_at IS NULL` → run `silent | notify_coordinator | escalate`.
   - **Expire Stale Jobs & Pending Projects:** Mark expired deliveries
     `TIMED_OUT`, close completed/expired jobs (emitting final rollup if
     configured), and route 4h-unresolved `PENDING_PROJECT` buckets to node
     Inbox.
   - **Evaluate Pack Schedules:** Using `nodes.timezone` per tenant:
     - Construction & adjacent field packs: `08:00` local planning check,
       `09:30` local missing-hours alert, `16:00` foreman portfolio digest, and
       `16:30` local single worker daily receipt.

---

## 8. Vertical Pack Specifications

### Pack 1: Construction (`pack_id = 'construction'`) — Primary Beachhead

- **Roles:**
  - **`crew`:** Post work text/photos/voice (`buckets` lifecycle: `DRAFTING` →
    `PENDING_HOURS` → `PENDING_PROJECT` → `ACTIVE_TODAY` → `SEALED`), correct
    own ticket (`effect_undoable` with short `UNDO`), snooze nudges, answer
    foreman relays.
  - **`foreman`:** Inherits `crew` capabilities for own labor
    (`"4 hours drywall"`, photos, `#11`), plus `read` crew/project snapshots and
    `dispatch` questions to individual workers or project crews.
- **Hard Invariants:**
  - Foreman has **no** payroll-write tool; Jev's `attemptsForbiddenWrite` noul +
    deterministic guard refuses payroll edits immediately.
  - Hours stay empty (`PENDING_HOURS`) until the worker states a number—never
    guessed or defaulted to 8h.
- **Policies:**
  - Quiet hours `18:00–06:29` in `nodes.timezone` → `DEFER(next 06:30)` for
    outbound dispatches/nudges (inbound work logs always process).
  - Construction jobs expire 8 hours after creation. Max 1 open
    relay/worker/day; max 1 unsolicited worker nudge/shift;
    `"busy"/"driving"/"stop"` snoozes 8h.
  - `onDualReply: 'confirm_inferred_update'`.

### Pack 2+: Adjacent Field-Crew Verticals (`restoration`, `property_maintenance`)

- **Shared spine:** Same
  `Company → Sites/Properties → Supervisor/Foreman → Bilingual Crew` hierarchy,
  same quiet-hours policy, same WhatsApp transport, and zero core schema
  changes.
- **Vertical differences live purely in registered `ConciergeProcess` plugins:**
  - **`restoration`:** Required before/during/after photo proof & moisture log
    checks for insurance billing, equipment/material blocker mediation,
    scope-change capture.
  - **`property_maintenance`:** Multi-property work-order hours per property,
    proof-of-completion photos, owner/PM extra-repair approvals.

---

## 9. Simulation & Eval Harness (`tests/harness/`)

Every external dependency (`clock`, `channelAdapter`, `jevClient`, `translator`,
`sql`) is injected into the harness engine:

- **Deterministic Timeline Tests (`vitest`):** Script full multi-party days
  (7:00 AM crew photo burst → 1:00 PM foreman fan-out → bilingual dual-purpose
  worker reply → 4:30 PM worker daily receipt → 8:30 PM quiet-hours hold →
  expiry at 4:30 AM with an 8h TTL; a separate 11:00 PM hold releases at 6:30
  AM; plus 2-way blocker mediation) in milliseconds.
- **Jev Calibration Benchmarks:** Replay real anonymized WhatsApp & Whisper
  voice transcripts against live `@typesafe-ai/sdk` to tune confidence
  thresholds (`auto-execute` vs `clarify` vs `System 2 escalate`) and measure
  both forbidden writes accepted and legitimate own-work edits refused.

---

### Acceptance and rollout decisions

| Replay or experiment                                                              | Acceptance observation                                                                                                        |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Known project, stated hours, one complete crew report                             | One project-linked work entry appears on the worker’s local-date timesheet. Redelivery and restart preserve that outcome.     |
| Two open tickets, “3.5 on the trench,” followed by “the second one” when needed   | A single eligible ticket receives the hours. An ambiguous first turn has zero writes. Resolving it reuses the original value. |
| Weekly goal crosses midnight and a reminder races an independent report           | The same goal survives the session boundary. A satisfied requirement at the pre-send check suppresses dispatch.               |
| Goal owner changes or a foreman loses project scope while a prompt is outstanding | Revalidation prevents a stale confirmation or reminder from acting under the previous assignment.                             |
| Jev unavailable                                                                   | Closed questions, explicit updates, timers and goal completion continue. Unresolved reports remain recoverable.               |

Baseline with the current handlers. Replay ambiguous turns with the candidate
set as it existed at receipt time, then shadow Jev without dispatch or writes.
Label correct targets, abstentions, mistaken writes and unnecessary prompts by
workflow and language. Compare Twilio spend per correctly completed ticket or
manager goal, completion by deadline and incorrect forwards or edits. Count
unresolved runs alongside completed runs. Enable Jev separately for each routing
use case only when observed outcomes justify it. Keep a per-node switch to
return new turns to the existing handlers.

## 10. Implementation sequence for a fresh install

Preserve live `/twhook` behavior, `workerConversation.ts`, and
`tests/foreman-agent.test.ts` at every step:

1. **Establish Construction parity.** Capture webhook outcomes for hours drafts,
   quoted and unquoted replies, media bursts and a working foreman. Keep the
   existing foreman submodule entry points as well as the index facade. The
   tests and worker conversation currently import submodules directly.
2. **Bootstrap durable dispatch.** Apply the canonical baseline to an empty
   disposable database, create a test tenant and crew, then exercise one relay
   end to end. Verify a repeated migration-runner invocation recognizes the
   applied baseline and preserves the newly created records.
3. **Exercise the failure paths.** Replay duplicate webhooks, concurrent ticks,
   worker failure after provider acceptance, two overlapping confirmations, undo
   after a later edit and release after expiry. Verify one logical effect per
   action, recoverable uncertain sends and unchanged ownership on every denied
   edit. Exercise SQL uniqueness and concurrent claims against a real test
   database.
4. **Enable assisted routing incrementally.** Shadow Jev without effects,
   measure wrong-recipient forwards, incorrect ticket writes, clarification rate
   and latency by language and action. Review disagreements against labeled
   examples before enabling individual actions. Keep deterministic routes
   available during outages. Add translation, dual-purpose confirmations,
   fan-out and schedules incrementally.
5. **Ship the foreman sidekick across two projects.** Enable planning prompts,
   durable goals, project-update reconciliation, 2-way blocker mediation, 4:30
   PM crew receipts, and a portfolio digest. Replay the weekly example across a
   restart. Verify the Wednesday timesheet, the blocked milestone, suppression
   of obsolete reminders and a final status for each project.
6. **Expand via adjacent field-crew packs & accounting integrations.** Add
   QuickBooks/payroll export, Change Order capture (`ConciergeProcess`), and
   adjacent packs (`restoration`, `property_maintenance`) on the same canonical
   tables with zero core schema changes.

## 11. Worked use cases

These traces describe expected behavior for simulation. Times are local to the
node. Each scenario starts independently. Message text is illustrative.

### A. A worker sends three photos before reporting hours

1. At 07:00, Ana sends a photo from her assigned Westside project. The webhook
   records the inbound SID. The Construction pack opens draft #11 with Westside
   already resolved. Two more photos arrive during the active burst. System 0
   appends each to #11. A webhook retry carrying the second photo’s SID resolves
   to its existing receipt.
2. When the burst closes, #11 moves from `DRAFTING` to `PENDING_HOURS`. The
   dispatcher delivers “How many hours on Westside #11?” Ana replies “3.5
   hours.” The open draft resolves the target. The transaction checks ownership
   and editability, records 3.5 hours and advances #11 to `ACTIVE_TODAY`.
3. Ana sends “#11 change to 4 hours.” System 0 applies the own-ticket edit and
   saves the prior value, post-edit version and undo deadline. Ana immediately
   sends “UNDO.” The version matches, so the transaction restores 3.5 hours,
   consumes the receipt and acknowledges “#11 restored to 3.5 hours.”

**Simulation check.** One ticket contains three distinct photos and 3.5 hours.
Replaying the edit’s original SID after UNDO leaves the restored value intact.
See sections 3, 6 and 7.

### B. A foreman asks Carlos a question while Carlos has an open draft

1. Sam sends “Ask Carlos how long framing took.” Two crew members named Carlos
   are in scope. The assisted router proposes a relay with an ambiguous
   recipient. The harness stores the pending selection and asks Sam “Carlos Díaz
   or Carlos Ruiz?” The question stays within Sam’s thread until he selects
   Díaz.
2. On selection, the harness rechecks crew membership and the relay cap, then
   creates one job and one delivery. The adapter permits freeform WhatsApp
   messaging in this example. Carlos Díaz receives “¿Cuánto tiempo tomó el
   trabajo de entramado?” The accepted provider message ID identifies his
   delivery.
3. Carlos quotes that ping and replies “3.5 horas.” System 0 matches the quote
   to his active delivery. The harness records the original reply, marks the
   delivery `ANSWERED` and queues the forward. Sam sees “Carlos Díaz: 3.5 hours
   (original: 3.5 horas).”
4. In the assisted rollout, Carlos also has an editable framing draft #11. The
   pack asks “¿Registrar también 3.5 horas en #11?” A single eligible
   confirmation binds his “YES” to that ticket, value and version. The
   transaction consumes the prompt and records the hours. If the ticket has
   since been sealed, the harness reports that the edit could not be applied.
   Sam’s forwarded answer still stands.

**Simulation check.** Ruiz receives zero messages. Replaying the quoted reply
produces one forward in total. As a separate parity fixture, send the same hours
as an **unquoted** answer with an open hours draft. The existing draft takes
precedence. See sections 3–6 and 10.

### C. A working foreman edits a ticket by number

Sam sends “#19 change to 6 hours.” System 0 extracts the ticket ID and hours.
The Construction tool checks the owner inside the write transaction. When #19
belongs to Sam and is editable, it records the edit and an undo receipt. Run the
same input with #19 owned by Ana. The ownership check returns `DENY`, and Sam
sees “Only Ana can change her hours on #19.”

**Simulation check.** The denied case preserves Ana’s ticket, associated hours
and Sam’s previous undo receipt. Crew supervision grants Sam access to scoped
snapshots and relay requests. See sections 4, 6 and 8.

### D. A quiet-hours hold reaches the morning dispatch tick

Run each row with a fresh worker, an eight-hour TTL, a confirmed hold if
required, and ticks at the times shown. Both requests receive `DEFER` with
release at 06:30.

| Request | Morning trace                                                                                                                                                                                         | Observable outcome                                                                   |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 20:30   | The job expires at 04:30. The expiry sweep marks it `EXPIRED` and the delivery `TIMED_OUT`. A delayed sweep still checks expiry before dispatch.                                                      | The worker receives zero pings.                                                      |
| 23:00   | At 06:30 the job remains valid until 07:00. The dispatcher rechecks scope, cap, snooze and channel eligibility. Assume the freeform window is closed and an eligible localized template is available. | One accepted template send records the provider ID and moves the delivery to `SENT`. |

**Crash variant.** In the second row, interrupt the dispatcher after provider
acceptance and before it records the result. The expired lease exposes an
uncertain attempt. The next tick reconciles provider evidence or flags the
attempt for review. It cannot blindly resend. See sections 4, 6 and 7.

## The 3 Best Adjacent Verticals (95%+ Same Engine)

All three share the exact same spine as Construction (Company → Sites/Properties
→ Supervisor/Foreman → Bilingual Crew → Photos + Hours + Blockers + Extra-Work
Approvals → Payroll/Billing):

| Rank | Adjacent Vertical                                                                                    | Why It Fits Your Exact Harness                                                                                                                                        | Commercial Advantage                                                                                                                               |
| ---- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Restoration & Insurance Cleanup (water/fire/mold — Servpro-style & independents)                     | Identical bilingual crews + project leads; heavy WhatsApp photo bursts, daily labor logs, equipment/material blockers, scope changes.                                 | Highest urgency & willingness to pay: insurance adjusters literally refuse payment without timestamped before/during/after photos and labor proof. |
| 2    | Property Management / Commercial Maintenance & Landscaping (HOA, multifamily, commercial facilities) | One supervisor runs roving bilingual crews across 15–40 properties/week; work-order hours per property, proof-of-completion photos, owner approvals on extra repairs. | Highest recurring predictability: year-round multi-property contracts (no boom/bust project gaps).                                                 |
| 3    | Solar / Roofing / HVAC / EV Field Installers                                                         | Site lead + install crew, inspection-readiness milestones (already built!), permit/material blockers, install proof photos, hours per address.                        | High ticket value and near-identical milestone/inspection vocabulary to Construction.                                                              |

## 12. Tools Catalog

Every capability in the coordination harness follows the unified `ToolRiskTier` contract (`read`, `effect_auto`, `effect_undoable`, `effect_confirm`) and flows through authorization, scope validation, and the Policy Gate. Outbound messages never bypass the durable outbox.

### 12.1 System 2 — Foreman AI Dispatcher Function Tools (`src/services/foremanAgent/qa.ts`)

Invoked by the narrow System 2 assistant (`GENERAL_MODEL=openai/gpt-oss-20b`, max 3 tool-call rounds, 8s timeout) when a foreman asks a freeform question or uses natural phrasing that falls through deterministic System 0 rules.

| Tool Name | Risk Tier | Allowed Roles | Parameters | Purpose & Policy Constraints |
| :--- | :--- | :--- | :--- | :--- |
| `list_crew` | `read` | `foreman` | `{}` | Lists active crew members assigned to this foreman (or unassigned in the company): name, language, today's logged hours, and projects. |
| `get_crew_status` | `read` | `foreman` | `{ project_name?, worker_name? }` | Returns today's crew hours, ticket counts, projects, and missing-hours drafts (`PENDING_HOURS`). Optional project/worker substring filters. |
| `list_projects` | `read` | `foreman` | `{}` | Lists active non-inbox projects for the foreman's company. |
| `get_goals` | `read` | `foreman` | `{}` | Reads active daily/weekly `coordination_goals` and progress across the foreman's supervised projects. |
| `get_recent_tickets` | `read` | `foreman` | `{ project_name?, worker_name? }` | Lists today's work-log tickets (`buckets`) with summary, hours, project, worker, and lifecycle status. |
| `relay_to_worker` | `effect_auto` | `foreman` | `{ worker_name, question }` | Sends a policy-gated message, question, or ticket-update instruction (e.g., *"add more details to #12"*) to one crew member via the durable outbox. Enforces quiet hours, 1-relay/shift cap, snooze, 24h WhatsApp window, and auto-translation. |
| `relay_to_project_crew` | `effect_auto` | `foreman` | `{ project_name, question }` | Fans out a policy-gated message/question to crew on a named project, or pass `project_name: "all"` to broadcast to the entire active crew. |
| `create_goal` | `effect_auto` | `foreman` | `{ timeframe: "today" \| "this_week", objective }` | Creates a tracked `coordination_goals` record through the policy-gated goal planner (`goalTurn`). Produces zero unsolicited crew messages. |
| `handoff_to_work_log` | `read` | `foreman` | `{ reason? }` | Signals that the foreman is logging their **own** field work rather than asking a question or dispatching crew, handing the turn back to the crew work-log pipeline. |

---

### 12.2 System 0 — Deterministic Coordinator Commands (Zero-LLM)

Matched before any model call with zero AI token cost (`src/services/foremanAgent/classify.ts`, `goals.ts`, `crewOnboarding.ts`, `handle.ts`).

| Command / Tool | Risk Tier | Allowed Roles | Trigger Examples (EN / ES) | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `crew_status` | `read` | `foreman` | `"status"`, `"who's missing hours"`, `"how's Westside"`, `"quién falta"` | Formats today's crew hours, active projects, and missing-hours drafts from Postgres. |
| `end_of_day` | `read` | `foreman` | `"wrap up"`, `"eod"`, `"cierre"` | Renders end-of-day crew summary with explicit disclaimer that payroll is not locked until seal. |
| `ask_worker` | `effect_auto` | `foreman` | `"ask Carlos ..."`, `"tell rv to update #12"`, `"@rv ..."`, `"rv: ..."`, `"let Carlos know ..."` | Creates a `coordination_jobs` (`relay_one`) + `coordination_deliveries` + `OutboundIntent` through the Policy Gate and auto-translator. |
| `collect_project_status` | `effect_auto` | `foreman` | `"ask the Westside crew ..."`, `"let the team know ..."`, `"tell everyone ..."` | Creates a `fan_out` job targeting workers on the named project or the full active company crew (`projectName = 'all'`). |
| `plan_goal` | `effect_auto` | `foreman` | `"Today: finish east wall"`, `"This week: Westside ready Thu"`, `"Hoy: ..."`, `"Esta semana: ..."` | Creates/reconciles a scoped `coordination_goals` entry with local deadline & checkpoint; silent to crew. |
| `view_goals` | `read` | `foreman` | `"goals"`, `"projects"`, `"where do things stand"`, `"mis metas"`, `"proyectos"` | Returns portfolio summary of active goals, blockers, and today's project hours. |
| `complete_goal` | `effect_auto` | `foreman` | `"goal done #3"`, `"meta cumplida #3"` | Marks goal `#3` completed and cancels obsolete follow-ups. |
| `cancel_goal` | `effect_auto` | `foreman` | `"cancel goal #3"`, `"cancelar meta #3"` | Marks goal `#3` cancelled and invalidates queued outreach. |
| `onboard_crew_member` | `effect_auto` | `foreman` | `"Add Juan Perez +12025550123 to Westside"`, vCard attachment, `"Job: #2"` | Activates/assigns a worker to the foreman & active project (transactional `members` upsert + 30-min `foreman_contact_drafts` when project is omitted). |
| `greeting` / `help` | `read` | `foreman` | `"hi"`, `"hola"`, `"help"`, `"ayuda"` | Returns localized greeting/planning prompt or concise command reference. |
| `refuse_payroll_edit` | `DENY` | `foreman` | `"change Carlos's hours to 6"` | Hard-refuses editing another worker's hours from chat; directs the worker to text their own correction or OM to edit in the web app. |

---

### 12.2b Modular Chat Support Tools Registry (`src/services/chatTools/`)

Shared across both WhatsApp/SMS (`src/controllers/webhook.ts`) and the Web Chat Bar (`src/controllers/dispatcherChat.ts`) through `runChatTools()` in `src/services/chatTools/registry.ts`. Every tool is isolated in its own module under `src/services/chatTools/tools/` and declares `id`, `riskTier`, `allowedRoles`, and `priority` (RBAC is enforced uniformly by the registry):

| Tool ID | Module | Risk Tier | Allowed Roles | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `foreman.pending_action` | `tools/pendingConfirmation.ts` | `effect_confirm` | `worker`, `foreman` | Resolves 5-min `YES`/`NO` destructive confirmations and native WhatsApp Location Pin geofence drops (redirects workers to receipt link). |
| `chat.location_consent` | `tools/locationConsent.ts` | `effect_auto` | `worker`, `foreman` | `LOCATION ON` / `LOCATION OFF` / `UBICACION ON` / `OFF` privacy consent toggle. |
| `chat.translate` | `tools/translate.ts` | `read` | `worker`, `foreman` | Quote-reply (via `outbound_message_log`) and inline EN ↔ ES translation (`GENERAL_MODEL`, cost-tracked). |
| `chat.language_preference` | `tools/languagePreference.ts` | `effect_auto` | `worker`, `foreman` | Persistent EN/ES chat language switch (`Speak Spanish`, `Habla inglés`). |
| `chat.worker_self_service` | `tools/workerSelfService.ts` | `read` | `worker`, `foreman` | `My hours` / `TOTAL` / `TOTAL HOY`, `My tickets`, and `Show #id` (own tickets for workers, any company ticket for foremen). |
| `chat.site_directory` | `tools/siteDirectory.ts` | `read` | `worker`, `foreman` | `My sites` and `Address for <site>` (street address + Google Maps link). |
| `chat.help` | `tools/help.ts` | `read` | `worker`, `foreman` | Role-aware EN/ES command reference. |
| `foreman.crew_onboarding` | `tools/crewOnboarding.ts` | `effect_auto` | `foreman` | Text crew onboarding (`Add Juan Perez +12025550199 to Westside`) and pending contact-draft site replies on both WhatsApp and Web Chat Bar. |
| `foreman.crew_roster` | `tools/crewRoster.ts` | `effect_confirm` | `foreman` | `Move <worker> to <site>`, `Move everyone from <A> to <B>`, and `Remove <worker>` (arms 1-step `YES` confirm). |
| `foreman.site_management` | `tools/siteManagement.ts` | `effect_confirm` | `foreman` | `New site` (auto-geocoded), `Update address`, `Set radius`, `Add alias`, `Set pin`, and `Close site` (arms 1-step `YES` confirm). |

#### Tier 2 Unified Context-Aware LLM Tool Router & Configurable Context Dial (`src/services/chatTools/memory.ts`, `llmRouter.ts`)

- **Configurable Context Window Dial (`0–30` messages):** Stored per company in `nodes.chat_context_messages` (migration `0014_chat_context_dial.sql`, editable in Nodes UI & `PUT /api/nodes/:id`, fallback `CHAT_CONTEXT_MESSAGES` env var, default `8`). `0` runs stateless; `N > 0` injects the last `N` messages from `chat_conversation_turns` (including `[voice]` transcripts and `[photo]` markers) into both the Unified Smart Chat Router and Foreman System 2 QA.
- **Compact Working-Memory Packet (`buildWorkingMemoryPacket`):** Combines the dialed rolling turns with live state (actor role, language, 3h MRU site, active site names, last 4 tickets with raw text/flags/GPS status, and any pending `YES/NO` confirmation).
- **Tier 2 Fallback (`runSmartChatRouter`):** Any non-filler conversational or ambiguous message that does not match a high-precision Tier 1 fast path or concrete work log routes to `GENERAL_MODEL` with **role-filtered tool schemas** (workers only receive worker-safe tools; RBAC and `YES/NO` destructive confirmations remain strictly enforced in TypeScript code).

---

### 12.3 System 0 — Deterministic Crew & Working-Foreman Tools (`src/harness/system0.ts`, `src/harness/crew.ts`)

Available to every active crew member and to working foremen logging their own labor.

| Command / Tool | Risk Tier | Allowed Roles | Trigger / Condition | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `single_scope_work_log` | `effect_auto` | `crew`, `foreman` | Text/media with explicit hours (`"4 hours drywall"`, `"3.5h framing"`) or progress/blocker update | Creates or updates own `buckets` ticket and syncs `txns` timesheet. Resolves project via explicit mention → single assigned project → **3-hour MRU project cache** (`project_confirmed_at`) → project picker prompt (`PENDING_PROJECT`). |
| `photo_burst` | `effect_auto` | `crew`, `foreman` | Media arriving within 60–90s of an open `DRAFTING` bucket | Appends media directly to the active draft without creating duplicate tickets; burst close prompts for hours if still missing. |
| `open_hours_draft` | `effect_auto` | `crew`, `foreman` | Bare/stated hours (`"3.5"`, `"4 hours"`) with one open `PENDING_HOURS` draft | Attaches hours to the open draft, transitions to `ACTIVE_TODAY`, and syncs timesheet. |
| `explicit_ticket_edit` | `effect_undoable` | `crew`, `foreman` | `"#11 change to 4 hours"`, `"ticket 11 5h"` | Verifies ownership & editable state inside the write transaction, updates hours, and stores a short-lived `last_undoable_action` receipt. Refuses edits on another worker's ticket or sealed tickets. |
| `explicit_ticket_media` | `effect_auto` | `crew`, `foreman` | Photo/audio referencing `#11` | Attaches media directly to owned editable ticket `#11` and queues async media copy/vision validation. |
| `arm_media_expectation` | `effect_auto` | `crew`, `foreman` | `"sending a photo for #11"` | Arms a 3-minute `expectation` (`MEDIA`) in `actor_sessions.pending_turn` so the next photo binds directly to `#11`. |
| `undo` | `effect_auto` | `crew`, `foreman` | `"UNDO"` / `"deshacer"` within undo window | Restores previous hours/state only if the ticket's post-edit revision still matches; consumes receipt. |
| `confirm_yes` / `confirm_no` | `effect_confirm` | `crew`, `foreman` | `"YES"` / `"NO"` / `"SÍ"` on a single pending `effect_confirm` | Executes or cancels the bound action (e.g., dual-purpose hours logging after a quoted relay reply) after revalidating revision & ownership. |
| `disambiguation_resolved` | `effect_auto` | `crew`, `foreman` | `"1"`, `"the second one"`, `"el primero"`, or project name on an active `disambiguation` / `PENDING_PROJECT` prompt | Resumes the preserved original text/media/hours against the selected candidate without making the worker repeat themselves. |
| `quoted_delivery` | `effect_auto` | `crew`, `foreman` | WhatsApp quote-reply matching `coordination_deliveries.provider_message_id` | Marks delivery `ANSWERED`, translates reply if needed, forwards to coordinator, and optionally arms `effect_confirm` if hours were also stated. |
| `snooze` | `effect_auto` | `crew`, `foreman` | `"busy"`, `"driving"`, `"stop"`, `"ocupado"`, `"manejando"` | Sets `actor_sessions.snooze_nudges_until = now + 8h` so automated nudges/relays pause cleanly. |
| Deterministic Signal Extractors | `read` | internal | Every inbound crew turn | Zero-LLM parsers for EN/ES hours (`extractStatedHours`), blockers (`extractBlockerSignal` — reported & resolved), milestone readiness (`extractReadinessSignal`), and clean task summaries (`extractWorkSummary`). |

---

### 12.4 System 1 & Specialist AI Tools (Metered via `costTracker`)

Only the 4 active Groq models plus OpenRouter Jev and Twilio channels are metered in `usage_events` (`src/services/costTracker.ts`).

| Specialist Tool | Provider & Model (Env Var) | Implementation | Purpose & Guardrails |
| :--- | :--- | :--- | :--- |
| **Jev Ambiguity Router** | OpenRouter (`typesafe/jev-latest`, `OPENROUTER_API_KEY`) | `src/harness/jevOpenRouter.ts`, `src/harness/routing.ts` | Evaluates scoped candidate lists (`targetCandidate` choice + `attemptsForbiddenWrite`, `isCompoundIntent`, `needsStructuredExtraction`, `isWorkLogReport` nouls). 800ms timeout; falls back to targeted clarification on timeout/outage/abstention. Never invents targets outside the server-built candidate list. |
| **Vision & Evidence Validator** | Groq (`VISION_MODEL=qwen/qwen3.6-27b`) | `src/harness/media.ts`, `src/services/fastIntakeService.ts` | Copies Twilio media to durable storage, extracts non-generic work summary when caption is blank/generic, and cross-checks photo vs. worker text. Flags discrepancies (`is_flagged = true`, `flag_type = 'media_mismatch'`) for manager review without altering worker-stated hours or falsely marking Change Orders. |
| **Voice Note Transcription** | Groq (`WHISPER_MODEL=whisper-large-v3`) | `src/services/transcribe.ts` | Downloads Twilio audio with Basic auth and transcribes via Whisper (`verbose_json` for exact duration metering), feeding the transcript into the standard text routing path. |
| **Edge Auto-Translation** | Groq (`GENERAL_MODEL=openai/gpt-oss-20b`) | `src/harness/translate.ts` | `translateOutbound` & `translateInboundReply` — runs only when `sourceLang !== targetLang`, preserves `#ticket` IDs and proper nouns, attaches original quote on inbound relays, and degrades gracefully to original text on timeout. |
| **Text-to-Speech (Reserved)** | Groq (`TTS_MODEL=canopylabs/orpheus-v1-english`) | `src/services/costTracker.ts` (`per_1m_chars`) | Registered in `provider_rates` for optional voice-reply workflows. |

---

### 12.5 Ambient Concierge Processes & Cron Tick Sweeps

Registered per `DomainPack` (`src/harness/pack.ts`) and executed by `runHarnessTick` (`POST /api/internal/harness/tick`, protected by `CRON_SECRET`, `src/harness/tick.ts`).

| Process / Sweep | Implementation | Trigger | Behavior |
| :--- | :--- | :--- | :--- |
| `daily_goals` | `src/harness/processes/construction.ts` | Live evidence (`onSignal`) & cron (`scrub`) | Silently re-evaluates affected `coordination_goals` (`collect_crew_hours`, `inspection_readiness`), completes satisfied goals, suppresses obsolete nudges, and reports overdue gaps. |
| `timesheet_hygiene` | `src/harness/processes/construction.ts` | Cron (`16:30–18:00` local) | Consolidates all active labor tickets committed today per worker into **one** end-of-day verification receipt (`nudge_batched`, `$0` extra messages per ticket). |
| `blocker_mediation` | `src/harness/processes/construction.ts` | Foreman reply (`onDecision`) | When a foreman replies with instructions while a supervised goal is `blocked`, automatically relays the authorization back to the blocked worker without requiring an explicit `"ask <name>"` command. |
| **Drain Held Deliveries** | `src/harness/tick.ts`, `src/harness/delivery.ts` | Every tick | Claims due `HELD` intents atomically with lease, skips expired jobs, re-runs Policy Gate (quiet hours / 24h template check), and dispatches via channel adapter. |
| **SLA & Job Expiry Sweep** | `src/harness/tick.ts` | Every tick | Fires idempotent SLA notifications (`silent \| notify_coordinator \| escalate`), marks expired deliveries `TIMED_OUT`, closes expired jobs, and routes 4h-unresolved `PENDING_PROJECT` tickets to Inbox. |
| **Async Media Worker** | `src/harness/media.ts` (`processDueMediaJobsFromSql`) | Webhook async / tick | Claims leased `media_jobs` (max 3 attempts), copies media to Supabase Storage, runs Vision summary/mismatch check, and enriches `EvidenceEvent` without mutating hours. |
| **Scheduled Prompts & Digests** | `src/harness/tick.ts`, `src/harness/concierge.ts` | Node local time (`nodes.timezone`) | Morning planning prompt (`08:00`), missing-hours check (`09:30`), afternoon foreman portfolio digest (`16:00`, aggregating `ConciergeProcess.summarizeForDigest`), and crew daily receipt (`16:30`). |

---

### 12.6 Surface, Admin & Observability Endpoints (`src/app.ts`)

| Endpoint Group | Auth Scope | Purpose |
| :--- | :--- | :--- |
| `POST /twhook`, `POST /api/twilio/status` | Twilio webhook | Inbound WhatsApp/SMS webhook intake and delivery status/cost callback reconciliation. |
| `GET/POST /api/dispatcher/messages`, `/api/dispatcher/chat` | `OM` / `SU` | In-app Web Chat Bar surface (`channel = 'web_chat'`, `$0` Twilio spend) sharing session & goal state with WhatsApp. |
| `GET /api/projects/:id/coordination`, `GET /api/crew/overview` | `OM` / `SU` | Read-only project goal/evidence coordination view and crew activity overview. |
| `GET/POST/PUT/DELETE /api/members` | `OM` / `SU` | Crew directory CRUD including `memberKind` (`foreman \| worker`) promotion and `foremanMemberId` assignment. |
| `GET/PUT/POST /api/worklog/*`, `/api/timesheets/*`, `/api/copackets/*`, `/api/rate-cards/*` | `OM` / `SU` | Ticket review/flag resolution, timesheet approval & CSV export, Change Order PDF packet generation, and rate card management. |
| `GET/PUT/POST /api/costs/*` | `SU` only | Per-conversation and per-interaction COGS dashboard, provider rate card editor, and Twilio spend reconciliation. |
| `GET/POST /api/internal/harness/tick` | `CRON_SECRET` | Idempotent cron entry point running all sweeps, concierge scrubs, and scheduled dispatches. |

---

### 12.7 Intentionally Absent Tools (Hard Safety Invariants)

The harness deliberately exposes **no** tool for any of the following operations:

1. **Cross-worker payroll edits from chat:** Neither System 0, Jev System 1, nor System 2 QA has a tool to edit another worker's hours (`refuse_payroll_edit` + write-transaction ownership check).
2. **Defaulting or guessing hours:** No tool may invent or default `8h` when a worker omits hours; tickets stay `PENDING_HOURS` until worker-stated hours arrive.
3. **Un-gated outbound sends:** No process, LLM tool, or controller sends operational follow-ups straight to Twilio without an `OutboundIntent`, idempotency `effectKey`, and Policy Gate verdict.
4. **Auto-approving Change Orders or payroll:** AI vision validation and foreman EOD wrap-ups can flag inconsistencies (`media_mismatch`) or summarize hours, but final approval remains a human Office Manager action.
