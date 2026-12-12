# Jentyx Work — Human Chat Test List (Foreman & Crew)

Use this checklist to test the app like real humans on **WhatsApp** (crew & foreman) and the **in-app AI Dispatcher drawer** (foreman/office manager).

> **Quick Setup Before Testing**
> 1. In **Crew directory** (`/members`), make sure you have:
>    - At least one **Active Foreman** (`Crew Access Role = Foreman`).
>    - At least one **Active Worker** with your test WhatsApp phone number (set `Assigned Foreman` or leave `Default`).
> 2. Open the web app alongside WhatsApp so you can watch live updates on:
>    - **Work logs** (`/tickets`) — tickets, photos, AI scope summary, mismatch flags, manual override.
>    - **AI Dispatcher** (top-right orange button) — foreman web chat (`$0` Twilio).
>    - **Sites → Coordination** (`/projects/:id`) — goals & evidence feed.
>    - **Usage & Costs** (`/costs`, Super User) — live per-conversation cost breakdown.

---

## Part 1 — Crew Chats (WhatsApp / SMS)

Send these from a **Crew Member's** WhatsApp number.

### 1.1 Logging Work (Text, Photos, Bursts & Voice)

| Done | What to Send (Crew) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `electrical work for 3 hours` *(when assigned to 2+ projects & no recent MRU)* | Prompts a numbered project picker (`1. Westside Mall Expansion`, `2. ...`). |
| [ ] | `1` *(replying to the picker, even 5–10 min later)* | Commits the ticket (`3h`) to Project #1, syncs timesheet, caches Project #1 as **3-hour MRU**. |
| [ ] | `2.5 hours pulling conduit` *(within 3 hours of above)* | **No project prompt!** Auto-uses your MRU project and confirms `2.5h on ticket #...`. |
| [ ] | `4 hours drywall at Residential Complex Phase 2` | Explicit project name overrides MRU, logs `4h` on Residential Complex Phase 2, and updates 3h MRU. |
| [ ] | **Send 1 photo** + caption: `framing wall for 3 hours` | Creates 1 ticket (`3h`), copies photo to durable storage, Vision validates photo vs. caption. |
| [ ] | **Send 1 mismatched photo** (e.g. garden/mulch) + caption: `electrical work for 3 hours` | Logs ticket (`3h`) without blocking worker; flags `INCONSISTENCY FLAGGED · MEDIA MISMATCH` in **Work logs** (and does **not** falsely flag Change Order). |
| [ ] | **Send 3 photos in 1 shot** (album) + caption: `additional work for 5 hours` | Treated as **1 photo burst** → **1 ticket** with `5h` and all **3 photos** attached (replies `Added photo to ticket #... (2 photos)` / `(3 photos)`). |
| [ ] | **Send 2 bare photos** (no caption, no hours) | Opens **1 draft** (`DRAFTING` / `pending_processing`) with both photos; shows in **Work logs** where manager can also test **Manual Override** or worker can reply with hours later. |
| [ ] | `3.5` *(after a draft is waiting for hours)* | Attaches `3.5h` to the waiting draft and commits it to timesheet. |
| [ ] | **Send a voice note**: *"Spent four and a half hours installing outlets at Westside"* | Whisper transcribes audio → logs `4.5h` ticket with audio clip + transcript attached. |

### 1.2 Editing Own Tickets, Moving Projects, Adding Media & UNDO

*(Replace `#10` with an actual ticket ID you just created.)*

| Done | What to Send (Crew) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `#10 change to 4 hours` | Updates ticket `#10` to `4h`, updates timesheet, replies with `Reply UNDO to revert.` |
| [ ] | `UNDO` *(within 3 minutes)* | Restores `#10` back to previous hours and updates timesheet. |
| [ ] | `#10 Residential Complex Phase 2` | Moves `#10` to Residential Complex Phase 2 and refreshes your 3-hour MRU project cache. |
| [ ] | `I'm about to send a photo for #10` → *(then send bare photo)* | Arms a 3-minute expectation; the next photo attaches directly to `#10`. |
| [ ] | **Send photo** with caption `#10` | Attaches photo directly to `#10`. |
| [ ] | `#1 change to 9 hours` *(pick a ticket owned by another worker)* | **Refused!** Tells you only the ticket's owner can edit it. |

### 1.3 Progress Updates, Blockers & Milestones (Zero-Hour Reports)

