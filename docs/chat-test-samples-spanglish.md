# Live Demo & Voiceover Script — "Gloves On " (Spanglish Voice + Digital Office Manager)

**Goal:** Show a contractor, ops manager, or investor the full power of **Jentyx Work** in **~3:45–4:00** — zero crew apps, authentic Spanglish voice notes, cross-language Boss-Ask ↔ Crew-Log glue, instant blocker escalation, and payroll-ready timesheets.

### Cast & Screens
- **Laptop (Main Screen Capture):** Office / Boss logged into Jentyx Web (**Crew Desk**, **Work Logs**, **Timesheets**, and the persistent **AI Dispatcher** drawer).
- **Phone 1 (Picture-in-Picture / Side Frame):** **Jose** (Field Lead) on WhatsApp. No web login. Gloves on.
- **Phone 2 (Picture-in-Picture / Side Frame):** **Carlos** (Crew) on WhatsApp. No web login. Gloves on.

> **Demo Superpower to Highlight:** Boss/Lead speaks **English** (or Spanglish). Crew speaks **Spanglish**. Neither opens a task board, neither types a ticket ID, and Jentyx quietly connects the dots like a sharp Office Manager.

---

## Pre-Flight Checklist (Before You Hit Record)

1. **Clean Westside state:** Make sure **Westside** (or **Hillsdale Mall Expansion** if shooting on Apex Builders — swap the site name consistently) has **no other open electrical/rough-in asks** so auto-matching is 100% unambiguous on camera.
2. **24h WhatsApp window:** Send one test message from **Jose** and **Carlos** within the last 24 hours so WhatsApp session replies deliver freely. Shoot before **6:00 PM** company time (quiet hours).
3. **Blocker alert timing (Important!):** Blocker alerts to Jose's phone enqueue into `outbound_intents` and are dispatched by the harness tick. Before recording, set `HARNESS_SCHEDULER_ENABLED=true` and `HARNESS_TICK_INTERVAL_MS=5000` locally (or trigger `/api/internal/harness/tick` off-camera right after Scene 4) so Jose's phone buzzes within **2–5 seconds** instead of waiting up to 5 minutes.
4. **Language settings:** Keep Jose, Carlos, and Office on **English** so receipts and Office screens stay readable for an English-speaking audience while Carlos speaks Spanglish.
5. **Voice note hygiene:** Hold the mic, speak clearly, release — **no text caption** (a caption overrides voice transcription). Say the site name cleanly (**Westside**).
6. **Pre-open tabs / verify refresh:** Have **Crew Desk** open on the laptop with the **AI Dispatcher** drawer collapsed or docked cleanly so you can toggle it smoothly.

---

## Pacing & Shot List (~3:50 Total)

| Time     | Screen                         | Beat                                                   | Why It Sells Jentyx                                                                        |
| :------- | :----------------------------- | :----------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| **0:00** | Crew Desk (Laptop)             | Cold open: the contractor pain                         | Frames dollars lost to messy WhatsApp chats & missed hours                                 |
| **0:20** | Phone 1 → Phone 2              | Jose sets today's goal & sends it to Carlos on WhatsApp | Zero forms; Carlos sees the goal on WhatsApp in seconds                                     |
| **1:00** | Phone 2 (Carlos, voice)         | Carlos logs 4h in Spanglish                             | Voiceover calls out Spanglish transcription + automatic cross-language goal linking (`🎯`) |
| **1:35** | Laptop (Crew Desk → Work Logs) | Live Site Ask rollup + play audio clip                 | Shows real SaaS polish: hours, audio playback, transcript, `🎯` chip                       |
| **2:15** | Phone 2 → Phone 1              | Carlos hits a blocker (`esperando el panel`)            | Ask flips to `⚠️ Blocked`; Jose gets instant escalation with exact quote                   |
| **2:55** | Phone 2 → AI Dispatcher        | Carlos finishes (`terminamos`, 2h) + natural Q&A        | Ask closes `✅ Done` automatically; Boss asks *"How's Westside?"*                           |
| **3:30** | Laptop (Timesheets)            | Money shot: 9h payroll-ready + Off-Goal radar          | Connects WhatsApp voice notes directly to billable dollars & Change Orders                 |

---

## Scene 0 — Cold Open (0:00–0:20)

**On screen:** Laptop showing **Crew Desk** (clean, calm overview).

