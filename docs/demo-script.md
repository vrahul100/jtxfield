# Live Demo & Voiceover Script — “Gloves On” (Operational Memory + Spanglish Voice Notes + Jobsite Photos)

**Goal:** Show a contractor, ops manager, or investor the full power of **Jentyx Work** in **~4:30** — the foreman talks naturally to Jentyx like a sharp Office Manager, Jentyx silently builds the living plan, nudges the crew automatically, correlates Spanglish voice notes & before/after photos back to the foreman's goals, escalates blockers, sends an intelligent end-of-day recap, and produces payroll-ready timesheets.

**Companion Design:** [`operational_memory_design.md`](./operational_memory_design.md) · [`coordinator_harness_manual_test.md`](./coordinator_harness_manual_test.md)

### Cast & Screens
- **Laptop (Main Screen Capture):** Office / Boss logged into Jentyx Web (**Crew Desk**, **Work Logs**, **Timesheets**, and the persistent **AI Dispatcher** drawer).
- **Phone 1 (Picture-in-Picture / Side Frame):** **Jose** (Field Lead) on WhatsApp. No web login. Gloves on.
- **Phone 2 (Picture-in-Picture / Side Frame):** **Carlos** (Crew) on WhatsApp. No web login. Gloves on.
- **Off-Camera Terminal (Hidden from recording):** Fires `/api/internal/harness/tick` on cue (simulating the production Vercel cron job so scheduled nudges, blocker alerts, and the 5 PM EOD recap fire on exact beat during the demo).

> **Demo Superpower to Highlight:** Jose never opens a task board, never types a goal ID, and never configures daily/weekly/monthly buckets. Carlos speaks Spanglish and sends photos. Jentyx does the run-around in the middle — nudging the crew, correlating updates to Jose's goals, flagging risks and Change Orders, and briefing Jose at end of day.

---

## Pre-Flight Checklist (Before You Hit Record)

1. **Demo roster.** Use an isolated company with **Jose** as Field Lead (`member_kind = 'foreman'`), **Carlos**, **Ana**, and **Luis** as active workers, and **Westside** and **Hillsdale** as active sites. Start with no open relays or active asks on Westside.
2. **Delivery window.** For live phones, have Jose and Carlos message within the last 24 hours, and run between **6:30 AM and 6:00 PM** company-local time (outside quiet hours).
3. **Manual Tick Control (Simulating Production Cron):**
   - Set `HARNESS_SCHEDULER_ENABLED=false` in `.env` so nothing fires early while you record.
   - Ensure Jose has EOD recaps enabled in Postgres:
     ```sql
     UPDATE members
     SET recap_enabled = true,
         recap_time_local = '17:00',
         timezone = COALESCE(timezone, 'America/Los_Angeles'),
         last_recap_local_date = NULL
     WHERE full_name ILIKE '%Jose%' AND member_kind = 'foreman';
     ```
   - Keep this command ready in your off-camera terminal (in production, Vercel Cron triggers this exact endpoint automatically):
     ```bash
     TICK_CMD='curl -s -X POST http://localhost:3000/api/internal/harness/tick -H "Authorization: Bearer test-secret" | jq'
     ```
   - **3-Tick Cue Sheet (off-camera):**
     - **Tick 1 (Scene 2 — After-lunch crew nudge):** Backdate the scheduled follow-up and fire tick:
       ```sql
       UPDATE site_followups SET due_at = NOW() - interval '1 minute' WHERE status = 'scheduled';
       ```
       Then run `eval "$TICK_CMD"` → Carlos's phone buzzes with the check-in.
     - **Tick 2 (Scene 4 — Instant blocker run-around):** Right after Carlos reports *"esperando el panel"*, run `eval "$TICK_CMD"` → Jose's phone buzzes with the blocker alert.
     - **Tick 3 (Scene 6 — 5:00 PM EOD Recap):** Backdate Jose's `next_recap_at` and fire tick:
       ```sql
       UPDATE members
       SET next_recap_at = NOW() - interval '1 minute', last_recap_local_date = NULL
       WHERE full_name ILIKE '%Jose%' AND member_kind = 'foreman';
       ```
       Then run `eval "$TICK_CMD"` → Jose's phone receives the full end-of-day recap.