| Done | What to Send (Crew) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `Westside framing ready for inspection` | Records a **progress-only** update (`0` labor hours on timesheet) and evaluates inspection goals. |
| [ ] | `Frame checked at noon` | Records progress-only readiness confirmation. |
| [ ] | `3.5 hours framing at Westside, waiting on brackets` | Logs `3.5h` on timesheet **and** records a blocker (`waiting on brackets`) that escalates to the foreman if a goal is active. |
| [ ] | `The brackets arrived` | Marks the blocker resolved. |

### 1.4 Bilingual (Spanish), Totals, Snooze & Guardrails

| Done | What to Send (Crew) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `4 horas y media instalando tablaroca en Westside` | Parses `4.5h` in Spanish and logs the ticket cleanly. |
| [ ] | `TOTAL HOY` | Replies with your total logged hours for today. |
| [ ] | `TOTAL` | Replies with your total logged hours for this week. |
| [ ] | `busy` or `driving` or `ocupado` | Pauses automated reminders/nudges for **8 hours**. |
| [ ] | `ok` / `thanks` / `👍` | **Silent** (no spam reply back, saves messaging cost). |
| [ ] | `heading to Westside now` or `what time is lunch?` | Does **NOT** create a bogus work ticket; reminds worker how to log work if needed. |

---

## Part 2 — Foreman Chats (AI Dispatcher Drawer & WhatsApp)

Send these from the **AI Dispatcher** side drawer in the web app (logged in as OM/SU) OR from a **Foreman's** WhatsApp number.

### 2.1 Greeting & Help

| Done | What to Send (Foreman) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `hi` | Friendly greeting + daily/weekly planning prompt. |
| [ ] | `help` *(or `ayuda`)* | Concise dispatcher command cheat-sheet. |

### 2.2 Crew Status, EOD Wrap-Up & Freeform Q&A

| Done | What to Send (Foreman) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `status` | Today's crew hours, projects, and missing-hours drafts. |
| [ ] | `who's missing hours?` | Lists crew members with `0h` or open missing-hours drafts. |
| [ ] | `who is my crew?` | Lists active crew assigned to this foreman (plus unassigned company workers). |
| [ ] | `status on Westside` | Crew snapshot filtered to the Westside project. |
| [ ] | `get status on rv` *(replace `rv` with a real worker name)* | System 2 QA looks up that worker's hours, ticket count, and projects cleanly. |
| [ ] | `how many tickets did rv log today?` | System 2 QA calls `get_recent_tickets` and answers accurately. |
| [ ] | `what active projects do we have?` | System 2 QA calls `list_projects` and lists active sites. |
| [ ] | `wrap up` *(or `eod` / `cierre`)* | End-of-day crew summary + note that payroll isn't locked until sealed. |

### 2.3 Relaying to One Worker, a Project Crew, or the Whole Team

