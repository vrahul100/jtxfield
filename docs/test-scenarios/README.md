# Manual Test Scenarios — Field Goals, Crew Updates & Relay

These guides break the end-to-end Jentyx workflow into **3 focused, manually executable test suites** covering sub-tasks, goal setting/relay, and goal correlation.

## Suites

| # | Document | What it covers | Est. time |
|---|---|---|---|
| 1 | [01-crew-updates.md](./01-crew-updates.md) | Crew text & voice logs, Spanglish, appending details/photos, hours edits, blockers, multi-task logs | 10–15 min |
| 2 | [02-foreman-goals-and-relay.md](./02-foreman-goals-and-relay.md) | Foreman goals, compound subtasks, Tell-and-Track relay, broadcasts, name resolution & error diagnostics | 10–15 min |
| 3 | [03-crew-update-goal-correlation.md](./03-crew-update-goal-correlation.md) | Linking crew progress, blockers & completions back to specific goals/subtasks + Office verification | 15–20 min |

---

## Before You Start (Checklist)

1. **App & DB running locally on DEV** (`ourvebdzvojdexygcmbl` — never prod):
   - Backend API: `http://localhost:3000`
   - Web Office UI: `http://localhost:5173`
2. **Test actors in the same company (`node_id`)**:
   - **Foreman** (e.g., `Marco` or `Jose`, `member_kind = 'foreman'`, `status = 'active'`)
   - **Crew Member 1** (e.g., `Tomás Rivera` or `Carlos Santiago`, `member_kind = 'crew'`, `status = 'active'`)
   - **Crew Member 2** (optional, for broadcast/ambiguity tests, e.g., `Ana Perez` or `David Lopez`, `status = 'active'`)
   - **Office Manager** (web login to verify Crew Desk, Work Logs, and Timesheets)
3. **Active test site(s)** (`is_active = true`, `is_inbox = false`):
   - Primary: e.g., `Cedar Commons` (or `Hillsdale Mall Expansion`)
   - Secondary (for cross-site / alias tests): e.g., `Westside`
4. **Local scheduler tick command** (required when `HARNESS_TICK_INTERVAL_MS` is off or you want immediate delivery of voice transcriptions, relays, and blocker alerts):
   ```bash
   CRON_SECRET=$(grep '^CRON_SECRET=' .env | cut -d= -f2-)
   curl -s -X POST http://localhost:3000/api/internal/harness/tick \
     -H "Authorization: Bearer $CRON_SECRET"
   ```

> **Tip:** Run the tick command after sending any **voice note** or **blocker update** if the reply hasn't arrived within ~6 seconds. Direct foreman relays (`Tell <worker> ...`) send immediately 24/7.

---

## Quick Verification SQL Cheat Sheet

Replace `:node_id` with your test company's ID.

```sql
-- 1. Check active members (status, role, accents)
SELECT id, company_id, full_name, status, member_kind, phone_number, language_preference
FROM members
WHERE company_id = :node_id
ORDER BY id;

-- 2. Recent goals & subtasks (linked via parent_goal_id)
SELECT id, project_id, parent_goal_id, title, status, risk_level,
       assigned_member_id, commitment_state, horizon, due_date, created_at
FROM site_goals
WHERE node_id = :node_id
ORDER BY id DESC
LIMIT 20;

-- 3. Recent work-log tickets & goal links
SELECT b.id, b.member_id, m.full_name, b.project_id, p.name AS project_name,
       b.hours, b.status, b.goal_id, b.goal_signal, b.goal_match_source,
       b.is_flagged, b.flag_reason, b.summary, b.created_at
FROM buckets b
JOIN members m ON m.id = b.member_id
LEFT JOIN projects p ON p.id = b.project_id
WHERE b.node_id = :node_id
ORDER BY b.id DESC
LIMIT 20;

-- 4. Pending/sent outbound WhatsApp intents (relays & blocker alerts)
SELECT effect_key, state, scope_ref, due_at, expires_at,
       payload->>'recipientId' AS recipient_id,
       payload->>'body' AS body,
       provider_message_id
FROM outbound_intents
ORDER BY due_at DESC
LIMIT 20;
```

---

## Manual Execution Log Template

| Suite / Case | Date | Result (`Pass` / `Fail` / `Skip`) | Ticket / Goal ID | Notes |
|---|---|---|---|---|
| 01-A … | | | | |
| 02-A … | | | | |
| 03-A … | | | | |
