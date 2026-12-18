# Live Demo & Voiceover Script — “Gloves On” (Spanglish Voice Notes + Jobsite Photos)

**Goal:** Show a contractor, ops manager, or investor the full power of **Jentyx Work** in **~3:45–4:00** — zero crew apps, Spanglish voice notes, progress photos, cross-language Boss-Ask ↔ Crew-Log glue, instant blocker escalation, and payroll-ready timesheets.

### Cast & Screens
- **Laptop (Main Screen Capture):** Office / Boss logged into Jentyx Web (**Crew Desk**, **Work Logs**, **Timesheets**, and the persistent **AI Dispatcher** drawer).
- **Phone 1 (Picture-in-Picture / Side Frame):** **Jose** (Field Lead) on WhatsApp. No web login. Gloves on.
- **Phone 2 (Picture-in-Picture / Side Frame):** **Carlos** (Crew) on WhatsApp. No web login. Gloves on.

> **Demo Superpower to Highlight:** Boss/Lead speaks **English** (or Spanglish). Crew speaks **Spanglish**. Neither opens a task board, neither types a ticket ID, and Jentyx quietly connects the dots like a sharp Office Manager.

---

## Pre-Flight Checklist (Before You Hit Record)

1. **Demo roster.** Use an isolated company with Jose as Field Lead, Carlos, Ana and Luis as its only active workers, and Westside and Hillsdale as active sites. Start with no open relays or matching asks. Use test numbers or a simulated dispatcher.
2. **Delivery window.** For a phone rehearsal, have all four participants message in the last 24 hours. Run between 6:30 AM and 6 PM company time.
3. **Blocker alert timing (Important!):** Blocker alerts to Jose's phone enqueue into `outbound_intents` and are dispatched by the harness tick. Before recording, set `HARNESS_SCHEDULER_ENABLED=true` and `HARNESS_TICK_INTERVAL_MS=5000` locally (or trigger `/api/internal/harness/tick` off-camera right after Scene 4) so Jose's phone buzzes within **2–5 seconds** instead of waiting up to 5 minutes.
4. **Language settings:** Keep Jose, Carlos, and Office on **English** so receipts and Office screens stay readable for an English-speaking audience while Carlos speaks Spanglish.
5. **Voice note hygiene:** Hold the mic, speak clearly, release — **no text caption** (a caption overrides voice transcription). Say the site name cleanly (**Westside**).
6. **Pre-open tabs / verify refresh:** Have **Crew Desk** open on the laptop with the **AI Dispatcher** drawer collapsed or docked cleanly so you can toggle it smoothly.

7. **Prepare two matching photos.** On Carlos’s phone, favorite two landscape shots of the same Westside wall from the same angle. In the first, show the open studs, blue electrical boxes and coiled cable. In the second, show the finished rough-in with the panel in place. Keep a distinctive detail, like a strip of orange tape on a stud, in both frames. Use approved jobsite photos without faces or addresses.
8. **Rehearse the upload.** Send each photo immediately after its voice log, within 90 seconds of ticket creation. Leave the caption empty and keep the newest ticket unreviewed and unflagged. Check that the photo receipt names the same ticket. Use the actual ticket numbers throughout. If the preview is still loading, refresh Work Logs before the close-up.

---

## Pacing & Shot List (~3:50 Total)

| Time     | Screen                         | Beat                                                   | Why It Sells Jentyx                                                                        |
| :------- | :----------------------------- | :----------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| **0:00** | Crew Desk (Laptop)             | Cold open: the contractor pain                         | Frames dollars lost to messy WhatsApp chats & missed hours                                 |
| **0:20** | Phone 1 → Phone 2              | Jose sets today's goal & sends it to Carlos on WhatsApp | Zero forms; Carlos sees the goal on WhatsApp in seconds                                     |
| **1:00** | Phone 2 | Carlos logs 4h in Spanglish | Show the Westside goal on the receipt |
| **1:20** | Phone 2 → Laptop | Carlos sends the first jobsite photo | Match the WhatsApp image to the same ticket in Work Logs |
| **1:35** | Laptop | Expand the photo and play two seconds of audio | Show what the four hours produced |
| **2:15** | Phone 2 → Phone 1              | Carlos hits a blocker (`esperando el panel`)            | Ask flips to `⚠️ Blocked`; Jose gets instant escalation with exact quote                   |
| **2:55** | Phone 2 → AI Dispatcher        | Carlos logs 2h and uploads the finished rough-in        | Match the two photos, then show the completed ask                           |
| **3:30** | Laptop (Timesheets)            | Money shot: 9h payroll-ready + Off-Goal radar          | Connects WhatsApp voice notes directly to billable dollars & Change Orders                 |

---

## Scene 0 — Cold Open (0:00–0:20)

**On screen:** Laptop showing **Crew Desk** (clean, calm overview).

**Voiceover:**
> *"Every trade contractor runs their business on WhatsApp—and every week, hours go missing, blockers get buried in group chats, and extra work never gets billed. Crews won't download another app, and nobody wants Forms on a jobsite. Watch what happens when Jentyx sits quietly between the field and the office—like a digital office manager."*

