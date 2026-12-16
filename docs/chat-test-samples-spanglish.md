# Live Demo & Voiceover Script — "Gloves On, Zero Jira" (Spanglish Voice + Digital Office Manager)

**Goal:** Show a contractor, ops manager, or investor the full power of **Jentyx Work** in **~3:45–4:00** — zero crew apps, authentic Spanglish voice notes, cross-language Boss-Ask ↔ Crew-Log glue, instant blocker escalation, and payroll-ready timesheets.

### Cast & Screens
- **Laptop (Main Screen Capture):** Office / Boss logged into Jentyx Web (**Crew Desk**, **Work Logs**, **Timesheets**, and the persistent **AI Dispatcher** drawer).
- **Phone 1 (Picture-in-Picture / Side Frame):** **Mike** (Field Lead) on WhatsApp. No web login. Gloves on.
- **Phone 2 (Picture-in-Picture / Side Frame):** **David** (Crew) on WhatsApp. No web login. Gloves on.

> **Demo Superpower to Highlight:** Boss/Lead speaks **English** (or Spanglish). Crew speaks **Spanglish**. Neither opens a task board, neither types a ticket ID, and Jentyx quietly connects the dots like a sharp Office Manager.

---

## Pre-Flight Checklist (Before You Hit Record)

1. **Clean Westside state:** Make sure **Westside** (or **Hillsdale Mall Expansion** if shooting on Apex Builders — swap the site name consistently) has **no other open electrical/rough-in asks** so auto-matching is 100% unambiguous on camera.
2. **24h WhatsApp window:** Send one test message from **Mike** and **David** within the last 24 hours so WhatsApp session replies deliver freely. Shoot before **6:00 PM** company time (quiet hours).
3. **Blocker alert timing (Important!):** Blocker alerts to Mike's phone enqueue into `outbound_intents` and are dispatched by the harness tick. Before recording, set `HARNESS_SCHEDULER_ENABLED=true` and `HARNESS_TICK_INTERVAL_MS=5000` locally (or trigger `/api/internal/harness/tick` off-camera right after Scene 4) so Mike's phone buzzes within **2–5 seconds** instead of waiting up to 5 minutes.
4. **Language settings:** Keep Mike, David, and Office on **English** so receipts and Office screens stay readable for an English-speaking audience while David speaks Spanglish.
5. **Voice note hygiene:** Hold the mic, speak clearly, release — **no text caption** (a caption overrides voice transcription). Say the site name cleanly (**Westside**).
6. **Pre-open tabs / verify refresh:** Have **Crew Desk** open on the laptop with the **AI Dispatcher** drawer collapsed or docked cleanly so you can toggle it smoothly.

---

## Pacing & Shot List (~3:50 Total)

| Time | Screen | Beat | Why It Sells Jentyx |
| :--- | :--- | :--- | :--- |
| **0:00** | Crew Desk (Laptop) | Cold open: the contractor pain | Frames dollars lost to messy WhatsApp chats & missed hours |
| **0:20** | Phone 1 (Mike, voice) | Mike sets today's ask with gloves on | Zero Jira, zero forms, David isn't spammed |
| **0:50** | Phone 2 (David, voice) | David logs 4h in Spanglish | Cross-language auto-tie `(🎯 ...)` + `UNDO` safety |
| **1:25** | Laptop (Crew Desk → Work Logs) | Live Site Ask rollup + play audio clip | Shows real SaaS polish: hours, audio playback, transcript, `🎯` chip |
| **2:05** | Phone 2 → Phone 1 | David hits a blocker (`esperando el panel`) | Ask flips to `⚠️ Blocked`; Mike gets instant escalation with exact quote |
| **2:45** | Phone 2 → AI Dispatcher | David finishes (`terminamos`, 2h) + natural Q&A | Ask closes `✅ Done` automatically; Boss asks *"How's Westside?"* |
| **3:20** | Laptop (Timesheets) | Money shot: 9h payroll-ready + Off-Goal radar | Connects WhatsApp voice notes directly to billable dollars & Change Orders |

