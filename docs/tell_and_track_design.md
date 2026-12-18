# Jentyx Field — Tell and Track

**Status** — Implemented and tested locally with simulated delivery. See the [execution tracker](./tell_and_track_tracker.md), [goal linking design](./fluid_goal_linking_design.md) and [Spanglish demo](./chat-test-samples-spanglish.md).

**Decision** — Use one action planner and one executor for WhatsApp and web chat. The planner determines what Jose asked for and who may see each line. The executor saves the work, combines compatible lines for each recipient, enforces delivery policy and produces one receipt. Retries resume the saved plan.

## 1. What the Field Lead should experience

A Field Lead wearing gloves should be able to give several instructions in one voice note. The same words typed in WhatsApp or web chat should produce the same plan.

> Tell Carlos to finish the electrical rough-in at Hillsdale today, tell Ana to fix the back gate at Westside, and let the team know inspection is at 2.

Assume Carlos, Ana and Luis are the entire eligible crew, both sites exist and all sends succeed. Jose gets **one receipt** in spoken order.

```text
Hillsdale · Saved #4 — Finish the electrical rough-in today.
Carlos · Sent the rough-in instruction.
Westside · Saved #5 — Fix the back gate today.
Ana · Sent the gate instruction.
Team · Sent “Inspection is at 2” to all 3, including Carlos and Ana.
```

These are **three clauses, five logical actions and three outbound crew messages**. A logical action is one goal creation, status change, direct relay, crew broadcast or own-work handoff. A broadcast can reach many phones. Carlos and Ana each receive the inspection notice alongside their own assignment.

| Recipient | Instruction content, before the usual sender attribution |
| --- | --- |
| Carlos | Finish the electrical rough-in at Hillsdale today. Inspection is at 2. |
| Ana | Fix the back gate at Westside. Inspection is at 2. |
| Luis | Inspection is at 2. |

Only Jose receives the receipt. Office should see the original turn in the dispatcher thread and the two asks under the correct sites in Goals and Plan & Activity. Later crew evidence goes through the existing goal linker. A sent message does not establish that the work is complete.

## 2. Evaluation

Running each handler as soon as a clause is recognized would open a relay for Carlos before the system knows he also needs the inspection notice. The existing relay limit could then block that notice. Planning the whole note first lets the executor preserve the limit, deliver both lines together and keep dispatch text out of Jose’s work log.

### Pros

- **Less field friction.** A single assignment can save a trackable ask and notify the worker without a second recording. No extra confirmation for clear instructions.
- **Better accountability.** Jose can distinguish a saved ask from a message that was held or failed. Office can follow the work even when delivery fails.
- **Reuse of existing behavior.** Standalone voice transcription, site goals, delivery policy, crew logging and later evidence linking already exist. A deterministic splitter can be tested without a model or audio service.
- **Independent progress.** An unresolved worker need not prevent a known site ask or the next instruction from succeeding.

### Cons and mitigations

| Cost or risk | Consequence | Design response |
| --- | --- | --- |
| Speech lacks punctuation and may mix languages | A greedy relay can send Ana’s job to Carlos | Require a clear boundary and separate recipient spans. Clarify an uncertain span before sending it. |
| Save plus send changes the old one-line relay behavior | Questions, reminders or duplicates can clutter the plan | Require a concrete deliverable and a resolved site. Reuse active asks and report “already tracking”. |
| Individual and team audiences overlap | A second relay may be suppressed. Combining unrelated questions also makes replies ambiguous. | Combine compatible instructions and notices only. Keep ticket references and independent questions separate under existing relay limits. |
| An eight-action cap does not bound recipients | A large broadcast can delay the webhook or overflow the reply | Persist delivery work, limit synchronous dispatch and summarize counts. Never claim queued work was sent. |
| Partial success makes retries harder | A timeout can repeat a goal, message or payroll write | Persist stable action identities and results. Resume unfinished work and replay the original receipt. |
| Mixed labor and dispatch share one input | An early handoff can swallow dispatches or record someone else’s hours | Isolate one explicit self-report, use a separate child receipt and let the parent own the final reply. |

## 3. Implementation review before Tell and Track

