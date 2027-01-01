# Scenario 01 — Crew Updates (Text, Voice, Photos & Sub-tasks)

**Goal:** Verify that crew members can log single tasks, multi-part sub-tasks, Spanglish voice notes, follow-up details, photos, and blockers cleanly on WhatsApp without losing data or creating duplicate tickets.

**Actors:** Crew Member 1 (`Tomás` / `Carlos`) + Office Manager (web UI)  
**Site:** `Cedar Commons` (or your active primary site)

---

## Test Cases

### 01-A · Simple Text Work Log (Baseline)
- **Channel:** Crew WhatsApp
- **Send:**
  > `3 hours pouring building A slab at Cedar Commons`
- **Expected:**
  - Bot replies with a receipt confirming **3h**, site **Cedar Commons**, and a ticket number (`#<id>`).
  - Office → **Work logs**: New card appears with `3.0 h`, status `SUBMITTED` (or `PENDING REVIEW` depending on policy), and summary mentioning building A slab.
- **SQL check:** `buckets` row has `hours = 3`, matching `project_id`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 01-B · Spanglish Voice Note (Async Transcription + Tick)
- **Channel:** Crew WhatsApp (microphone)
- **Speak:**
  > `"Tres horas en el slab del edificio A en Cedar Commons, ya terminamos la mitad."`
- **Action:** Wait ~6s, then run the **tick command** from [README.md](./README.md) if the receipt hasn't arrived.
- **Expected:**
  - Transcription drains and bot replies with a receipt (**3h**, `Cedar Commons`, `ticket #<id>`).
  - Office → **Work logs**: Audio chip is playable on the ticket drawer and transcript text appears in **WhatsApp Thread** / **Data & Evidence**.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 01-C · Append Details & Photo to Existing Ticket (No Duplicate)
- **Precondition:** Use the ticket just created in **01-A** or **01-B**.
- **Send (text):**
  > `Finished curing spray on the north edge`
- **Then send (photo):** Attach 1 jobsite photo with caption `north edge slab`.
- **Expected:**
  - Bot appends the text and photo to the **same** ticket (does **not** create a second ticket for the same turn).
  - Office → **Work logs**: Open the ticket drawer → **Data & Evidence** shows both the appended note and the photo thumbnail.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 01-D · Photo Mismatch Flagging (Negative Control)
- **Send (photo):** Attach an unrelated photo (e.g., desk/keyboard/indoor mug) with caption:
  > `2 hours trenching electrical conduit at Cedar Commons`
- **Expected:**
  - Ticket still saves (never drop worker hours).
  - Office → **Work logs**: Card displays the **`Photo`** mismatch badge (`is_flagged = true`) with a reason in the detail drawer.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 01-E · Multi-Subtask Update in One Message
- **Send:**
  > `4 hours at Cedar Commons: finished rebar tie-in, set anchor bolts, and cleaned north staging area`
- **Expected:**
  - Single ticket records **4h** with all three sub-tasks preserved in `raw_text` / `summary` (nothing truncated).
  - Check whether the summary clearly reflects the multiple completed sub-tasks.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 01-F · Blocker Update with Hours
- **Send:**
  > `2 hours on building A slab at Cedar Commons, blocked waiting on concrete pump truck`
- **Action:** Run the **tick command** if needed.
- **Expected:**
  - Receipt confirms **2h** and logs the ticket cleanly.
  - Blocker language is preserved in the ticket summary/raw text so Scenario 03 can verify escalation to the foreman.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 01-G · Edit / Hours Guardrail & Ambiguous Disambiguation
- **Send (hours missing):**
  > `Worked on panel terminations at Cedar Commons`
- **Expected:**
  - Bot asks how many hours (does **not** silently drop the message).
- **Reply:**
  > `2.5`
- **Expected:**
  - Ticket saves with **2.5h**.
- **Follow-up (optional — test Cancel/Do Nothing):** If the bot ever asks *"Which of these should I apply your update to?"*, reply **`0`** and verify no existing ticket is overwritten.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 01-H · Worker Hours Self-Check (`My hours`)
- **Send:**
  > `My hours` (or `Mis horas`)
- **Expected:**
  - Bot responds with the worker's total logged hours for today (matching the sum of tickets logged in 01-A through 01-G).
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

## Exit Criteria
- [ ] All valid text & voice logs produce a ticket receipt with accurate hours and site.
- [ ] Appending notes/photos never creates duplicate tickets.
- [ ] `My hours` / `Mis horas` total matches Office → **Timesheets**.
- [ ] Zero silently dropped messages.