**Voiceover:**
> *"Every trade contractor runs their business on WhatsApp—and every week, hours go missing, blockers get buried in group chats, and extra work never gets billed. Crews won't download another app, and nobody wants Forms on a jobsite. Watch what happens when Jentyx sits quietly between the field and the office—like a digital office manager."*

---

## Scene 1 — Field Lead Sets Today's Goal & Sends It to Crew (0:20–1:00)

**On screen:** Phone 1 (**Jose's WhatsApp**) and Phone 2 (**Carlos's WhatsApp**) side by side.

**Voiceover:**
> *"It's morning. Jose, our field lead, doesn't take his gloves off and doesn't open a project tracker. He just holds the mic and sets the day's goal for Westside."*

**Jose speaks (voice note, no caption):**
> *"At Westside, finish the electrical rough-in."*

**Expected App Reply (Jose):**
```text
🎯 Noted for Westside: "Finish the electrical rough-in" (#4). I'll tie incoming crew updates to it automatically.
```

**Voiceover:**
> *"Jentyx saves that as a live goal on Westside. Now Jose wants Carlos to know what the priority is—still with gloves on, he tells Jentyx to pass it along."*

**Jose speaks (voice note, no caption):**
> *"Tell Carlos to finish the electrical rough-in at Westside today."*

**Expected App Reply (Jose):**
```text
Sent to Carlos Santiago.
```