| Area | Original behavior | Required change |
| --- | --- | --- |
| Entry points | [Webhook](../src/controllers/webhook.ts) transcribes the first audio attachment when text is empty. It and [web chat](../src/controllers/dispatcherChat.ts) run registered tools and System 0/Jev before the foreman handler. | Preserve transcription and existing controls. A recognized list needs a route through both controllers. Jev’s [compound clarification](../src/harness/routing.ts) can currently end a foreman turn too. |
| Foreman | [handle.ts](../src/services/foremanAgent/handle.ts) tries a whole-note goal command before [classification](../src/services/foremanAgent/classify.ts). A single relay can consume the rest of the note. | Plan before either whole-note match. Include a single qualifying assignment as a two-action case. |
| Goals | [goals.ts](../src/services/foremanAgent/goals.ts) can use Jev or default to a sole project. [siteGoals.ts](../src/services/siteGoals.ts) already splits objectives and checks active titles. | Resolve an explicit site without silently substituting another. Expand titles once before counting actions. Test the PostgreSQL site ledger as well as the legacy path. |
| Delivery | [dispatchWorkerRelay](../src/services/foremanAgent/handle.ts) keys jobs by source and worker, checks open general or same-ticket relays and sends through the harness. Fan-out currently groups failures with skips. | Prepare one body per compatible recipient group, preserve existing limits and return structured outcomes per recipient. |
| Dispatcher | [qa.ts](../src/services/foremanAgent/qa.ts) checks for any work-log handoff first, then returns the first successful action. The handoff supplies a reason only. | Validate the entire action batch before execution and ground any labor in the original words. |
| Completion | Both controllers return immediately on a handled foreman turn. The [crew logger](../src/harness/crew.ts) processes its own receipt and can use the original stored text. | Passing shorter text under the same event ID is insufficient. Isolate labor and aggregate all results before completing the parent. |

## 4. Planning contract

### Shared planner and executor

| Stage | Responsibility | Output |
| --- | --- | --- |
| Channel adapter | Authenticate the actor, normalize text or transcribe once, and look up the inbound receipt before starting new work. | Tenant, actor, original event identity, first receipt time and text |
| Planner | Convert recognized clauses or dispatcher tool proposals into the same ordered actions. Validate each against the source text and resolve audiences without writing goals, sending messages or logging hours. | A plan containing action IDs, source spans, resolved targets, delivery groups and any refused or omitted clauses |
| Executor | Claim the saved plan, apply goal changes, enqueue authorized delivery groups and hand off isolated labor last. Only this stage invokes action handlers. | A durable result for each action and each recipient, linked to the underlying goal, delivery or work log |
| Receipt formatter | Collect results in spoken order and persist the combined acknowledgement before returning it to the channel. | One localized reply that either controller can replay |

Both controllers use this sequence for Tell and Track. The dispatcher can propose actions through tools, but it must submit the batch to the planner before any action runs. Once a plan is stored, subsequent attempts load it directly.

### Planning rules

1. **Route once.** Preserve authentication, company scope, role checks, explicit controls, pending answers, quoted replies, visual media and safety refusals. Captioned audio keeps the current caption behavior. For an eligible Field Lead, recognize dispatch spans before a whole-note matcher can consume them. Suppress only a generic compound clarification for a confidently parsed dispatch list. Keep crew-only logging and payroll safeguards intact.
2. **Split without a model.** Record ordered source spans, clause IDs, target text, site, timeframe and action kinds. A fresh instruction such as “tell”, “ask”, “dile a”, “avisa” or “let the team know” can start a clause even without commas. “And”, “y”, “then”, a name or a pause alone is insufficient. Preserve noun pairs and quoted content. If boundaries are unclear, withhold the entire affected span and ask a focused question. Never relay the unsplit remainder.
3. **Resolve before writing.** Use company-scoped active workers and sites, including aliases. A site crew uses the existing project roster match. Only an explicit company-wide instruction may target everyone. Deduplicate by member ID. Use the company-local day at first receipt. “Today” or “hoy” is daily, “this week” or “esta semana” is weekly. Default to today within each clause. Never inherit a neighboring clause’s site or time.
4. **Expand and bound.** Use the existing objective splitter once and pass the resulting titles through without splitting again. Count one slot per goal title, status change, relay, broadcast or own-work handoff. Admit the longest prefix of **whole clauses** fitting eight slots before dispatch. If seven slots are used and the next assignment needs two, stop at seven. Report the omitted clause count and ask Jose to resend only that suffix. Do not fill gaps with later clauses.
5. **Choose one execution path.** A deterministic plan owns its turn. Otherwise retain standard single-intent handling or Q&A. For Q&A, keep read-only rounds separate, validate the first action-bearing response as one batch and stop after execution. Map `create_goal`, `update_goal_status`, `relay_to_worker`, `relay_to_project_crew` and `handoff_to_work_log` to the same rules. Reject unsupported or ungrounded actions, collapse duplicate proposals and never execute the same plan twice. Only the splitter is model-free.

| Input | Expected plan |
| --- | --- |
| Tell Carlos to finish the rough-in and fix the back gate at Hillsdale | Two Hillsdale goals and one direct relay containing both tasks |
| Dile a Ana que arregle la puerta en Westside esta semana | One weekly Westside goal and one relay to Ana |
| Ask Carlos if the rough-in is done | One question to Carlos, no goal or status change |
| Tell Carlos to add photos to #12 | Ticket relay only |
| At Hillsdale, get the rough-in done | One goal, no recipient |
| Ask the Hillsdale crew for an update | One project broadcast, no company-wide fallback |
| Goal done rough-in | Close only a uniquely resolved ask. Apply the same rule to cancel and reopen. |
| Tell Ana to check #12, and I did 2 hours site walk at Hillsdale | One ticket relay, then one self-report containing only Jose’s work |