4. **Language settings:** Keep Jose, Carlos, and Office on **English** so receipts and Office screens stay readable for an English-speaking audience while Carlos speaks Spanglish.
5. **Voice note hygiene:** Hold the mic, speak clearly, release — **no text caption** (a caption overrides voice transcription). Say the site name cleanly (**Westside**).
6. **Pre-open tabs:** Have **Crew Desk** open on the laptop with the **AI Dispatcher** drawer collapsed so you can toggle it cleanly.
7. **Prepare two matching photos:** On Carlos's phone, favorite two landscape shots of the same Westside wall from the same angle — **Before** (open studs, blue boxes, coiled cable) and **After** (finished rough-in with panel in place) — keeping a visual anchor like a strip of orange tape on a stud in both frames.
8. **Rehearse the upload:** Send each photo immediately after its voice log (within 90 seconds) with no caption so it attaches to the same ticket.

---

## Pacing & Shot List (~4:30 Total)

| Time     | Screen                    | Beat                                                               | Why It Sells Jentyx                                                              |
| :------- | :------------------------ | :----------------------------------------------------------------- | :------------------------------------------------------------------------------- |
| **0:00** | Crew Desk (Laptop)        | Cold open: the contractor pain                                     | Frames dollars lost to messy WhatsApp chats, missed hours & buried blockers      |
| **0:20** | Phone 1 → Laptop          | Jose thinks aloud; Jentyx builds living plan + asks to tell Carlos | Free-flowing goal capture, zero forms, confirm-before-send + scheduled follow-up |
| **1:05** | *(Tick 1)* → Phone 2      | Jentyx nudges Carlos after lunch; Carlos logs 4h + before photo    | Proactive crew nudge + Spanglish voice correlated to Jose's nested goal (`🎯`)   |
| **1:45** | Laptop (Work Logs)        | Expand orange-tape photo & play 2s of audio                        | Proves what the 4 hours produced against Jose's plan                             |
| **2:20** | Phone 2 → *(Tick 2)* → P1 | Carlos hits a blocker (`esperando el panel`)                       | Child flips `⚠️ Blocked`, parent `Second floor` flips `At risk`, Jose alerted    |
| **2:55** | Phone 1 → Phone 2 → Laptop| Extra CO scope + deadline shift + Carlos finishes (`2h` + photo)   | Captures `Potential CO`, logs revision history, completes rough-in (`✅`)        |
| **3:35** | *(Tick 3)* → Phone 1      | 5 PM Intelligent EOD Recap + `"Yes"` tomorrow coordination         | Jentyx does the run-around back to Jose with risks & 1-word next-day plan        |
| **4:10** | Laptop (Timesheets/Desk)  | Money shot: `9.0h` payroll-ready + Living Plan & History trail     | Connects WhatsApp voice notes directly to billable dollars, COs & audit trail    |

---

## Scene 0 — Cold Open (0:00–0:20)

**On screen:** Laptop showing **Crew Desk** (clean, calm overview).

**Voiceover:**
> *"Every trade contractor runs their business on WhatsApp—and every week, hours go missing, blockers get buried in group chats, and extra work never gets billed. Foremen don't have time for Jira, and crews won't download another app. Watch what happens when Jentyx becomes the foreman's operational memory—working like a sharp digital office manager."*

---

## Scene 1 — Free-Flowing Goal Capture & Confirm-Before-Send (0:20–1:05)