**Cut to Phone 2 (Carlos's WhatsApp) — arrives live on camera:**
```text
Message from Jose Foreman: finish the electrical rough-in at Westside today
```
*(Tip: if Carlos's language preference is set to Spanish, Jentyx automatically translates Jose's English instruction into Spanish on Carlos's phone.)*

**Voiceover:**
> *"Carlos sees the goal right in WhatsApp—no new app to download, no task board to log into."*

*(Quick pan to Laptop **Crew Desk** — point briefly at **"Finish the electrical rough-in"** sitting under **Active site asks** at `0h · 0 logs`.)*

---

## Scene 2 — Spanglish Voice Log Transcribed & Auto-Linked to the Goal (1:00–1:35)

**On screen:** Phone 2 (**Carlos's WhatsApp**). Gloves on.

**Voiceover:**
> *"Hours later, Carlos finishes his morning run. Notice he doesn't type a goal number, doesn't pick a task from a menu, and doesn't even switch out of Spanglish. He just holds the mic and talks the way real crews actually talk."*

**Carlos speaks (voice note, no caption):**
> *"Cuatro horas jalando rough-in eléctrico en Westside."*

**Expected App Reply (Carlos):**
```text
Got it. 4h on ticket #10 · Westside (🎯 Finish the electrical rough-in). Reply UNDO to revert.
```

**Voiceover (Pause on the receipt — key product callout!):**
> *"Look closely at what Jentyx just did in one beat. First, it transcribed Carlos's Spanglish voice note and pulled out 4 hours on Westside. Second—even though Jose set the goal in English and Carlos replied in Spanglish without mentioning any task ID—Jentyx automatically understood that 'jalando rough-in eléctrico' maps to Jose's goal, 'Finish the electrical rough-in,' and linked the ticket straight to it. That's the 🎯 tag right on Carlos's receipt, with a one-word UNDO if anything looks off."*

---

## Scene 3 — Office Clickthrough: Live Rollup & Audio Proof (1:25–2:05)

**On screen:** Laptop — **Crew Desk** → click `4h · 1 log` → **Work Logs**.

**Voiceover:**
> *"Back at the office, nobody had to copy-paste from WhatsApp."*

**Clickthrough:**
1. On **Crew Desk → Active site asks**, point at **"Finish the electrical rough-in"** now showing **In progress · `4h · 1 log`** with Carlos's transcript snippet underneath.
2. Click **`4h · 1 log`** — it jumps straight to **Work Logs** filtered to that ask, showing the **`🎯 Finish the electrical rough-in`** chip on ticket `#10`.
3. Click ticket `#10` to open the drawer. **Play 2 seconds of Carlos's voice clip**, and point at the saved transcript.

**Voiceover:**
> *"The original voice clip, the transcript, and the linked ask are all right here on the work log. And if office ever wants to re-tag or clear a match, it's one dropdown in Edit."*

---

## Scene 4 — Blocker Hits, Escalates Automatically (2:05–2:45)

**On screen:** Phone 2 (**Carlos's WhatsApp**), then cut to Phone 1 (**Jose's WhatsApp**).

**Voiceover:**
> *"Now something goes wrong on site. Carlos hits a wall—he's waiting on the breaker panel. He just says it naturally."*

**Carlos speaks (voice note, no caption):**
> *"Tres horas de rough-in eléctrico en Westside, esperando el panel."*

**Expected App Reply (Carlos):**
```text
Got it. 3h on ticket #11 · Westside (⚠️ Finish the electrical rough-in — blocked). Reply UNDO to revert.
```

**Cut to Phone 1 (Jose's WhatsApp) — arrives automatically:**
```text
⚠️ Goal blocked at Westside — "Finish the electrical rough-in" (Carlos Santiago, ticket #11): "Tres horas de rough-in eléctrico en Westside, esperando el panel"
```

**Voiceover:**
> *"Instead of finding out on Friday that the job stalled Tuesday, Jose gets pinged immediately—which ask is blocked, who reported it, and Carlos's exact words. Meanwhile, Carlos's 3 hours are still safely logged."*

---

## Scene 5 — Job Finished & Conversational Status Check (2:45–3:20)

**On screen:** Phone 2 (**Carlos's WhatsApp**), then Laptop (**AI Dispatcher** drawer).

**Voiceover:**
> *"The panel shows up, they wrap the job, and Carlos sends one last voice note. You can snap a photo here too as visual proof."*

*(Optional for visual punch: Carlos sends 1 jobsite photo with no caption, then immediately sends the voice note below.)*

**Carlos speaks (voice note, no caption):**
> *"Ya terminamos el rough-in eléctrico en Westside, dos horas."*

**Expected App Reply (Carlos):**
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
• ✅ Finish the electrical rough-in — Done (Carlos Santiago · 9h · #12)
```

**Voiceover:**
> *"Nine total hours across three voice notes—four, three, and two—rolled up automatically, and the ask Jose spoke this morning is checked off done with Carlos's name and proof attached. Nobody typed a single field update."*

---

## Scene 6 — The Money Shot: Payroll & Unplanned Work (3:20–3:50)

**On screen:** Laptop — click **Timesheets** in the left sidebar, then briefly gesture at **Crew Desk / Work Logs**.

**Clickthrough:**
1. Click **Timesheets** — point at Carlos's **9.0 hours** already totaled and priced from his Rate Card, with **Export Approved (CSV)** one click away.
2. *(Optional 5-second callout)* Mention the **Other / Unplanned Work** filter in **Work Logs**.

**Voiceover:**
> *"And the best part—those nine hours are already sitting in Timesheets, priced at Carlos's rate and ready for payroll export. And any crew work that doesn't match what the boss asked for gets separated as unplanned work—so you spot billable Change Orders before they slip through the cracks."*

**Closing Line:**
> *"Zero crew apps.Zero Forms,Just WhatsApp, voice notes in English or Spanglish, and an AI office manager keeping every jobsite humming."*

---

## Bonus Cut / B-Roll Lines (Clip 2 — Edge Cases & Smart Guardrails)

Great for a 60-second follow-up clip showing why Jentyx doesn't hallucinate or break in messy real-world chats:

| Who | Input (Voice unless noted) | What Jentyx Does (Why It Matters) |
| :--- | :--- | :--- |
| **Jose** | *"At Westside, dig the north trench and fix the back gate"* | Splits 1 breath into **2 independent Site Asks** automatically. |
| **Carlos** | *"Casi listo el rough-in eléctrico en Westside, una hora"* | Logs `1h` as **In progress** (`🎯`), **not** `✅ Done` — never fooled by *"casi"* / *"almost done"*. |
| **Carlos** | *"Cuatro horas"* | Payroll hours still save cleanly (`4h`), with **no fake `🎯` tag** because there's no work context. |
| **Carlos** | *"Mis horas hoy"* | Instant personal total (`⏱️ You have logged X hours today.`) — never hijacked by open drafts. |
| **Carlos** | *"UNDO"* (text or voice) | Reverts the ticket **and** rolls the Site Ask back to its prior status cleanly. |
| **Jose** | *"Mark rough-in done"* / *"Reopen rough-in"* | Office/Lead can override or reopen any ask by title in chat or 1 click on Crew Desk. |
| **Office** (typed) | *"How many hours did Carlos log today?"* | Natural Q&A answered directly from live tickets without texting the crew. |