## 5. Execution and recovery

**Ordering.** Freeze the admitted plan and intended audiences. Apply goal writes in spoken order before their associated sends. Build recipient bodies from admitted spans only, in source order. Dispatch after grouping, then process own labor last. Render results in original clause order even when delivery finishes later. This ordering allows one message to carry a private instruction and a shared notice.

### Recipient grouping and delivery safeguards

1. Expand each audience into member IDs. For each member, collect only the lines addressed to them. Preserve spoken order and retain the contributing action IDs for each group.
2. Combine lines only within the same turn, tenant, sender, recipient and channel, with compatible delivery restrictions and one unambiguous reply target. A general notice can accompany a direct assignment. Keep different tickets and independent questions separate. Each separate group must still pass the open-relay checks.
3. Recheck active membership and authorization before enqueueing. On retry, exclude anyone who lost access and never add new roster members to a saved audience. Retain the harness member lock, general and same-ticket relay limits, quiet hours, channel window and dispatch policy. Never split a blocked group to evade a limit.
4. If a body cannot fit safely, report it as unsent and request a shorter version. Record each group’s actual outcome against every contributing action. If Carlos is held while Ana and Luis are sent, Jose sees Carlos’s assignment as held and the team notice as **two sent, one held**.

### Own labor and recovery

**Own labor.** Accept at most one unambiguous first-person work span. Pass only that text to the canonical crew path, without the parent audio, unrelated ticket IDs or a model-generated reason. Multiple or uncertain labor spans require clarification and zero payroll writes. Preserve a crew clarification in the combined response. Never fall through with the original note after any dispatch work.

**Retry identity.** Scope the original provider, account and event ID to the tenant and actor. Use the Twilio message SID or a stable web client message ID. Persist the plan before the first effect. Derive goal and labor keys from the turn and action ID, and delivery keys from the turn, member ID and stable group ID. Save each local mutation or outbox enqueue and its result in the same transaction. Keep provider calls outside database locks.

| State when the same event arrives again | Required behavior |
| --- | --- |
| Another attempt is executing | Allow only one executor to claim each effect. Reuse the winning attempt’s result. |
| Some actions committed | Load the saved plan and results. Resume only unfinished actions, without reinterpreting the note or repeating completed writes. |
| A delivery is queued or held | Reuse the existing job. The delivery harness owns its release and retries. |
| A provider request timed out after submission | Reconcile the existing attempt using delivery records or provider confirmation. While uncertain, report “delivery unconfirmed” and do not resend automatically. |
| The parent receipt is complete | Return the stored acknowledgement unchanged, without running the planner or executor. |

The [executor](../src/services/foremanAgent/tellExecutor.ts) uses the [existing receipt and job schema](../db/migrations/0002_harness.sql). The parent row lock protects a single commit containing the plan, goal results and outbox jobs. A crash before commit rolls back the whole stage. A crash after commit resumes the stored groups. The executor tries up to four groups inline and leaves remaining deliveries to the harness scheduler.

**Receipt.** One localized response and one parent conversation turn. Distinguish saved, already tracked, refused, ambiguous, skipped, failed, held, queued and sent. For long replies shorten quoted text first, then use group counts while preserving failures, follow-up prompts and omitted work. Record effect references for audit. Never copy the receipt or another worker’s private text into a relay.

| Partial failure | Result |
| --- | --- |
| Unknown or ambiguous named worker | Save a clear site ask, send to nobody for that name and ask which worker. |
| Explicit site unknown or ambiguous | Save nothing there. A uniquely named worker can still receive the literal instruction. A site broadcast stays unsent. |
| Goal write fails | Report the failed save, still attempt the independent relay and continue with later clauses. |
| Some recipients are held, skipped or fail | Keep saved goals and continue other recipients. Report actual counts and exceptions. |
| Request to edit someone else’s hours | Refuse that clause without forwarding it. Continue independent safe clauses unless a turn-wide safety rule applies. |

## 6. Scope and release

No blanket confirmation step, new transcription service, change to evidence matching, or expansion of payroll permissions. Plain crew work logs, photos and existing single-purpose commands retain their current routes. The intentional single-command change is automatic tracking for a clear assignment at a known site.

Run the [tracker scenarios](./tell_and_track_tracker.md#acceptance-scenarios) with simulated delivery before enabling live sends. Do not claim the demo works until the controller, recovery and recipient checks pass.