**0:20–0:35 · Phone 1 (Jose's WhatsApp).** Jose thinks aloud in a natural voice note — no goal IDs, no prefixes, no forms:

> Need to finish all electrical at Westside this month. Let's focus on the second floor this week.

**Expected App Reply (Jose):**
```text
Got it. Westside: Complete electrical (month-end), The second floor (this week).
```

**0:35–0:50 · Phone 1 (Jose's WhatsApp).** Jose follows up naturally:

> Carlos needs to finish the rough-in today.

**Expected App Reply (Jose):**
```text
Added to Westside's "The second floor". Want me to tell Carlos?
```

**0:50–1:05 · Phone 1 → Phone 2.** Jose replies:

> Yes, and check on him after lunch.

**Expected App Reply (Jose):**
```text
Texted Carlos Santiago: "Finish the rough-in at Westside (today).". I'll pass you the reply. I'll also check in around 1:30 PM.
```

**Carlos's phone buzzes:**
```text
Hey Carlos — message from Foreman Jose: Finish the rough-in at Westside (today).
```

**Briefly pan to Laptop (Crew Desk):** Refresh and point out the nested Living Plan under **Active site asks** — `Complete electrical` (`Month-end`) → `The second floor` (`This week`) → `Finish the rough-in` (`Today` · `Carlos`).

**Voiceover:**
> *"Notice Jose didn't type a single form or project code. He just talked. Jentyx silently organized the monthly goal, the weekly milestone, and Carlos's task—asked permission before texting the crew—and scheduled an afternoon check-in automatically."*

---

## Scene 2 — Automated Crew Nudge & Spanglish Correlation (1:05–1:45)

**Off-camera (Tick 1 — Simulating Production Cron):** Backdate `site_followups.due_at` and run `/api/internal/harness/tick`.

**Voiceover:**
> *"In production, Jentyx's background cron runs every few minutes across every company's local timezone. Here I'm triggering the tick manually to fast-forward to 1:30 PM—watch Carlos's phone."*

**1:05–1:15 · Phone 2 (Carlos's WhatsApp) buzzes automatically:**
```text
Checking in on "Finish the rough-in" at Westside — how is it coming along?
```

**1:15–1:30 · Phone 2.** Carlos holds the WhatsApp mic and replies in Spanglish:

> Cuatro horas jalando rough-in eléctrico en Westside.

**Expected App Reply (Carlos):**
```text
Got it. 4h on ticket #10 · Westside (🎯 Finish the rough-in). Reply UNDO to revert.
```

**1:30–1:45 · Stay on Phone 2.** Tap **+** → **Photos**, send the **Before** shot (open studs + orange tape) with **no caption**.

```text
Added photo to ticket #10.
```

**Voiceover:**
> *"Jentyx nudged Carlos automatically. Carlos replied in Spanglish with a voice note and a photo—and see the target icon? Jentyx correlated his four hours directly to Jose's rough-in goal."*

---

## Scene 3 — From WhatsApp to the Office Screen (1:45–2:20)

1. **1:45–1:55.** Keep the WhatsApp photo in a small inset. On **Crew Desk**, click **Finish the rough-in → 4h · 1 log** to jump into **Work Logs** and open Carlos's ticket `#10`.
2. **1:55–2:08.** Open **Data & Evidence → Media**, click **Pop**, and hold the full-screen photo for three seconds (lining up the orange tape).
3. **2:08–2:20.** Close the lightbox, play two seconds of Carlos's voice note, and hover over the transcript and linked Westside goal.

**Voiceover:**
> *"Same wall, right down to that orange tape. The office sees what Carlos built, hears his exact words, and sees the hours rolling up against Jose's plan in real time."*

---

## Scene 4 — Blocker Hits, Parent Risk Rolls Up & Foreman Escalation (2:20–2:55)

**On screen:** Phone 2 (**Carlos's WhatsApp**), then cut to Phone 1 (**Jose's WhatsApp**).

**Voiceover:**
> *"Now something goes wrong on site. Carlos hits a wall—he's waiting on the breaker panel. He doesn't fill out an issue form; he just says it."*

**Carlos speaks (voice note, no caption):**
> *"Tres horas de rough-in eléctrico en Westside, esperando el panel."*

**Expected App Reply (Carlos):**
```text
Got it. 3h on ticket #11 · Westside (⚠️ Finish the rough-in — blocked). Reply UNDO to revert.
```

**Off-camera (Tick 2):** Fire `/api/internal/harness/tick` immediately so the queued blocker alert dispatches to Jose's phone.

**Cut to Phone 1 (Jose's WhatsApp) — arrives automatically:**
```text
⚠️ Goal blocked at Westside — "Finish the rough-in" (Carlos Santiago, ticket #11): "Tres horas de rough-in eléctrico en Westside, esperando el panel"
```

**Voiceover:**
> *"Jentyx does the run-around automatically. Jose gets pinged right away with Carlos's exact quote, the second-floor milestone flips to At Risk on the dashboard, and Carlos's three hours are still safely logged."*

---

## Scene 5 — Extra Scope (CO), Deadline Shift & Finished Rough-In (2:55–3:35)

**2:55–3:10 · Phone 1 (Jose's WhatsApp).** Jose casually drops two real-world updates while walking the site:

> GC wants another 12 outlets.

```text
Noted under Westside as extra scope (potential change order): "12 outlets".
```

> We need to push the second floor to next Tuesday.

```text
Updated — "The second floor" moved from This week to Next Tuesday. "Complete electrical" (Month-end) is still intact.
```

**3:10–3:25 · Phone 2 (Carlos's WhatsApp).** The panel arrives and Carlos finishes up:

> Ya terminamos el rough-in eléctrico en Westside, dos horas.

```text
Got it. 2h on ticket #12 · Westside (✅ Finish the rough-in). Reply UNDO to revert.
```

Carlos sends the **After** photo (finished wall with panel + orange tape), no caption → `"Added photo to ticket #12."`

**3:25–3:35 · Laptop Match Cut.** Open ticket `#12` → **Data & Evidence → Media** → **Pop** (cut from Before to After with orange tape aligned; add overlay **"Morning · 4h"** → **"Finished · 9h total"**).

**Voiceover:**
> *"When the GC asks for 12 extra outlets, Jentyx tags it as a potential change order instead of letting it disappear. When Jose pushes the second floor to Tuesday, Jentyx keeps the revision history and confirms the month-end target is still safe. And when Carlos wraps up, the photo proves the work is done."*

---

## Scene 6 — Intelligent End-of-Day Recap & Tomorrow Coordination (3:35–4:10)

*(Optional 2-second setup if you want a blocked item in the recap alongside the completed rough-in and CO: ensure one child item like `Panel installation` is marked blocked, e.g., via Jose texting `"Panel installation is waiting on delivery at Westside."`)*

**Off-camera (Tick 3 — Simulating 5:00 PM Cron):** Backdate Jose's `next_recap_at` and fire `/api/internal/harness/tick`.

**Voiceover:**
> *"At 5:00 PM in Jose's local timezone, the production cron fires one more time—pulling every completed job, blocker, and change order into a 10-second field brief."*

**Phone 1 (Jose's WhatsApp) buzzes with the EOD Recap:**
```text
*Westside | Thursday recap*

✅ Carlos completed finish the rough-in.
⚠️ Panel installation — awaiting delivery
📋 12 outlets awaiting approval (potential CO).

*Objective at risk*
The second floor is at risk: Panel installation (awaiting delivery).

*Tomorrow*
I suggest confirming status on "Panel installation" first thing.

Want me to coordinate this?
```

**Jose replies with one word:**
> Yes

**Expected App Reply (Jose):**
```text
Will do — scheduled 1 coordination step(s) for tomorrow morning.
```

**Voiceover:**
> *"One word—'Yes'—and tomorrow morning's follow-up is already queued. No spreadsheets, no late-night phone calls."*

---

## Scene 7 — The Money Shot: Payroll, Living Plan & Audit Trail (4:10–4:30)

**On screen:** Laptop — **Crew Desk** (briefly click **History** on `The second floor` to show the Fri → Tue revision log + `Potential CO` badge), then click **Timesheets** in the left sidebar.

**Clickthrough:**
1. On **Crew Desk**, gesture at the nested Living Plan (`Complete electrical` → `The second floor` → `✅ Finish the rough-in`, `Potential CO`, and **History**).
2. Click **Timesheets** — point at Carlos's **9.0 hours** already totaled and priced from his Rate Card, with **Export Approved (CSV)** one click away.

**Voiceover:**
> *"Four hours this morning, three waiting on the panel, two to finish—nine hours ready for payroll, backed by before-and-after photos, with every goal, blocker, and change order tracked automatically."*

**Closing line:**
> *"Just talk on WhatsApp. Jentyx remembers the plan, nudges the crew, and runs the back office."*

---

## Bonus Cut / B-Roll Lines (Clip 2 — Edge Cases & Smart Guardrails)

Great for a 60-second follow-up clip showing why Jentyx stays predictable in messy real-world chats:

| Who | Input (Voice unless noted) | What Jentyx Does (Why It Matters) |
| :--- | :--- | :--- |
| **Jose** | *"Actually, have Carlos help David after lunch."* | Detects Carlos's active rough-in commitment and asks **one brief clarification** instead of silently overwriting. |
| **Jose** | *"I'm on Mountain time and send my recap at 6 PM"* | Updates Jose's IANA timezone & `next_recap_at` right from WhatsApp — zero settings screens. |
| **Carlos** | *"Casi listo el rough-in eléctrico en Westside, una hora"* | Logs `1h` as **In progress** (`🎯`), **not** `✅ Done` — never fooled by *"casi"* / *"almost done"*. |
| **Carlos** | *"Cuatro horas"* | Payroll hours still save cleanly (`4h`), with **no fake `🎯` tag** because there's no work context. |
| **Carlos** | *"Mis horas hoy"* | Instant personal total (`⏱️ You have logged X hours today.`) — never hijacked by open drafts. |
| **Carlos** | *"UNDO"* (text or voice) | Reverts the ticket **and** rolls the Site Ask back to its prior status cleanly. |
| **Office** (typed) | *"How many hours did Carlos log today?"* | Natural Q&A answered directly from live tickets without texting the crew. |
