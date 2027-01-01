# Scenario 03 — Crew Update & Correlation with Goal

**Goal:** Verify the full closed loop: a foreman sets a goal (or subtask), a crew member sends natural updates (in English or Spanglish) with **no goal ID**, and Jentyx automatically correlates progress, blockers, and completion back to the right goal — while leaving unrelated work unlinked and alerting the foreman on blockers.

**Actors:** Foreman (`Marco` / `Jose`), Crew Member 1 (`Tomás Rivera`), Office Manager  
**Site:** `Cedar Commons`

---

## Setup (Clean Starting Goal)

1. From **Foreman WhatsApp** (or AI Dispatcher), send:
   > `Tell Tomas to finish the building A slab at Cedar Commons today`
2. Run the **tick command** from [README.md](./README.md).
3. Record the created Goal ID: `GOAL_ID = #______`
4. Verify in SQL:
   ```sql
   SELECT id, title, status, risk_level FROM site_goals WHERE id = :goal_id;
   ```
   Expected: `status = 'open'`.

---

## Test Cases

### 03-A · Progress Update Correlates Automatically (`in_progress`)
- **Channel:** Crew WhatsApp (`Tomás`)
- **Send (text or voice — no goal ID!):**
  > `3 hours working on the building A slab at Cedar Commons, forms are half done`
- **Action:** Tick if voice note.
- **Expected:**
  - Crew gets normal ticket receipt (`3h`, `Cedar Commons`, `ticket #<t1>`).
  - **SQL / Office check:**
    - Ticket `#<t1>` has `goal_id = GOAL_ID` and `goal_signal = 'progress'`.
    - Goal `GOAL_ID` transitions to **`in_progress`** (or shows `3h · 1 log` in **Crew desk → Active site asks**).
    - **Work logs** card shows the goal pill linked to `Finish the building A slab`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 03-B · Blocker Update Correlates & Alerts Foreman (`blocked`)
- **Channel:** Crew WhatsApp (`Tomás`)
- **Send (text or voice):**
  > `2 hours on the building A slab at Cedar Commons, blocked waiting on the concrete pump`
- **Action:** Run the **tick command** to dispatch the blocker alert.
- **Expected:**
  - Crew ticket `#<t2>` saves with **2h**, `goal_id = GOAL_ID`, and `goal_signal = 'blocked'`.
  - Goal `GOAL_ID` transitions to **`blocked`** (`risk_level = 'blocked'`).
  - **Foreman WhatsApp** (and **AI Dispatcher** feed) receives a blocker alert naming `Cedar Commons`, the goal title, `Tomás`, and `ticket #<t2>`.
  - **Office → Crew desk** and **Work logs** show the amber/blocked indicator (NOT green/Done!).
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 03-C · Spanglish Completion Update Closes the Loop (`completed`)
- **Channel:** Crew WhatsApp (`Tomás`)
- **Send (text or voice):**
  > `5 horas terminamos el slab del edificio A en Cedar Commons`
- **Action:** Tick if voice note.
- **Expected:**
  - Crew ticket `#<t3>` saves with **5h**, `goal_id = GOAL_ID`, and `goal_signal = 'completed'`.
  - Goal `GOAL_ID` transitions to **`completed`**.
  - **Crew desk → Active site asks** shows the goal checked off with total hours (`10h · 3 logs` across `t1 + t2 + t3`).
  - **Timesheets** shows `10.0 h` total for `Tomás`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 03-D · Unrelated / Unplanned Work Stays Unlinked (Negative Control)
- **Channel:** Crew WhatsApp (`Tomás`)
- **Send:**
  > `1.5 hours unloading lumber delivery in the south yard at Cedar Commons`
- **Expected:**
  - Ticket `#<t4>` saves cleanly with **1.5h**.
  - `goal_id` is **`NULL`** (does NOT erroneously attach to `Finish the building A slab`!).
  - **Crew desk → Active site asks** shows `+1.5h general / unplanned (1)`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 03-E · Multi-Subtask Disambiguation (2 Sibling Goals Open)
- **Setup:** From Foreman WhatsApp, create two open goals at `Cedar Commons`:
  > `At Cedar Commons today: finish electrical rough-in and install panel box`
- **Crew sends update 1:**
  > `2 hours finishing the electrical rough-in at Cedar Commons`
  - **Expected:** Links **only** to `finish electrical rough-in` (marks it `completed`), leaves `install panel box` `open`.
- **Crew sends update 2:**
  > `3 hours installing the panel box at Cedar Commons, waiting on breakers`
  - **Expected:** Links **only** to `install panel box` (marks it `blocked`), sends blocker alert for the panel box goal — does **not** reopen `electrical rough-in`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 03-F · Foreman Asks Status / End-of-Day Check
- **Channel:** Foreman WhatsApp **or** Web AI Dispatcher
- **Send:**
  > `goals` (or `How is Cedar Commons doing?`)
- **Expected:**
  - Reply accurately reflects each goal's live status:
    - Completed goal shows `✅` + hours + ticket `#`.
    - Blocked goal shows `⚠️` (never falsely shown as `✅ Done`!).
    - Unplanned work shows separately under `Other site work`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 03-G · Manual Goal Link / Status Filter Verification in Office UI
1. Open **Work logs** (`/tickets`) → expand **Filters** → open **All Site Asks** dropdown:
   - Filter **`Linked to Ask`**: Shows `t1`, `t2`, `t3` (and excludes `t4`).
   - Filter **`Other / Unplanned`**: Shows `t4`.
   - Filter by the specific goal title: Shows only tickets tied to that goal.
2. Open **Crew desk** (`/crew`):
   - Verify **Reopen** / **Done** buttons update the goal state cleanly.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

## Exit Criteria
- [ ] Crew updates link to the right goal **without** mentioning any goal ID.
- [ ] Blocked goals trigger a foreman alert and render as blocked everywhere (WhatsApp, AI Dispatcher, Crew Desk, Work Logs).
- [ ] Completion updates mark the goal `completed` and aggregate hours match Timesheets (`3 + 2 + 5 = 10h`).
- [ ] Unrelated work stays `unlinked` (`goal_id IS NULL`) and shows under `Other / Unplanned`.
- [ ] Multi-subtask goals correlate independently without cross-contaminating sibling status.
