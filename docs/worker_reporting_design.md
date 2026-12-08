# Jentyx Field: Worker Reporting

**Status:** The lifecycle router is on the WhatsApp path (`src/services/workerConversation.ts`, `src/services/ticketLifecycle.ts`). Nudges and the 4:30 sweep are not built.  
**Who it is for:** A worker, on their own phone, logging their own work by text, photo, or voice note.  
**Stack:** Vercel + Supabase (PostgreSQL) + Twilio + Groq  
**Not this app:** The crew-lead agent. That is a separate thread the foreman texts. See [foreman agent](./digital_assistant_foreman_design.md).

---

## 1. What is wrong today

Inbound WhatsApp hits one handler, `src/controllers/webhook.ts`. It guesses intent on each message. Open work lives in a bucket that stops accepting messages after 5 minutes (`BUCKET_TIME_WINDOW_SECONDS = 300` in `src/services/bucketService.ts`). A photo at 2:30 PM for work logged at 8:00 AM does not land on that ticket.

The worker-facing id is already the bucket id (`#11`, `ticket 11`). `matchTicketReference` and `applyCorrection` write corrections onto that bucket and its linked `txns` row. A txn is the payroll row created when the bucket is submitted. Those are two objects. The id the worker says out loud does not change when the txn is created.

## 2. Locked decisions

1. **The ticket the worker names is `buckets.id`.** Lifecycle columns go on `buckets`. `txns.bucket_id` keeps pointing at it. Do not add a second evidence column. Media stays on the bucket (`image_urls`, `audio_urls`) and is copied onto `txns.evidence` when the ticket is submitted.
2. **Two clocks, not one.** A burst of photos closes after 60–90 seconds of quiet. "I'm about to send a photo for #11" arms a separate 3-minute expectation. The webhook returns immediately. The next message inside the burst window attaches to the open draft. A short delayed job finalizes a draft that nothing else follows. Vercel Cron cannot do a 3-second wait.
3. **A bare hours reply has one owner.** It applies to the ticket the last prompt or nudge named. If two tickets are still missing hours and the worker did not name one, ask which ticket, once.
4. **Hours stay empty until the worker says a number.** Silence flags the ticket for review. It does not write 8.0.
5. **`shift_reconciled` is a checkpoint. `SEALED` is the payroll lock.** "All good" at 4:30 does not seal the day. A later correction clears the checkpoint. After seal, the worker is told the office already has it.
6. **The node timezone owns the work day.** `session_date`, quiet hours, and the 4:30 sweep use `nodes.timezone`. `CURRENT_DATE` on Supabase is UTC, which rolls a Pacific crew at 5:00 PM.
7. **One end-of-day message.** The conversational sweep replaces the 5:00 PM Template D broadcast in `src/cron/whatsappSummaryCron.ts`.
8. **Optimistic apply, then a short UNDO.** An instruction the worker already gave ("photo for #11", "change #11 to 6 hours") is applied. UNDO is accepted only as the whole next message, for a few minutes, until the next edit. Attachment is idempotent on Twilio MessageSid.

## 3. Lifecycle

States live on the bucket. Existing `draft_hours_pending` is `PENDING_HOURS`. Existing `last_confirmed_project_id` (valid 4 hours in `bucketService`) is the "same project as last time" cache.

| State | Meaning | What moves it |
| :--- | :--- | :--- |
| `DRAFTING` | Burst intake. Photos over the next minute belong here. | 60–90s of quiet, then the slots decide the next state. |
| `PENDING_HOURS` | Work is identified, duration is empty. | Worker sends hours, or a person flags it. Never a default 8h. |
| `PENDING_PROJECT` | More than one project fits. | Worker picks one. After 4 hours with no pick, route to the node Inbox project and flag it. |
| `ACTIVE_TODAY` | Logged, still editable for the local work day. | Evidence, hour correction, project correction, note. |
| `FLAGGED_REVIEW` | Contradiction, or hours still empty at sweep. | Worker explains, or the office resolves it. |
| `SEALED` | Payroll export or local end-of-day lock. | Worker messages get "the office already has this." |

Backfill existing buckets and txns as `SEALED`. Only new tickets start open. A default of `ACTIVE_TODAY` would reopen history.

`shift_reconciled` sits on the daily session, not on the ticket. The worker can still amend after "all good." The next amendment clears the flag and sends one corrected summary.

## 4. Daily session

`worker_sessions` stores conversation state only:

- `pending_expectation` (media or hours, target ticket, expiry)
- `nudge_count`, `last_nudge_at`, `snooze_nudges_until`
- `shift_reconciled`

The list of today's tickets is queried from buckets for that member and local work date. A cached id array will drift. `UNIQUE (member_id, session_date)` uses the node timezone's date, not `CURRENT_DATE`.

Ids stay integers. `members.id`, `nodes.id`, and `buckets.id` are `serial`, not `bigint`.

## 5. Router

Every inbound message, typed or spoken:

1. Normalize. Audio goes through Groq Whisper (`whisper-large-v3`). Ask the transcript to emit digits. A small normalizer covers "and a half / y media / y medio." The English `wordsToDigits` in the webhook does not do Spanish or halves.
2. If a short expectation is armed and unexpired, attach the photo or apply the hours to that ticket.
3. If the text names a ticket (`#11`, "ticket 11") or a relative one ("the morning job"), dispatch the event to that bucket. Relative resolution needs each ticket's time, project, and one-line scope in the prompt. An id list is not enough.
4. Otherwise open a new draft and append it to the day.

Short voice notes are commands. A longer clip, or one introduced with "listen" / "escucha", is evidence. A low-confidence transcript attaches as evidence and asks what it was. It does not become a work log.

Same-day replies are inside WhatsApp's 24-hour window, so they can be ordinary session messages. A message the next morning has to use an approved template. `src/services/twilio.ts` already does that for confirm and project select.

## 6. Nudges

One unsolicited nudge per shift, and only between 7:00 AM and 5:00 PM in the node timezone. Quiet hours are 6:00 PM–6:30 AM: nothing outbound, inbound still logs. "Busy", "driving", or "stop" sets `snooze_nudges_until` for 8 hours.

The 4:30 PM sweep summarizes the local day and asks if it looks right. It does not seal. Saturday is a node setting. One UTC cron cannot express 4:30 PM local across timezones. The sweep selects nodes whose local time is in that window.

Pay framing stays: the nudge is about getting the worker's hours onto payroll, not about compliance.

## 7. What already exists

Phase 1 extends the current inbound path.

- Transcription, English `wordsToDigits`, ticket-id parsing, and hour/project corrections already run in `webhook.ts`. Corrections still wait on `interpretYesNo`. Optimistic apply plus UNDO replaces that check when the worker already gave the instruction.
- Fast intake already opens a draft and asks for hours. `PENDING_HOURS` is that draft with a longer life, plus one nudge.
- The webhook still does member lookup, media copy, and often a model call before it returns TwiML. The under-500ms ack is part of Phase 1. Whisper on the request path will exceed Twilio's timeout once voice is first-class. Transcribe on the queue.

## 8. Build order

1. Lifecycle on `buckets`, node timezone, daily session, burst window versus the 3-minute expectation, bare-hours ownership, MessageSid idempotency.
2. Optimistic edits and UNDO. Webhook returns in under 500ms and replies through Twilio REST.
3. One 4:30 local sweep that replaces Template D. Missing hours stay null and show up on that sweep. The crew-lead agent is not part of this build.
