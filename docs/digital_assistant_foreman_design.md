# Jentyx Field: Digital Assistant Foreman

**Status:** First slice is in the WhatsApp webhook  
**Who it is for:** A foreman who runs a field crew. They text one thread, the way they would text a dispatcher.  
**Who it is not for:** The worker logging their own hours. That app is [worker reporting](./worker_reporting_design.md).

Muse and Instinct are the form factor, not the feature list. You do not open a dashboard or learn a prompt. You text an assistant that already knows your people, and it goes and does the thing. It texts back when something needs you. It does not chatter.

---

## 1. The thread

The foreman uses the same WhatsApp number as the crew. `members.member_kind = 'foreman'` routes their message to this agent. `members.role` stays the trade (General Labor, Carpenter) because rate cards read it.

Two kinds of message share the thread:

| They send | What happens |
| :--- | :--- |
| "Who's missing hours", "how's the crew", "wrap up" | The agent answers from today's tickets. |
| "Status on Downtown", "how's Downtown" | The agent filters today's crew snapshot for that specific project. |
| "Ask Carlos if the trench was included" | The agent texts Carlos, once, and brings the reply back. |
| "Ask the Downtown crew if inspection passed" | The agent queries all active workers on Downtown today, pings each within safety limits, and streams replies back to the foreman. |
| A photo, "4 hours drywall", "#11 change to 6 hours" | Falls through to the worker logger. The foreman can still log their own work (voice or text). |
| "Change Mike's hours to 3" | Refused. That writes payroll. Mike texts the correction, or the office edits the ticket. |

The agent does not invent hours. An open draft stays "hours missing." A person with no ticket stays "nothing logged."

## 2. What it will and will not do on its own

This is the Sentinel split those personal agents use: the part that talks is not the part that gets to act for free.

**Does immediately**

- Read the crew's day and answer.
- Text one question the foreman just dictated, inside the rules below.
- Hand the worker's reply back to the foreman.

**Does not do**

- Write or guess hours.
- Text a worker during quiet hours (6:00 PM–6:30 AM in `nodes.timezone`).
- Text a worker who has not messaged in 24 hours. WhatsApp will drop a freeform message outside that window. They have to text in first. A later slice can use an approved template.
- Text the same worker a second time in one local day while the first question is still unanswered.
- Send the 5:00 PM Template D summary. The worker app owns the worker-facing sweep. This agent talks to the foreman.

When a node has at least one worker with `foreman_member_id` pointing at this foreman, that is the crew. Otherwise the crew is every active worker on the node. Set the link once a company has two crew leads, or the second foreman will see everyone's day.

## 3. A day with it

Sam texts "hey" on the way to the job. The reply offers three moves: the crew, who's missing hours, or ask someone.

At 1:00 PM Sam texts "who's missing hours."

```
Crew today (2026-09-26):
• Carlos Diaz — 6h · Downtown
• Mike Chen — hours missing · Framing
6h logged. 1 still open.
```

Sam texts "ask Mike how long the framing took." Mike's phone gets one message, in Mike's language: Sam has a question on today's work. Mike's next text (not a photo) comes back to Sam: `Mike Chen replied to "...": "3 and a half hours"`. The photo Mike sends after that still logs as work.

At 3:00 PM Sam texts "ask the Downtown crew if inspection passed." The agent identifies all crew members logged on Downtown (Carlos and Mike), validates quiet hours and 24h WhatsApp windows, and sends the question to each in their language. As replies arrive, they stream back into Sam's thread.

"Wrap up" is the same picture plus one line: this does not lock payroll. Each worker can still correct their own ticket until the worker app seals the day.

## 4. Where it lives

```
WhatsApp
  → /twhook
      → member_kind = foreman?
           → classify
                → crew command → foremanAgent
                → own labor    → existing worker logger
      → worker with pending_relay and a text reply?
           → forward to the foreman, then ack
           → a photo, or an open hours draft, stays on the worker logger
```

Code:

| File | Role |
| :--- | :--- |
| `src/services/foremanAgent/classify.ts` | Crew command vs own labor. |
| `src/services/foremanAgent/handle.ts` | Crew snapshot, one relay, reply routing. |
| `src/services/foremanAgent/time.ts` | Node-local work day and quiet hours. |
| `drizzle/0003_foreman_crew.ts` | `nodes.timezone`, `members.member_kind`, `members.foreman_member_id`, `members.pending_relay`, `crew_relays`. |

`PUT /api/members/:id` accepts `memberKind` (`foreman` or `worker`) and `foremanMemberId`. Those columns have to exist first.

Until the migration runs, `member_kind` is absent and every phone stays on the worker logger. Nothing in the current path changes.

## 5. Turn it on

```bash
npx tsx drizzle/0003_foreman_crew.ts
```

```sql
UPDATE nodes SET timezone = 'America/Los_Angeles' WHERE id = <node>;
UPDATE members SET member_kind = 'foreman' WHERE phone_number = '+1...';
UPDATE members SET foreman_member_id = <foreman id> WHERE id IN (<worker ids>);
```

## 6. Extending with Additional Flows & Nudges
 
The architecture is designed to add new flows and nudges without changing the core worker logger:

### Adding New Flows & Nudges
1. **Define Intent in `classify.ts`**: Add a discriminated union variant to `ForemanIntent` and a corresponding regex pattern (or LLM intent extractor) with clear disambiguation.
2. **Execute in `handle.ts`**: Implement the domain logic in a dedicated handler function, enforcing:
   - Quiet hours checks (`isQuietHours`)
   - 24h WhatsApp customer care window check (`withinCustomerCareWindow`)
   - Anti-spam frequency caps (e.g. 1 question per worker per day)
   - Read-only safety boundaries (never rewrite hours directly)
3. **Persist State**: Use `crew_relays` and `members.pending_relay` for conversation context across minutes/hours.

### Upcoming Flows:
- **Project-Level Status Aggregation (Implemented)**: Foreman asks about a project or crew (`"ask the Downtown crew if inspection passed"`), agent queries all active workers on that project and streams back their responses.
- **Morning Missing-Hours Alert**: One proactive note to the foreman at 9:30 AM if active crew members have not yet checked in with work logs.
- **Hold & Release (Quiet Hours Queueing)**: When the foreman dictates a question during quiet hours (e.g. 9:00 PM), the agent buffers it and dispatches it at 6:30 AM when the crew's shift begins.
- **Automated Shift End Sweep**: A 4:30 PM reminder to workers with open drafts to log hours before payroll sealing.
- **Approved WhatsApp Templates**: For reaching workers outside the 24-hour window using Twilio Content API templates.

The worker logger remains the system of record. This agent reads it and taps a person. It does not become a second place hours are written.