---

## Scene 1 — One voice note, two site asks and a team notice (0:20–1:00)

Show Jose’s WhatsApp alongside Carlos’s. Jose records one uncaptained voice note.

> Tell Carlos to finish the electrical rough-in at Westside today, dile a Ana que arregle la puerta en Hillsdale y let the team know inspection is at 2.

**Jose’s combined receipt** (example goal numbers, all three sends accepted)

```text
Westside · Saved #4 — Finish the electrical rough-in
Carlos · 1 sent
Hillsdale · Saved #5 — Arregle la puerta
Ana · 1 sent
Team · 3 sent
```

**Carlos’s phone**

```text
Hey Carlos — message from Foreman Jose: finish the electrical rough-in at Westside today
inspection is at 2
```

Check Ana’s message includes “arregle la puerta en Hillsdale” and the inspection notice. Luis receives just the notice. If a message is held or queued, show its actual status and wait for delivery before describing it as sent.

**Voiceover**

> Jose gave two people their assignments and told everyone about inspection in one breath. Each worker sees their own instructions. The office can already track both jobs.

Pan to Plan & Activity. Show the door repair under Hillsdale and the rough-in under Westside. Leave Westside open for Carlos’s update in Scene 2.

---

## Scene 2 — Carlos logs four hours and sends a progress photo (1:00–1:35)

**1:00–1:20 · Phone 2.** Carlos holds the WhatsApp mic and records a voice note.

> Cuatro horas jalando rough-in eléctrico en Westside.

**Example receipt**

```text
Got it. 4h on ticket #10 · Westside (🎯 Finish the electrical rough-in). Reply UNDO to revert.
```

**Voiceover**

> Carlos logged four hours in Spanglish. See the target icon? That’s the rough-in Jose asked for this morning.

**1:20–1:35 · Stay on Carlos’s phone.** Tap **+** or the paperclip in the same WhatsApp chat. Open **Photos** or **Gallery**, choose the shot of the open wall and tap **Send** without a caption. Hold on the image bubble as the confirmation appears.

```text
Added photo to ticket #10.
```

**Voiceover**

> Now Carlos sends a photo. Same ticket, same four hours. Let’s see what the office gets.

---

## Scene 3 — From WhatsApp to the office screen (1:35–2:15)

1. **1:35–1:45.** Keep the WhatsApp photo in a small inset. On **Crew Desk**, open **Finish the electrical rough-in → 4h · 1 log**. In **Work Logs**, open Carlos’s ticket `#10`.
2. **1:45–2:00.** Choose **Data & Evidence → Media**. Find the same image, click **Pop**, and let it fill the screen for three seconds. Fade out the phone inset when the orange tape lines up in both shots.
3. **2:00–2:15.** Close the enlarged photo. Play two seconds of Carlos’s voice note, then pause on the transcript and the linked Westside ask.

**Voiceover**

> There’s the same wall, right down to that orange tape. The office can see what Carlos worked on, hear him describe it, and check the hours against Jose’s plan.

---

## Scene 4 — Blocker Hits, Escalates Automatically (2:15–2:55)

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

## Scene 5 — Show the finished rough-in (2:55–3:30)

**2:55–3:05 · Phone 2.** The panel has arrived. Carlos records his final voice note.

> Ya terminamos el rough-in eléctrico en Westside, dos horas.

```text
Got it. 2h on ticket #12 · Westside (✅ Finish the electrical rough-in). Reply UNDO to revert.
```

**3:05–3:15 · Upload the second photo.** Carlos sends the finished wall from the same chat, again without a caption. Hold on **“Added photo to ticket #12.”** The two hours came from the voice note.

**3:15–3:23 · Match cut.** On the laptop, open ticket `#12` in **Work Logs → Data & Evidence → Media** and click **Pop**. In the edit, cut from the earlier full-screen shot to this one, keeping the orange tape in place. Add small overlays **“Morning · 4h logged”** and **“Finished · 9h total”**. Let the change in the wall speak for itself for two seconds.

**3:23–3:30 · AI Dispatcher.** Enter `goals` and highlight the completed Westside rough-in. Use the actual response on screen.

**Voiceover**

> Same wall, a few hours later. The panel’s in. Carlos reported the job done, and the office can see exactly what changed.

---

## Scene 6 — The Money Shot: Payroll & Unplanned Work (3:30–3:50)

**On screen:** Laptop — click **Timesheets** in the left sidebar, then briefly gesture at **Crew Desk / Work Logs**.

**Clickthrough:**
1. Click **Timesheets** — point at Carlos's **9.0 hours** already totaled and priced from his Rate Card, with **Export Approved (CSV)** one click away.
2. *(Optional 5-second callout)* Mention the **Other / Unplanned Work** filter in **Work Logs**.

**Voiceover**

> Four hours this morning, three while the crew waited on the panel, and two to finish. That’s nine hours on Carlos’s timesheet, with photos of the work behind it.

**Closing line**

> Three voice notes, two photos, one job documented. All from WhatsApp.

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
