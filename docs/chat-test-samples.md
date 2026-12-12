# Chat test samples

Conversations to send by hand so the product feels like a workday, not a command list. The checkbox version is [chat-test-list.md](./chat-test-list.md).

**Who**

- **Mike** is the foreman. Talk to him in the **AI Dispatcher** drawer (no Twilio charge) or from his WhatsApp.
- **David** is the crew member. He only uses WhatsApp.
- Job name in these samples is **Westside**. Swap in a real active project if yours is named something else.
- Ticket numbers in the replies (`#10`, `#11`) are examples. Use the number the app just gave you.

**App** lines are the usual reply. Wording is stable. Hours, names, and ticket ids follow what you just sent.

---

## Crew — David on WhatsApp

### Log the morning, then keep going on the same job

David is on more than one job, and he has not logged anything in the last 3 hours.

**David:** electrical work for 3 hours

**App:**
```
Select the project for "Electrical work":
1. Westside
2. Residential Complex Phase 2
Reply with the project number or name.
```

**David:** 1

**App:** Got it. 3h on ticket #10 · Westside. Reply UNDO to revert.

The next log inside 3 hours stays on Westside. No picker.

**David:** 2.5 hours pulling conduit

**App:** Got it. 2.5h on ticket #11 · Westside. Reply UNDO to revert.

Naming the other job overrides that.

**David:** 4 hours drywall at Residential Complex Phase 2

**App:** Got it. 4h on ticket #12 · Residential Complex Phase 2. Reply UNDO to revert.

### Photo with the hours in the caption

Send one photo. Caption:

**David:** framing wall for 3 hours

**App:** Got it. 3h on ticket #13 · Westside. Reply UNDO to revert.

The photo is evidence. It is saved on the ticket. If the picture is clearly the wrong trade (a garden, with a caption that says electrical), David still gets the same receipt. Open **Work logs** and look for the mismatch flag. The chat does not argue with him.

### Several photos, one job

Send 3 photos in one album. Caption:

**David:** additional work for 5 hours

**App:** Got it. 5h on ticket #14 · Westside. Reply UNDO to revert.

Later photos in the same burst attach to that ticket:

**App:** Added photo to ticket #14 (2 photos).

**App:** Added photo to ticket #14 (3 photos).

Work logs shows one ticket, three photos.

### Photos first, hours after

Send 2 photos and no caption.

**App:** How many hours on Westside #15?

**David:** 3.5

**App:** Got it. 3.5h on ticket #15 · Westside. Reply UNDO to revert.

### Voice note

Send a voice note, no typed text:

> Spent four and a half hours installing outlets at Westside.

**App:** Got it. 4.5h on ticket #16 · Westside. Reply UNDO to revert.

The audio clip and the transcript sit on the ticket.

### Fix your own ticket, then take it back

**David:** #10 change to 4 hours

**App:** Got it. 4h on ticket #10 · Westside. Reply UNDO to revert.

Within 3 minutes:

**David:** UNDO

**App:** Undone. #10 restored to 3 hours.

Move it to another job:

**David:** #10 Residential Complex Phase 2

**App:** Moved ticket #10 to Residential Complex Phase 2.

### Put a photo on a ticket you already logged

**David:** I'm about to send a photo for #10

**App:** Ready. Send the photo for ticket #10.

Then send the photo with no caption.

**App:** Added the photo to ticket #10. Reply UNDO to take it off.

Or skip the warning and caption the photo `#10`.

### Someone else's ticket

**David:** #1 change to 9 hours

`#1` belongs to another worker.

**App:** Only Ana can change her hours on #1

### Progress, then a blocker

No hours. This is a status, not labor.

**David:** Westside framing ready for inspection

**App:** Recorded progress update #17 on Westside.

Hours and a blocker in the same text:

**David:** 3.5 hours framing at Westside, waiting on brackets

**App:** Got it. 3.5h on ticket #18 · Westside. Reply UNDO to revert.

If Mike has a goal on that job, the blocker shows up on his side. When the material shows up:

**David:** The brackets arrived

That clears the blocker. It does not add hours.

### Spanish

David's language is Spanish, or he just writes in Spanish.

**David:** 4 horas y media instalando tablaroca en Westside

**App:** Listo. 4.5h en el ticket #19 · Westside. Responde UNDO para revertir.

### Totals, a pause, and messages that should stay quiet

**David:** TOTAL HOY

**App:** You have logged 7.5 hours today.

**David:** TOTAL

**App:** You have logged 12 hours this week.

**David:** busy

Nudges pause for 8 hours. `driving` and `ocupado` do the same.

**David:** ok

**David:** thanks

**David:** 👍

No reply. That is the point.

**David:** heading to Westside now

**App:** Got your message — no work ticket was created. To log work, include your hours, a photo, or a progress update (e.g., "4 hours drywall on Westside").

**David:** what time is lunch?

Same reply. No ticket.

---

## Foreman — Mike in the AI Dispatcher

Same lines work from Mike's WhatsApp. Adding a person (`Add Juan…`) is WhatsApp only, because that is where the contact card arrives.

### Open the day

**Mike:** hi

**App:** Hey Mike. What do you want the crew to accomplish today or this week? Reply "Today: …" or "This week: …". Send "projects" for progress.

**Mike:** help

**App:**
```
Text me like a dispatcher.
• "who's missing hours" / "how's the crew"
• "tell Carlos to add photos to #12" or "@Carlos check #12"
• "let the team know inspection is at 2pm" or "ask the Westside crew for an update"
• "Today: finish Westside framing"
• "wrap up"

Photos and "4 hours drywall" still log your own work.
I won't invent hours or rewrite someone's time from this thread.
```

