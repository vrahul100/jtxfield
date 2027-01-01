# Scenario 02 — Goal Setting from Foreman & Relay to Crew

**Goal:** Verify that a foreman can set single or compound (multi-subtask) goals, use Tell-and-Track to save a goal **and** notify crew in one message, broadcast to a site/team, and get clear diagnostics when a worker or site cannot be resolved.

**Actors:** Foreman (`Marco` / `Jose`), Crew Member 1 (`Tomás Rivera`), Crew Member 2 (`Ana Perez` or `David Lopez`), Office Manager  
**Sites:** `Cedar Commons`, `Westside` (secondary site)

---

## Test Cases

### 02-A · Single Goal (No Relay)
- **Channel:** Foreman WhatsApp **or** Web AI Dispatcher
- **Send:**
  > `Today at Cedar Commons: finish the building A slab`
- **Expected:**
  - Receipt confirms goal saved: `Cedar Commons · Saved #<id> — Finish the building A slab`.
  - No message is sent to crew (goal creation only).
  - Office → **Crew desk** → **Active site asks**: Shows the new goal under `Cedar Commons`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 02-B · Compound Goal (Multiple Subtasks in One Message)
- **Send:**
  > `At Cedar Commons today: finish the rough-in and fix the back gate and clear the loading dock`
- **Expected:**
  - `splitCompoundObjectives` splits the compound instruction into **separate** trackable goal items (each with its own `#<id>`).
  - Office → **Crew desk**: All subtasks appear cleanly under `Cedar Commons`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 02-C · Tell-and-Track: Combined Goal + Direct Relay (Happy Path)
- **Send (WhatsApp or voice note):**
  > `Tell Tomas to finish the building A slab at Cedar Commons today`
- **Action:** Run the **tick command** from [README.md](./README.md) to deliver the outbound relay.
- **Expected:**
  - **Foreman receipt** contains **2 lines**:
    1. `Cedar Commons · Saved #<id> — Finish the building A slab` (or `Already tracking #<id>` if 02-A is still open!)
    2. `Tomas · Sent ...` (or `Queued` / `Held` during quiet hours)
  - **Tomás's WhatsApp** receives the localized relay (EN or ES based on `language_preference`), referencing the foreman and `building A slab`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 02-D · Multi-Clause Dispatch + Team Broadcast Overlap Merging
- **Precondition:** Two active crew members (`Tomás`, `Ana`).
- **Send:**
  > `Tell Tomas to finish electrical rough-in at Cedar Commons today, tell Ana to fix the back gate at Westside, and let the team know inspection is at 2.`
- **Action:** Run the **tick command**.
- **Expected:**
  - **One combined receipt** returned to the foreman in spoken order (2 saved goals + 2 direct assignments + 1 team broadcast).
  - `Tomás` receives **one merged message** (rough-in + inspection at 2) — not blocked by relay limits.
  - `Ana` receives **one merged message** (back gate + inspection at 2).
  - Any other active crew member receives `Inspection is at 2`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 02-E · Accent, Prefix & Voice-Typo Resilience (`resolveWorker`)
Test each variation when `Tomás Rivera` is the only active worker matching `Tom*`:

| Input | Expected Match |
|---|---|
| `Tell Tomas to check panel at Cedar Commons` | Matches `Tomás Rivera` (accent-folded) |
| `Tell @Tomás to check panel at Cedar Commons` | Matches `Tomás Rivera` (leading `@` stripped) |
| `Tell Rivera to check panel at Cedar Commons` | Matches `Tomás Rivera` (unique last name) |
| `Tell Tomaz to check panel at Cedar Commons` | Matches `Tomás Rivera` (1-char typo tolerance) |

- **Expected:** All resolve to `Tomás Rivera` without false `"Which worker or site?"` errors.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 02-F · Negative / Diagnostic Cases (No Silent Guesses)
Run these to confirm clear, actionable error messages instead of generic failures:

1. **Non-existent worker:**
   - Send: `Tell Zorro to sweep floor at Cedar Commons`
   - Expected: `Zorro · Not sent — no active worker named "Zorro".`
2. **Pending / inactive / foreman member** *(use an actual pending/inactive/foreman name in your dev DB)*:
   - Expected message explains why: `is still pending confirmation`, `is inactive`, or `is listed as a foreman, not crew`.
3. **Ambiguous first name** *(temporarily add two active workers named `Luis`)*:
   - Send: `Tell Luis to check conduit at Cedar Commons`
   - Expected: `Luis · Not sent — multiple matches: Luis Garcia, Luis Lopez. Use full name.` (nothing sent!).
4. **Broadcast to site with no active crew today:**
   - Send: `Ask Westside team for status` *(when nobody is assigned/logged on Westside today)*
   - Expected: `Westside · Not sent — no active crew on Westside today.`
5. **Goal + bad recipient partial success:**
   - Send: `Tell Zorro to inspect panel box at Cedar Commons today`
   - Expected: Goal **still saves** under `Cedar Commons`, while only the `Zorro` send line reports `Not sent`.

- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 02-G · Goal Lifecycle Commands (Complete / Cancel / Reopen)
- **Send:** `Goal done #<id>` (use a goal ID from 02-A/B)
  - Expected: `#<id> · completed`
- **Send:** `Reopen goal #<id>`
  - Expected: `#<id> · open`
- **Send:** `Cancel goal #<id>`
  - Expected: `#<id> · cancelled`
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

### 02-H · Duplicate Goal Idempotency
- **Send** the exact same instruction from **02-A** twice.
- **Expected:**
  - Second reply says **`Already tracking #<id>`** — no duplicate row created in `site_goals`.
- **Result:** `[ ] Pass  [ ] Fail` — Notes: _____________

---

## Exit Criteria
- [ ] Single, compound, and Tell-and-Track goals all appear under the right site in **Crew desk**.
- [ ] Outbound relays arrive on the crew member's WhatsApp after ticking.
- [ ] Overlapping direct + broadcast notices merge cleanly into one message per worker.
- [ ] Every failed target returns a specific, actionable reason (never a generic failure) without blocking valid goals in the same message.