---

## Scene 0 — Cold Open (0:00–0:20)

**On screen:** Laptop showing **Crew Desk** (clean, calm overview).

**Voiceover:**
> *"Every trade contractor runs their business on WhatsApp—and every week, hours go missing, blockers get buried in group chats, and extra work never gets billed. Crews won't download another app, and nobody wants Jira on a jobsite. Watch what happens when Jentyx sits quietly between the field and the office—like a digital office manager."*

---

## Scene 1 — Field Lead Sets Today's Ask, Gloves On (0:20–0:50)

**On screen:** Phone 1 (**Mike's WhatsApp**). Phone 2 (**David's WhatsApp**) visible beside it, staying quiet.

**Voiceover:**
> *"It's morning. Mike, our field lead, doesn't take his gloves off and doesn't open a project tracker. He just holds the mic and says what needs to get done at Westside."*

**Mike speaks (voice note, no caption):**
> *"At Westside, finish the electrical rough-in."*

**Expected App Reply (Mike):**
```text
🎯 Noted for Westside: "Finish the electrical rough-in" (#4). I'll tie incoming crew updates to it automatically.
```

**Voiceover:**
> *"Notice David's phone didn't buzz. No task assignment spam. Jentyx just wrote Mike's ask on the site's notepad."*

*(Quick pan to Laptop **Crew Desk** — refresh if needed — point briefly at **"Finish the electrical rough-in"** sitting under **Active site asks** at `0h · 0 logs`.)*

---

## Scene 2 — Crew Logs Work in Spanglish, Zero Task Codes (0:50–1:25)