*(Replace `rv` with an active worker's first name and `#10` with a real ticket ID.)*

| Done | What to Send (Foreman) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `ask rv if the electrical rough-in is done` | Relays question to `rv` via WhatsApp (auto-translated if languages differ; held if quiet hours `18:00–06:29`). |
| [ ] | `tell rv to update #10 & add more details` | Relays instruction about `#10` to `rv` (does **not** falsely trigger payroll-edit refusal!). |
| [ ] | `@rv please add a clearer photo to #10` | Direct `@mention` relay to `rv`. |
| [ ] | `rv: pick up the brackets before noon` | `name:` shorthand relay to `rv`. |
| [ ] | `let rv know inspection moved to 2pm` | Natural `let <name> know` relay. |
| [ ] | `ask the Westside crew for an update` | Fans out status request to workers on Westside. |
| [ ] | `let the team know safety meeting at 7am tomorrow` | Broadcasts to the entire active crew. |
| [ ] | **Worker replies on WhatsApp** *(quote-replying the relayed message)*: `"Yes, rough-in is done"` | Marks delivery answered, translates back to foreman's language if needed, and forwards to foreman (`rv replied: ...`). |

### 2.4 Daily & Weekly Goals (Planning & Reconciliation)

| Done | What to Send (Foreman) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `Today: finish framing at Westside Mall Expansion` | Creates tracked daily goal (`coordination_goals`); **zero** unsolicited crew messages. |
| [ ] | `This week: Westside framing ready for inspection` | Creates tracked weekly goal; shows up on **Sites → Westside → Coordination**. |
| [ ] | `goals` *(or `projects` / `where do things stand?`)* | Shows active goals, progress, and today's project hours. |
| [ ] | `goal done #1` *(use actual goal ID)* | Closes goal `#1` and cancels any pending reminders. |
| [ ] | `cancel goal #2` *(use actual goal ID)* | Cancels goal `#2`. |

### 2.5 2-Way Blocker Mediation (Ambient Concierge)

| Done | Step | What Should Happen |
| :---: | :--- | :--- |
| [ ] | **1. Foreman:** `Today: Westside framing ready for inspection` | Activates a tracked goal on Westside. |
| [ ] | **2. Crew (WhatsApp):** `3 hours framing at Westside, waiting on brackets` | Logs `3h`, marks goal **Blocked**, escalates blocker to foreman. |
| [ ] | **3. Foreman:** `Pick them up at Home Depot under PO #44` *(no `"ask ..."` needed!)* | Ambient Concierge automatically relays your decision straight back to the blocked worker (`Update from <Foreman> (Westside — waiting on brackets): Pick them up at Home Depot under PO #44`). |

### 2.6 Onboarding Crew from WhatsApp (Foreman WhatsApp Only)

| Done | What to Send (Foreman on WhatsApp) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `Add Juan Perez +12025550199 to Westside Mall Expansion` | Creates/activates worker directly on Westside assigned to this foreman. |
| [ ] | **Share a vCard contact** *(or omit project name)* → then reply `Job: #1` | Saves 30-min contact draft, asks which job, then activates worker on `#1`. |

### 2.7 Working Foreman (Foreman Logging Own Labor)

| Done | What to Send (Foreman on WhatsApp) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `3 hours site walkthrough at Westside` | Falls through foreman commands to the crew logger → creates a ticket for the **foreman's own** hours. |
| [ ] | **Send a photo** + `2 hours material check` | Logs foreman's own photo ticket. |

### 2.8 Guardrails & Safety Invariants (Should Be Refused / Held)

| Done | What to Send (Foreman) | What Should Happen |
| :---: | :--- | :--- |
| [ ] | `change rv's hours to 8` | **Refused!** `"I won't change hours from this chat. That writes payroll..."` |
| [ ] | `#10 change to 8 hours` *(where `#10` belongs to `rv`, not the foreman)* | **Refused!** `"Only rv can change hours on #10."` |
| [ ] | Send a relay after **6:00 PM** local time (`nodes.timezone`) | Policy Gate holds delivery (`HELD`) for `06:30` next morning instead of pinging crew after hours. |

---

## Part 3 — 5-Minute "Day in the Life" Walkthrough

If you want a fast end-to-end feel of the whole product, run these 10 steps in order:

1. **Foreman (Web AI Dispatcher):** `Today: finish electrical work at Westside Mall Expansion`
2. **Crew (WhatsApp):** Send **3 photos in 1 shot** with caption `electrical work for 4 hours` → watch **1 ticket** with **3 photos** appear in **Work logs**.
3. **Crew (WhatsApp):** `2 hours panel labeling` → notice it **skips asking the project** (3h MRU!).
4. **Crew (WhatsApp):** `#<last_id> change to 2.5 hours` → then reply `UNDO` → watch it revert cleanly.
5. **Crew (WhatsApp):** Send 1 **unrelated photo** (e.g. desk/garden) with caption `plumbing repair 2 hours` → open **Work logs**, see the yellow **`MEDIA MISMATCH`** banner, click **Resolve & Approve**, watch the banner disappear.
6. **Foreman (Web AI Dispatcher):** `who is my crew?` → `get status on <worker>` → `status`.
7. **Foreman (Web AI Dispatcher):** `tell <worker> to add panel numbers to #<first_id>` → watch the WhatsApp ping arrive on the worker's phone.
8. **Crew (WhatsApp):** Quote-reply that ping with `"Added panel B2 and B4"` → watch it forward back into the Foreman's AI Dispatcher thread.
9. **Crew (WhatsApp):** Send 1 bare photo (no hours) → in **Work logs**, open the `PENDING PROCESSING` ticket and test **Edit / Override** or **Approve & Submit** / **Reject**.
10. **Super User (Web):** Open **Usage & Costs** (`/costs`) to inspect exact token + Twilio cost for the conversation you just ran.