### Set the plan, then look at it

**Mike:** Today: finish electrical work at Westside

A daily goal is saved. David is not texted.

**Mike:** This week: Westside framing ready for inspection

**Mike:** goals

You get the active goals, what is blocked, and today's hours. `projects` and `where do things stand?` are the same question.

**Mike:** goal done #1

Closes goal 1. Use the id from the goals reply.

**Mike:** cancel goal #2

### Who is working

**Mike:** status

**App:**
```
Crew today (Wed):
• David Builder — 3h · Westside
3h logged. 0 still open.
```

**Mike:** who's missing hours?

Same snapshot, with anyone at 0h or sitting on a draft called out as `hours missing`.

**Mike:** status on Westside

The same list, only people with work on Westside.

**Mike:** who is my crew?

Freeform. The dispatcher looks up the roster (David Builder, plus anyone else assigned to Mike).

**Mike:** how many hours did David log today?

Freeform. It reads today's tickets and answers from those, it does not text David.

**Mike:** what active projects do we have?

Freeform. It lists the active jobs.

**Mike:** wrap up

End-of-day snapshot, plus: this does not lock payroll. Each person can still correct their own ticket until the day is sealed. `eod` and `cierre` are the same.

### Ask one person

The person's name is the word right after ask, tell, text, or let.

**Mike:** ask David if the electrical rough-in is done

**App:** Texted David Builder: "if the electrical rough-in is done". I'll pass you the reply.

David's phone gets:

**App → David:** Hey David — Mike has a question on today's work: if the electrical rough-in is done

David quote-replies that message:

**David:** Yes, rough-in is done

Mike's dispatcher shows:

**App:** David Builder replied to "if the electrical rough-in is done": "Yes, rough-in is done"

Other ways to reach the same person:

**Mike:** tell David to update #10 and add more details

**Mike:** @David please add a clearer photo to #10

**Mike:** David: pick up the brackets before noon

**Mike:** let David know inspection moved to 2pm

Each of those texts David once. A second ping the same shift, before he answers, comes back as: I already texted David Builder today and they haven't answered.

After 6:00 PM local time the text is held until 6:30 AM instead of waking him.

### Ask a job, or the whole crew

**Mike:** ask the Westside crew for an update

**App:** Asked David Builder on Westside: "for a status update".

**Mike:** let the team know safety meeting at 7am tomorrow

**App:** Texted the team (David Builder): "safety meeting at 7am tomorrow".

### A blocker comes back to you

This only works if the goal from the morning is still open.

**David:** 3 hours framing at Westside, waiting on brackets

The goal goes to blocked. Mike can answer in plain language. He does not have to say "ask David".

**Mike:** Pick them up at Home Depot under PO #44

David receives:

**App → David:** Update from Mike (Westside — waiting on brackets): Pick them up at Home Depot under PO #44

### Add someone (WhatsApp only)

**Mike:** Add Juan Perez +12025550199 to Westside

**App:** Added Juan Perez to Westside. They can text this WhatsApp number to start logging work.

If you leave the job off, or you share a contact card:

**App:** Which job is Juan Perez working on? Reply "Job: #1" or put the exact name after "Job:". Jobs: #1 Westside, #2 Residential Complex Phase 2.

**Mike:** Job: #1

### Mike's own hours

A foreman who is also on the tools uses the same logger as David. Send this from Mike's WhatsApp.

**Mike:** 3 hours site walkthrough at Westside

**App:** Got it. 3h on ticket #20 · Westside. Reply UNDO to revert.

Photo plus caption `2 hours material check` does the same, on Mike's own ticket.

### What he cannot do from chat

**Mike:** change David's hours to 8

**App:** I won't change hours from this chat. That writes payroll. Have them text the correction, or edit the ticket in the office app.

**Mike:** #10 change to 8 hours

`#10` is David's ticket.

**App:** Only David can change their hours on #10

---

## One afternoon, both phones

Run this in order when you want the whole loop in about ten minutes.

1. **Mike, dispatcher:** `Today: finish electrical work at Westside`
2. **David, WhatsApp:** three photos, caption `electrical work for 4 hours`
   Watch one ticket with three photos land in Work logs.
3. **David:** `2 hours panel labeling`
   No project question. It stays on Westside.
4. **David:** `#<that ticket> change to 2.5 hours` then `UNDO`
5. **David:** one unrelated photo, caption `plumbing repair 2 hours`
   Receipt is normal. Work logs shows the mismatch flag. Resolve it there.
6. **Mike:** `status` then `how many hours did David log today?`
7. **Mike:** `tell David to add panel numbers to #<first ticket>`
   The text arrives on David's phone.
8. **David:** quote-reply `Added panel B2 and B4`
   It shows up in Mike's dispatcher thread.
9. **David:** one photo, no caption
   Work logs shows a ticket waiting on hours. Add the hours from the office, or have David reply `3`.
10. **Office:** open Usage & Costs and find this conversation.

---

## Phrases that miss

These look like English and do not do what you mean. Send the line under it instead.

| You might type | What the app does | Send this |
| --- | --- | --- |
| `ask for status from David` | Treats **for** as the person's name | `ask David for a status update` |
| `get status from rv` | Looks up the letters **rv**. Your crew is David Builder | `how many hours did David log today?` |
| `4 hours` with no photo, on a job that requires one | Saves the hours and asks for a photo | Send the photo, or add one with caption `#<ticket>` |