**On screen:** Phone 2 (**David's WhatsApp**). Gloves on.

**Voiceover:**
> *"Hours later, David finishes his morning run. He never saw Mike's message, doesn't know any goal ID, and speaks the way real crews actually talk—Spanglish, straight into WhatsApp."*

**David speaks (voice note, no caption):**
> *"Cuatro horas jalando rough-in eléctrico en Westside."*

**Expected App Reply (David):**
```text
Got it. 4h on ticket #10 · Westside (🎯 Finish the electrical rough-in). Reply UNDO to revert.
```

**Voiceover:**
> *"Look at that one-line receipt. Jentyx transcribed the Spanglish audio, extracted 4 hours, matched it across languages to Mike's English ask, and gave David a one-word UNDO if anything looks off. Zero extra prompts."*

---

## Scene 3 — Office Clickthrough: Live Rollup & Audio Proof (1:25–2:05)

**On screen:** Laptop — **Crew Desk** → click `4h · 1 log` → **Work Logs**.

**Voiceover:**
> *"Back at the office, nobody had to copy-paste from WhatsApp."*

**Clickthrough:**
1. On **Crew Desk → Active site asks**, point at **"Finish the electrical rough-in"** now showing **In progress · `4h · 1 log`** with David's transcript snippet underneath.
2. Click **`4h · 1 log`** — it jumps straight to **Work Logs** filtered to that ask, showing the **`🎯 Finish the electrical rough-in`** chip on ticket `#10`.
3. Click ticket `#10` to open the drawer. **Play 2 seconds of David's voice clip**, and point at the saved transcript.

**Voiceover:**
> *"The original voice clip, the transcript, and the linked ask are all right here on the work log. And if office ever wants to re-tag or clear a match, it's one dropdown in Edit."*

---

## Scene 4 — Blocker Hits, Escalates Automatically (2:05–2:45)

**On screen:** Phone 2 (**David's WhatsApp**), then cut to Phone 1 (**Mike's WhatsApp**).

**Voiceover:**
> *"Now something goes wrong on site. David hits a wall—he's waiting on the breaker panel. He just says it naturally."*

**David speaks (voice note, no caption):**
> *"Tres horas de rough-in eléctrico en Westside, esperando el panel."*

**Expected App Reply (David):**
```text
Got it. 3h on ticket #11 · Westside (⚠️ Finish the electrical rough-in — blocked). Reply UNDO to revert.
```

**Cut to Phone 1 (Mike's WhatsApp) — arrives automatically:**
```text
⚠️ Goal blocked at Westside — "Finish the electrical rough-in" (David Builder, ticket #11): "Tres horas de rough-in eléctrico en Westside, esperando el panel"
```

**Voiceover:**
> *"Instead of finding out on Friday that the job stalled Tuesday, Mike gets pinged immediately—which ask is blocked, who reported it, and David's exact words. Meanwhile, David's 3 hours are still safely logged."*

---

## Scene 5 — Job Finished & Conversational Status Check (2:45–3:20)

**On screen:** Phone 2 (**David's WhatsApp**), then Laptop (**AI Dispatcher** drawer).

**Voiceover:**
> *"The panel shows up, they wrap the job, and David sends one last voice note. You can snap a photo here too as visual proof."*

*(Optional for visual punch: David sends 1 jobsite photo with no caption, then immediately sends the voice note below.)*

**David speaks (voice note, no caption):**
> *"Ya terminamos el rough-in eléctrico en Westside, dos horas."*

**Expected App Reply (David):**
```text
Got it. 2h on ticket #12 · Westside (✅ Finish the electrical rough-in). Reply UNDO to revert.
```

**Cut to Laptop — open the AI Dispatcher drawer. Office types:**
```text
goals
```
*(Or ask naturally: `How's Westside looking today?`)*

**Expected App Reply (AI Dispatcher):**
```text
📍 Westside
• ✅ Finish the electrical rough-in — Done (David Builder · 9h · #12)
```

**Voiceover:**
> *"Nine total hours across three voice notes—four, three, and two—rolled up automatically, and the ask Mike spoke this morning is checked off done with David's name and proof attached. Nobody typed a single field update."*

---

## Scene 6 — The Money Shot: Payroll & Unplanned Work (3:20–3:50)

**On screen:** Laptop — click **Timesheets** in the left sidebar, then briefly gesture at **Crew Desk / Work Logs**.

**Clickthrough:**
1. Click **Timesheets** — point at David's **9.0 hours** already totaled and priced from his Rate Card, with **Export Approved (CSV)** one click away.
2. *(Optional 5-second callout)* Mention the **Other / Unplanned Work** filter in **Work Logs**.

**Voiceover:**
> *"And the best part—those nine hours are already sitting in Timesheets, priced at David's rate and ready for payroll export. And any crew work that doesn't match what the boss asked for gets separated as unplanned work—so you spot billable Change Orders before they slip through the cracks."*

**Closing Line:**
> *"Zero crew apps. Zero Jira. Just WhatsApp, voice notes in English or Spanglish, and an AI office manager keeping every jobsite humming."*

---

## Bonus Cut / B-Roll Lines (Clip 2 — Edge Cases & Smart Guardrails)

Great for a 60-second follow-up clip showing why Jentyx doesn't hallucinate or break in messy real-world chats:

| Who | Input (Voice unless noted) | What Jentyx Does (Why It Matters) |
| :--- | :--- | :--- |
| **Mike** | *"At Westside, dig the north trench and fix the back gate"* | Splits 1 breath into **2 independent Site Asks** automatically. |
| **David** | *"Casi listo el rough-in eléctrico en Westside, una hora"* | Logs `1h` as **In progress** (`🎯`), **not** `✅ Done` — never fooled by *"casi"* / *"almost done"*. |
| **David** | *"Cuatro horas"* | Payroll hours still save cleanly (`4h`), with **no fake `🎯` tag** because there's no work context. |
| **David** | *"Mis horas hoy"* | Instant personal total (`⏱️ You have logged X hours today.`) — never hijacked by open drafts. |
| **David** | *"UNDO"* (text or voice) | Reverts the ticket **and** rolls the Site Ask back to its prior status cleanly. |
| **Mike** | *"Mark rough-in done"* / *"Reopen rough-in"* | Office/Lead can override or reopen any ask by title in chat or 1 click on Crew Desk. |
| **Office** (typed) | *"How many hours did David log today?"* | Natural Q&A answered directly from live tickets without texting the crew. |
