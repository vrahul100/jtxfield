# Jentyx WhatsApp Chat Utilities & Zero-Dashboard Foreman Ops — Design

**Status:** Proposed Design (awaiting review)  
**Target files:** `src/controllers/webhook.ts`, `src/utils/normalize.ts`, `src/validators/MediaValidator.ts`, `src/services/chatUtilities.ts` (new), `src/services/foremanAgent/crewOnboarding.ts`, `src/services/foremanAgent/siteOps.ts` (new), `src/services/twilio.ts`, `db/migrations/0012_whatsapp_chat_and_foreman_ops.sql`

---

## 1. Goals & Design Principles

1. **Eliminate robotic dead-ends:** Natural requests like quote-replying `"Translate to Spanish"`, asking `"My hours"`, `"Switch to Spanish"`, or `"Help"` should work directly in WhatsApp instead of returning `"Got your message — no work ticket was created"`.
2. **Run a whole crew from WhatsApp (zero dashboard needed):** A foreman should be able to onboard crew, move workers between sites, create/update/geofence sites (via street address or a native WhatsApp Location Pin), and close sites or deactivate workers — all by text or voice note.
3. **Safety & RBAC first:**
   - All **Track 1 utilities** work for both **Crew** and **Foremen** (strictly scoped to the caller's own tickets/hours/company).
   - All **Track 2 crew/site mutations** require an **active Foreman (`member_kind = 'foreman'`)** in the same tenant (`company_id = node_id`). Workers attempting them get a clear permission refusal.
   - **Destructive actions** (`Remove / deactivate worker`, `Close / archive site`) require a **1-step `Reply YES to confirm` (5-minute TTL)** before any DB mutation occurs.
4. **Keep cost near \$0:**
   - Every query, language switch, site mutation, crew move, and onboarding command runs **100% deterministically (System 0)** — **0 LLM calls**, with Jev bounded-choice fallback only when a site nickname/city misses System 0.
   - Only **Translate** invokes `GENERAL_MODEL` (`openai/gpt-oss-20b` on Groq), strictly capped (`max_tokens: 300`), and metered via `recordUsageEvent`.

---

## 2. Webhook Routing Order (Zero Collisions)

Inside `src/controllers/webhook.ts` (after member auth + `inbound_receipts` idempotency):

```
1. Pending Member Activation ("YES" / "SI")           [existing — pending members only]
2. Quick Validation (now accepts WhatsApp Location Pins: Latitude + Longitude)
3. Member Auth + Active Check                         [existing]
4. LOCATION ON / LOCATION OFF                         [existing]
5. Pending Foreman Confirmation / Multi-step Draft    [NEW — active foremen only]
     ├─ "YES" / "SI" / "CONFIRM"  -> executes pending destructive action (5m TTL)
     ├─ "NO" / "CANCEL"           -> cancels pending confirmation / draft
     ├─ Number reply ("1", "2")   -> resolves pending Add-Crew site picker draft
     └─ WhatsApp Location Pin     -> attaches GPS coordinates to pending site/pin draft
6. Track 1: Chat Utilities (Crew + Foreman)           [NEW]
     ├─ Translate (quote-reply or inline)
     ├─ Language preference switch ("Speak Spanish" / "Switch to English")
     ├─ Natural self-service queries ("My hours", "My tickets", "Show #37", "My sites", "Address for Westside")
     └─ Role-aware Help ("Help" / "Ayuda")
7. Track 2: Foreman Setup & Site Ops (Foreman only)   [UPGRADED + NEW]
     ├─ Add crew (vCard contact share OR "Add Carlos +14155551234 [to Westside]")
     ├─ Move crew ("Move Carlos to RV Home", "Move everyone from Westside to RV Home")
     ├─ Remove / deactivate crew ("Remove Carlos") -> arms 5m YES confirmation
     ├─ Create site ("New site: Oakridge Plaza [, 1200 Main St, Austin TX]")
     ├─ Update site ("Update Westside address: ...", "Set Westside radius 350m",
     │               "Add alias for Westside: mall, fresno", "Set pin for Westside")
     └─ Close site ("Close site Oakridge Plaza") -> arms 5m YES confirmation
8. Voice Transcription + System 0 / Jev Gate          [existing]
9. Foreman Coordination Agent (relays, status, goals) [existing]
10. Crew Work Logger (tickets, hours, photos, GPS)    [existing]
```

> **Why this order is safe:**
> - Pending member activation (`YES`) only triggers for `status = 'pending'` members, so an active foreman replying `YES` to confirm `"Remove Carlos"` cleanly reaches Step 5.
> - Work logs like `"Add 2 hours"`, `"4h wiring"`, or `"change #21 to Westside"` never match Track 1/2 patterns and fall straight through to Step 10.
> - Active foremen still get full voice-note support: standalone voice notes can be transcribed before Step 6/7 so a foreman can even speak *"Move Carlos to Westside"* or *"New site Oakridge Plaza"*!

---

## 3. Track 1: Everyday Bilingual Chat Utilities (`src/services/chatUtilities.ts`)

### 3.1 Quote-Reply & Inline Translate
- **Patterns (EN + ES):**
  - Quote-reply / last-message translate:
    - `"Translate to Spanish"`, `"Translate to English"`, `"Translate this"`, `"In Spanish"`, `"En español"`, `"Traducir al español"`, `"Traducir al inglés"`, `"Traduce esto"`
  - Inline translate:
    - `"Translate to Spanish: bring 10 sheets of 5/8 drywall"`
    - `"Traducir al inglés: necesitamos 20 bolsas de cemento"`
- **Target text resolution (in priority order):**
  1. Inline text after `:` (if provided).
  2. Exact quoted outbound message via `OriginalRepliedMessageSid` looked up in `outbound_message_log` (handles async alerts like the **Photo Check mismatch warning**, foreman relays, and GPS requests 100% accurately!).
  3. Most recent outbound message sent to that member in `outbound_message_log` (covers TwiML replies whose MessageSid Twilio generates after our HTTP response!).
  4. If none exists, reply politely asking them to quote a message or write `Translate to Spanish: <text>`.
- **Target language inference:**
  - Explicit language named (`Spanish`/`español` → `es`, `English`/`inglés` → `en`).
  - If omitted (`"Translate this"` / `"Traduce esto"`), auto-flip between English and Spanish based on the source text.
- **Execution:** Calls Groq `GENERAL_MODEL` (`openai/gpt-oss-20b`) with a tight translation-only system prompt (preserving `#ticket` numbers, hours, URLs, and site names untouched) and records token cost via `recordUsageEvent({ category: 'translation', ... })`.

### 3.2 Language Preference Switch
- **Patterns:** `"Speak Spanish"`, `"Switch to Spanish"`, `"Habla español"`, `"Cambiar a español"`, `"Speak English"`, `"Switch to English"`, `"Habla inglés"`.
- **Action:** Updates `members.language_preference = 'es' | 'en'` (0 LLM cost) and replies in the newly selected language confirming the switch.

### 3.3 Natural Self-Service Queries (0 LLM cost)
- **Hours:** `"my hours"`, `"my hours today"`, `"my hours this week"`, `"how many hours do I have"`, `"mis horas"`, `"mis horas hoy"`, `"mis horas esta semana"` (replaces/extends `TOTAL` / `TOTAL HOY`).
- **Tickets:** `"my tickets"`, `"my logs today"`, `"mis tickets"` → lists up to 8 recent tickets from today (`#37 · 5h · Westside Mall Expansion · ⚠️ Photo mismatch`).
- **Single Ticket Lookup:** `"show #37"`, `"status of #37"`, `"ver #37"` → own ticket summary, hours, project, site-check status, and any mismatch flag.
- **Sites & Directions:**
  - `"my sites"`, `"list sites"`, `"what sites"`, `"mis obras"` → active projects for the company (with address & geofence status if set).
  - `"address for Westside"`, `"where is Westside"`, `"directions to Westside"`, `"dirección de Westside"` → fuzzy/Jev-matches the project and returns its saved street address + clickable Google Maps pin link (`https://maps.google.com/?q=lat,lng`).

### 3.4 Role-Aware Help (`"help"` / `"ayuda"` / `"commands"`)
- **Crew reply:** Concise 6-bullet bilingual cheat sheet (Log work, Add photo/details `#id`, `UNDO` / `submit`, `My hours` / `My tickets`, `Translate to Spanish`, `LOCATION ON/OFF`).
- **Foreman reply:** Extends existing foreman help with quick examples for **Add crew**, **Move crew**, **New/Update site**, **Drop GPS pin**, and **Translate**.

---

## 4. Track 2: Zero-Dashboard Foreman Onboarding & Site Ops

All actions below require `member.member_kind === 'foreman' && member.status === 'active'`.

### 4.1 Simplified Crew Onboarding (Upgrade `crewOnboarding.ts`)
- **Supported inputs:**
  - Share a **WhatsApp Contact card** (vCard) — zero typing!
  - Text: `"Add Carlos +14155551234 to Westside"` or `"Add worker Carlos +14155551234"` (EN + ES `Agrega / Añade`).
  - Optional role suffix: `"Add Carlos +14155551234 to Westside as Electrician"`.
- **Upgrades over current code:**
  - Uses our fuzzy + Jev project matcher (`matchProjectInText` → `matchProjectWithJev`) so `"Westside"` matches `"Westside Mall Expansion"` immediately!
  - When no site is specified and the company has multiple sites, replies with a clean **numbered list**:
    ```
    Which site should Carlos be assigned to?
    1. Westside Mall Expansion
    2. RV Home project
    Reply with the number or site name.
    ```
    Replying **`1`** (or `"Westside"`) completes onboarding — no more clunky `Job: #5` syntax!
  - Sends the newly added worker a concise bilingual WhatsApp welcome (`sendTwilioMessage`, non-fatal if sandbox/unopted) so they immediately have the thread on their phone.

### 4.2 Move Crew Between Sites (`src/services/foremanAgent/siteOps.ts`)
- **Single worker:** `"Move Carlos to RV Home"`, `"Put rv on Westside"`, `"Assign Ana to Oakridge"`, `"Mueve a Carlos a Westside"`.
- **Whole site transfer:** `"Move everyone from Westside to RV Home"`, `"Move the Westside crew to RV Home"`.
- **What it updates atomically:**
  1. Updates `members.assigned_project_id = targetProject.id`.
  2. Updates `members.last_confirmed_project_id = targetProject.id` and `members.project_confirmed_at = NOW()` (so their next log goes cleanly to the new site without re-asking!).
  3. Clears `members.last_site_check_project_id = NULL` and `members.last_site_check_prompted_project_id = NULL` (so their first log at the new site triggers a fresh optional GPS site check!).
- **Ambiguity safety:** If worker name matches 2 crew members (e.g., two `"Carlos"`es) or site name is ambiguous, replies listing the matches and refuses to guess.

### 4.3 Remove / Deactivate Worker (Destructive — 1-Step Confirmation)
- **Command:** `"Remove Carlos"`, `"Deactivate Carlos"`, `"Take Carlos off the crew"`, `"Desactivar a Carlos"`.
- **Step 1:** Checks worker exists and is not a foreman/self. Stores a 5-minute pending confirmation in `foreman_pending_actions`:
  > `⚠️ Deactivate Carlos Rodriguez (+14155551234)? Their past tickets and hours will be kept, but they won't be able to log new work. Reply YES to confirm or NO to cancel.`
- **Step 2:**
  - Foreman replies **`YES`** (`SI` / `CONFIRM`): sets `members.status = 'inactive'`, `assigned_project_id = NULL`, clears pending action, replies `Done. Carlos Rodriguez has been deactivated.`
  - Foreman replies **`NO`** (`CANCEL`): deletes pending action, replies `Cancelled — Carlos Rodriguez is still active.`

### 4.4 Create a New Site (with Auto-Geocoding!)
- **Commands:**
  - `"New site: Oakridge Plaza, 1200 Main St, Austin TX"`
  - `"Create site Oakridge Plaza at 1200 Main St, Austin TX"`
  - `"New site: Oakridge Plaza"` (no address yet)
  - Spanish: `"Nueva obra: Oakridge Plaza, 1200 Main St, Austin TX"`
- **Behavior:**
  1. Checks for duplicate active project name in the same company.
  2. If an address is provided, runs a fast server-side geocode (OpenStreetMap Nominatim, 3s timeout, non-fatal) to populate `latitude` & `longitude` automatically, using the company's `default_geofence_radius_m` (default `250m`).
  3. Inserts into `projects` (`is_active = true`, `is_inbox = false`).
  4. Replies:
     - If geocoded: `✅ Created site "Oakridge Plaza" (1200 Main St, Austin TX · 250m geofence active).`
     - If no address or geocode missed: `✅ Created site "Oakridge Plaza". Reply with a WhatsApp Location pin or "Update Oakridge Plaza address: <street>" anytime to enable GPS site check.` (and arms a 10-min pin draft so dropping a pin right after sets its coordinates in 1 tap!).

### 4.5 Update Site (Address, Radius, Aliases, or Native WhatsApp Location Pin!)
- **Address update:** `"Update Westside address: 9592 N Dominion Dr, Fresno CA"` → saves address + auto-geocodes `latitude`/`longitude`.
- **Geofence radius:** `"Set Westside radius 400m"` / `"Update Westside radius to 150m"` → validates `25–5000m`, updates `projects.radius`.
- **Aliases:** `"Add alias for Westside: mall, fresno"` → merges cleanly into `projects.aliases` JSON array.
- **Native WhatsApp Location Pin (Stand-on-site Geofencing!):**
  - Foreman sends `"Set pin for Westside"` (or `"Set location for Westside"` / `"Ubicación para Westside"`) → arms a 10-minute `set_site_pin` draft in `foreman_pending_actions` and replies:
    > `📍 Drop a WhatsApp Location pin now (📎 → Location) to set the geofence center for Westside Mall Expansion.`
  - Foreman drops the pin → Twilio sends `Latitude` & `Longitude` (and optional `Address` / `Label`) → updates `projects.latitude`, `projects.longitude`, `projects.address` (if empty or provided), and `projects.radius = COALESCE(radius, default_geofence_radius_m)` → replies:
    > `✅ Geofence updated for Westside Mall Expansion (36.8755, -119.7635 · 250m radius).`
  - **Shortcut:** If a foreman drops a WhatsApp Location pin *without* first texting `"Set pin for ..."`, reply with a numbered list of active sites (`"Got your location pin! Which site should I set this pin for? 1. Westside Mall Expansion 2. RV Home project"`) and save the pin coordinates in `foreman_pending_actions` so replying `1` sets it in 1 tap!

### 4.6 Close / Archive Site (Destructive — 1-Step Confirmation)
- **Command:** `"Close site Oakridge Plaza"`, `"Archive site Oakridge Plaza"`, `"Cerrar obra Oakridge Plaza"`.
- **Step 1:** Resolves site (unambiguous match). Stores a 5-minute pending confirmation in `foreman_pending_actions`:
  > `⚠️ Close site "Oakridge Plaza"? Crew won't be able to log new hours to it (past tickets and reports stay intact). Reply YES to confirm or NO to cancel.`
- **Step 2:**
  - **`YES`**: sets `projects.is_active = false`, clears `assigned_project_id` / `last_confirmed_project_id` pointing to that site, replies `Done. "Oakridge Plaza" is now closed.`
  - **`NO` / `CANCEL`**: cancels cleanly.

---

## 5. Database Changes (`db/migrations/0012_whatsapp_chat_and_foreman_ops.sql`)

Two small, focused tables (both with RLS enabled for `service_role`):

1. **`outbound_message_log`** — enables reliable quote-reply translation for both async Twilio sends (like photo-mismatch alerts) and synchronous TwiML replies:
   ```sql
   CREATE TABLE IF NOT EXISTS outbound_message_log (
       id bigserial PRIMARY KEY,
       node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
       member_id integer NOT NULL REFERENCES members(id) ON DELETE CASCADE,
       provider_message_id text,
       channel varchar(16) NOT NULL DEFAULT 'whatsapp',
       body text NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now()
   );
   CREATE INDEX IF NOT EXISTS idx_outbound_msg_log_member_recent
       ON outbound_message_log (node_id, member_id, created_at DESC);
   CREATE INDEX IF NOT EXISTS idx_outbound_msg_log_provider_sid
       ON outbound_message_log (provider_message_id) WHERE provider_message_id IS NOT NULL;
   ```
2. **`foreman_pending_actions`** — unifies 5-minute `YES/NO` destructive confirmations and 10-minute WhatsApp pin / site-picker multi-step flows (one active pending action per foreman):
   ```sql
   CREATE TABLE IF NOT EXISTS foreman_pending_actions (
       node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
       foreman_id integer NOT NULL REFERENCES members(id) ON DELETE CASCADE,
       action_type varchar(32) NOT NULL,
       payload jsonb NOT NULL,
       expires_at timestamptz NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (node_id, foreman_id)
   );
   ```

---

## 6. Cleanly Separated Chat Tools Architecture (`src/services/chatTools/`)

Every chat capability lives in its own single-purpose tool module implementing the typed `ChatTool<TMatch>` contract (`id`, `name`, `description`, `riskTier`, `allowedRoles`, `priority`, `match`, `execute`) and is dispatched through one central registry shared across WhatsApp/SMS (`src/controllers/webhook.ts`) and the Web Chat Bar (`src/controllers/dispatcherChat.ts`):

```text
src/services/chatTools/
├── types.ts                        # ChatTool<TMatch> contract, context, outcome, descriptor
├── shared.ts                       # Outbound log, pending-action store, project/member resolvers, Nominatim geocoder
├── registry.ts                     # Priority-ordered DEFAULT_CHAT_TOOLS, uniform RBAC enforcement, runChatTools(), listChatTools()
├── index.ts                        # Clean public barrel export
└── tools/
    ├── pendingConfirmation.ts      # Priority 10 — YES/NO destructive confirmations & WhatsApp Location Pins
    ├── locationConsent.ts          # Priority 15 — LOCATION ON / OFF / UBICACION ON / OFF
    ├── translate.ts                # Priority 20 — Quote-reply & inline EN ↔ ES translation (GENERAL_MODEL)
    ├── languagePreference.ts       # Priority 25 — Persistent EN/ES language switch
    ├── workerSelfService.ts        # Priority 30 — My hours / TOTAL, My tickets, Show #id
    ├── siteDirectory.ts            # Priority 35 — My sites, Address for <site> (+ Google Maps link)
    ├── help.ts                     # Priority 40 — Role-aware Help menu
    ├── crewRoster.ts               # Priority 50 — Foreman-only Move worker, Move everyone, Remove worker (YES confirm)
    └── siteManagement.ts           # Priority 55 — Foreman-only New site, Update address/radius/aliases, Set pin, Close site (YES confirm)
```

- **Twilio & Validator Adjustments:**
  - `src/types/messaging.ts` & `src/utils/normalize.ts`: parses `body.Latitude`, `body.Longitude`, `body.Address`, `body.Label` into `normalized.location`.
  - `src/validators/MediaValidator.ts`: allows messages carrying valid `Latitude` + `Longitude` even when `Body` is empty and `NumMedia === '0'`.
  - `src/controllers/webhook.ts`, `src/harness/media.ts`, `src/controllers/locationCheck.ts`: log sent messages into `outbound_message_log` via `recordOutboundMessage`.

---

## 7. Verification Plan

1. **Unit tests (`tests/chat-utilities.test.ts`):**
   - Registry invariants (unique IDs, priority ordering, foreman-only RBAC declarations).
   - Per-tool parser tests for `translate`, `languagePreference`, `workerSelfService`, `siteDirectory`, `help`, `crewRoster`, and `siteManagement`, plus non-interference with work logs and ticket edits.
   - Location pin normalization (`Latitude`/`Longitude`) and validator pass-through.
2. **Real-PostgreSQL integration tests (`tests/api-crud.test.ts`):**
   - Full `runChatTools(...)` E2E: quote-reply translate hitting exact `provider_message_id`, language switch, address + Google Maps lookup, role-aware help, registry-enforced worker RBAC denial, site creation + geocoding + radius + aliases + WhatsApp Location Pin drop, crew move (verifying MRU + GPS cache reset), `NO` cancellation + `YES` confirmation for `Remove worker` and `Close site`, and shared Web Chat Bar (`POST /api/dispatcher/chat`) dispatch.
3. **Full build check:** `npm run build:api`.
