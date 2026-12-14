# Jentyx GPS Site Check — Design Document

**Status:** Canonical implementation design (v2 — incorporates architecture, geofence accuracy, audit-label, security, and privacy-retention revisions)\
**Related:** [AI Dispatcher & Unified Coordination Harness](./coordinator_harness_design.md)

---

## 1. Goal & Positioning

Corroborate that a crew member's device was on site when they **start the day or switch jobs**—using **one optional tap**, zero native app install, zero extra WhatsApp messages, and **zero all-day tracking**.

- **Worker-first framing:** Position site check as *protecting the worker's hours* and backing up Change Order / GC disputes—never as surveillance.
- **Non-blocking by design:**
  - When the project is already known (named in text or single-project), hours commit immediately; skipping GPS leaves the ticket valid with `location_status = 'not_confirmed'`.
  - When the project picker is shown (`PENDING_PROJECT`), the **draft and stated hours are saved immediately**, and hours commit to the timesheet as soon as the project is chosen via WhatsApp (`"1"`) **or** via the 📍 tap.
- **Zero extra Twilio spend:** The 📍 link rides inside the existing project picker or ticket confirmation message.

---

## 2. Pros, Cons & Mitigations

### Pros

| Benefit | Why It Matters for Jentyx |
| :--- | :--- |
| **Zero-app, zero-surveillance trust** | Preserves Jentyx's core advantage (WhatsApp-only crew UX, no app install, no battery drain, no background tracking). |
| **\$0 extra messaging cost** | Link is embedded in messages already being sent (project picker or ticket receipt); no separate WhatsApp pings. |
| **Dual utility in the project picker** | Tapping 📍 in the picker saves the worker from typing/choosing a project when one site clearly matches. |
| **Stronger billing & CO defensibility** | Printing honest site-check status + server receipt timestamps on CO Packets and Daily Reports strengthens billing proof. |
| **Non-punitive & resilient** | Skipping never blocks payroll (`not_confirmed`); logging from the truck or supply house is neutrally labeled `off_site`, never "fraud." |
| **Minimal schema lift** | `buckets.latitude`, `buckets.longitude`, `buckets.wa_sent_timestamp`, `buckets.wa_received_timestamp`, and `projects.radius` already exist in `0001_domain.sql`. |

### Cons, Risks & Mitigations

| Risk / Con | Concrete Failure Mode | Mitigation Built Into This Design |
| :--- | :--- | :--- |
| **1. WhatsApp in-app browser GPS prompts** | On iOS, WhatsApp's in-app browser (`SFSafariViewController`) may re-prompt on each tap or fail if Safari Websites location is disabled. | Require an explicit button tap gesture on `/loc/:token`, show clear non-blocking fallback copy on denial/timeout, and validate on physical iOS + Android before rollout. |
| **2. Weak GPS fixes & overlapping sites** | A 400m cell-tower fix 390m away could falsely pass a 250m + 150m buffer; auto-picking the nearest overlapping site could bill the wrong project. | Reject fixes with `accuracy_m > 150` as inconclusive (`not_confirmed`, reason `low_gps_accuracy`). Cap buffer at `min(accuracy_m, 50m)`. Auto-pick in picker mode **only** when exactly **1** eligible site matches cleanly; otherwise show matching sites as tap buttons. |
| **3. Reporting label overstatement** | Calling a late tap or a carried-forward morning check `"location at time of log"` misrepresents what happened during a GC audit. | Label and count **Direct** (`Device location checked at 7:02 AM`) and **Carried-forward** (`Prior job check at 7:02 AM`) separately in Work Logs, CO Packets, and Daily Reports. |
| **4. Shared-link possession & stale state** | Anyone holding an unconsumed URL can submit client coordinates; a ticket's project, revision, or worker consent might change after the link was issued. | Single-use 15-min token, **never mutated on `GET`** (preview-bot safe). `POST /api/loc/:token` runs under `pg_advisory_xact_lock(nodeId, memberId)` and revalidates active membership, current consent, company toggle, ticket revision/state, and project eligibility. Reports clearly state *"Device-reported location check"*. |
| **5. Skip/deny nag loop & duplicate raw coords** | Checking only `last_site_check_at` would re-prompt on every log after a skip; copying raw lat/lng to inherited rows complicates retention purges. | Track **prompt offered** (`last_site_check_prompted_project_id`, `last_site_check_prompted_date`) separately from outcome. Store raw `lat`/`lng` **only** on the originating check ticket; inherited tickets link via `location_inherited_from_bucket_id`. |

---

## 3. Exact Trigger Rules (When It Asks vs. Never Asks)

Let `gpsEligible` be true when:
- `nodes.gps_site_check_enabled = true`, AND
- `member.location_consent_at IS NOT NULL`, AND
- The relevant project(s) have `latitude` and `longitude` configured.

We track **prompt state** (`last_site_check_prompted_project_id`, `last_site_check_prompted_date`) independently from **check outcome** (`last_site_check_project_id`, `last_site_check_bucket_id`, `last_site_check_at`, `last_site_check_date`).

### Offer the 📍 link ONLY in these 3 cases

1. **First log of the local work day** (`nodes.timezone`): `member.last_site_check_prompted_date !== localDate`.
2. **Project picker shown (`PENDING_PROJECT`)**: 3-hour MRU cache expired/unset and the worker has 2+ eligible projects (at least 1 geocoded).
3. **Project switch**: Worker names/selects a different geocoded project than `member.last_site_check_prompted_project_id` (or `last_site_check_project_id`).

### NEVER Offer the 📍 Link When

- A prompt was **already offered** for `(projectId, localDate)` — **even if the worker skipped or denied it** (prevents nagging on every subsequent log for the same job!).
- Subsequent logs on the same project during the same day.
- Explicit ticket edits (`#12 change to 5h`, adding details/photos to `#12`).
- `UNDO` commands or follow-up photos in a multi-photo burst (`BURST_WINDOW_MS`).
- Non-work replies, foreman relays, `TOTAL`, `busy`, or filler.

---

## 4. User Experience & Bilingual Copy

### 4.1 Project Picker (`mode = 'picker'`)

- **EN:**
  ```text
  Select the project for "Electrical work":
  1. Westside Mall Expansion
  2. Residential Complex Phase 2
  Reply 1 or 2, or 📍 tap here to pick by location:
  https://app.jentyx.com/loc/a8k2m9x4
  ```
- **ES:**
  ```text
  Selecciona el proyecto para "Trabajo eléctrico":
  1. Westside Mall Expansion
  2. Residential Complex Phase 2
  Responde 1 o 2, o 📍 toca aquí para elegir por ubicación:
  https://app.jentyx.com/loc/a8k2m9x4
  ```

### 4.2 Ticket Receipt (`mode = 'confirm'`)

- **EN:**
  ```text
  Got it. 4h on ticket #12 · Residential Complex. Reply UNDO to revert.
  📍 Optional — tap to confirm you're on site: https://app.jentyx.com/loc/p3n7v2q1
  ```
- **ES:**
  ```text
  Listo. 4h en el ticket #12 · Residential Complex. Responde UNDO para revertir.
  📍 Opcional — toca para confirmar que estás en obra: https://app.jentyx.com/loc/p3n7v2q1
  ```

### 4.3 Mini Web Page (`/loc/:token`)

Lightweight mobile page (no login required, rendered in worker's `language_preference`):

1. **Header:** Jentyx logo + *"Site Check — Ticket #12"* (or *"Pick Job Site — Ticket #12"*).
2. **Trust line:** *"One-time device location check to protect your logged hours. Jentyx never tracks you in the background."*
3. **Explicit user gesture:** Single primary button **"Share my current location"** triggers `navigator.geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 })`.
4. **Result states:**
   - **Matched (confirm mode):** ✅ *"Device location checked — within Westside Mall Expansion (42m). You can close this tab."*
   - **Single unambiguous match (picker mode):** ✅ *"Selected Westside Mall Expansion (65m) and recorded ticket #12 via the standard workflow. You can return to WhatsApp."*
   - **Multiple plausible matches (picker mode):** *"You're near more than one active site. Tap the job you're working on:"* → shows only the matching sites as big tap buttons.
   - **Low GPS accuracy (`> 150m`):** *"GPS signal is too weak right now (±240m). Your hours are still saved as Location not confirmed."* (In picker mode, shows project tap buttons so the worker can finish picking in 1 tap.)
   - **Off-site (confirm mode):** 📍 *"Recorded — marked off-site (1.8 km from Westside). Your hours are still saved."*
   - **No geofence match (picker mode):** *"You don't appear to be at an active job site right now. Tap a job below to assign ticket #12:"* → tap buttons commit the ticket via the shared `CrewCoordinator` transition with `location_status = 'off_site'`.
   - **Already resolved / expired / denied:** Clear non-blocking message confirming no changes were lost.

---

## 5. Shared Transition, Geofence Rules & Carry-Forward

### 5.1 Shared Project-Selection Transition (Zero Bypass, Race-Safe)

- `POST /api/loc/:token` acquires `pg_advisory_xact_lock(nodeId, memberId)` inside a Postgres transaction — the exact same lock used by `handleCrewWebhookTurn`.
- In **picker mode**, it does **not** directly `UPDATE buckets` + `INSERT txns`. Instead, it delegates to `CrewCoordinator.resolvePendingProjectSelection()` so `missingPhoto`, missing `hours`, `revision`, `txns` sync, `EvidenceEvent`, `UNDO` receipt, `session.pendingTurn`, and 3-hour MRU cache behave **identically** to a WhatsApp `"1"` reply.
- If the ticket is no longer `PENDING_PROJECT` (e.g., worker already replied `"1"` in WhatsApp or ran `UNDO`), the endpoint treats the stale picker link as already resolved and refuses to mutate the ticket.
- In **confirm mode**, if the ticket's `project_id` changed since the link was minted (e.g., worker moved `#12` to another project), the server re-evaluates against the ticket's **current** project (or returns `stale_project` if the new project has no coordinates).

### 5.2 Geofence Matching Thresholds

Compute Haversine distance $d$ (meters) from `(lat, lng)` to each geocoded project `(projLat, projLng)` with `radius_m = COALESCE(project.radius, node.default_geofence_radius_m, 250)`:

1. **Inconclusive accuracy gate:** If `accuracy_m !== null && accuracy_m > 150`, classify as **inconclusive** (`location_status = 'not_confirmed'`, `location_accuracy_m = accuracy_m`). Never inflate a 250m geofence into a 400m pass on a sloppy fix.
2. **Bounded cushion:** For accurate fixes (`accuracy_m <= 150`), `effectiveRadius = radius_m + Math.min(accuracy_m ?? 0, 50)`.
3. **Single-project confirm mode:**
   - `d <= effectiveRadius` → `location_status = 'confirmed'`, `location_source = 'direct'`. Renews 3-hour MRU cache & saves active site-check pointer on `members`.
   - `d > effectiveRadius` → `location_status = 'off_site'`, `location_source = 'direct'`. Does not alter hours or project.
4. **Multi-project picker mode:**
   - Compute `matches = eligibleGeocodedProjects.filter(p => d(p) <= effectiveRadius(p))`.
   - **`matches.length === 1`:** Auto-select that single unambiguous site and commit via `CrewCoordinator.resolvePendingProjectSelection()` with `location_status = 'confirmed'`, `location_source = 'direct'`.
   - **`matches.length >= 2`:** Return `{ status: 'ambiguous', matchingProjects }` so the mini web page lets the worker tap the right site (never silently guess between overlapping sites!).
   - **`matches.length === 0`:** Return `{ status: 'off_site_pick', projects }` so the worker can tap a site manually (recorded as `location_status = 'off_site'`, `location_source = 'direct'`).

### 5.3 Carry-Forward Linking (No Raw Coordinate Duplication)

- When a worker completes a `direct` `confirmed` check on `(projectId, localDate)`, store only the pointer on `members`:
  `last_site_check_project_id`, `last_site_check_bucket_id`, `last_site_check_at`, `last_site_check_date`.
- Every subsequent ticket created for the **same `(projectId, localDate)`** inherits:
  - `location_status = 'confirmed'`
  - `location_source = 'inherited'`
  - `location_inherited_from_bucket_id = member.last_site_check_bucket_id`
  - `location_captured_at = member.last_site_check_at`
  - `latitude = NULL`, `longitude = NULL` *(raw coordinates live **only** on the originating check bucket!)*.
- Switching to a different project or starting a new local work day clears carry-forward for the new ticket and triggers a fresh optional 📍 prompt.

---

## 6. Time Proof & Timestamp Migration

- WhatsApp strips photo EXIF metadata, so photo EXIF is never used.
- Keep `wa_sent_timestamp` and `wa_received_timestamp` **strictly distinct**:
  - `wa_sent_timestamp`: populated **only** when the messaging provider explicitly sends a message timestamp; otherwise `NULL` (never fabricated from webhook receipt time).
  - `wa_received_timestamp`: authoritative UTC server timestamp when `/twhook` received Twilio's webhook.
  - `location_captured_at`: authoritative UTC server timestamp when `POST /api/loc/:token` recorded the device fix.
- Migration `0010_gps_site_check.sql` upgrades both `buckets.wa_sent_timestamp` and `buckets.wa_received_timestamp` from `timestamp without time zone` to `TIMESTAMPTZ` (interpreting existing values as UTC via `AT TIME ZONE 'UTC'`).

---

## 7. Data Model (`db/migrations/0010_gps_site_check.sql`)

- **`nodes`:** `gps_site_check_enabled boolean NOT NULL DEFAULT false`, `default_geofence_radius_m integer NOT NULL DEFAULT 250`, `location_retention_days integer NOT NULL DEFAULT 90`.
- **`projects`:** `latitude numeric(10, 7)`, `longitude numeric(10, 7)`, `address text` (alongside existing `radius integer`).
- **`members`:**
  - Consent: `location_consent_at timestamptz`, `location_consent_version varchar(16)`.
  - Prompt tracking (anti-nag): `last_site_check_prompted_project_id integer`, `last_site_check_prompted_date varchar(10)`.
  - Active same-day confirmed check pointer: `last_site_check_project_id integer`, `last_site_check_bucket_id integer`, `last_site_check_at timestamptz`, `last_site_check_date varchar(10)`.
- **`buckets`:**
  - `location_status varchar(24) NOT NULL DEFAULT 'not_confirmed'` (`'confirmed' | 'not_confirmed' | 'off_site'`)
  - `location_source varchar(16)` (`'direct' | 'inherited' | null`)
  - `location_accuracy_m integer`, `location_distance_m integer`, `location_captured_at timestamptz`, `location_inherited_from_bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL`
  - Upgrade `wa_sent_timestamp`, `wa_received_timestamp` → `TIMESTAMPTZ`.
- **`location_check_tokens`:** `token varchar(32) PK`, `node_id`, `member_id`, `bucket_id`, `mode ('picker' | 'confirm')`, `expected_project_id`, `expected_ticket_revision`, `expires_at timestamptz`, `consumed_at timestamptz`, `created_at timestamptz`.

---

## 8. API & Security Contract

| Endpoint | Auth | Behavior |
| :--- | :--- | :--- |
| `GET /loc/:token` | Public SPA route | Renders mobile mini page. Read-only (preview-bot safe). |
| `GET /api/loc/:token` | Opaque 128-bit token | Returns `{ valid, expired, consumed, resolved, mode, language, ticketId, projectName, projects }`. Never exposes phone numbers, raw site coordinates, or other workers. |
| `POST /api/loc/:token` | Opaque 128-bit token | Acquires `pg_advisory_xact_lock(nodeId, memberId)`. Revalidates active member, current `location_consent_at`, `node.gps_site_check_enabled`, token expiry/single-use, and ticket state. Evaluates geofence (or applies tapped `selectedProjectId`), delegates picker resolution to `CrewCoordinator`, consumes token, returns localized outcome. |
| `POST /api/projects` & `PUT /api/projects/:id` | `OM` / `SU` | Accepts `latitude`, `longitude`, `address`, `radius`. |
| `PUT /api/nodes/:id` | `SU` | Accepts `gpsSiteCheckEnabled`, `defaultGeofenceRadiusM`, `locationRetentionDays`. |
| `PUT /api/members/:id` | `OM` / `SU` | Allows viewing/clearing `locationConsent` if requested by worker. |

---

## 9. Owner View, CO Packets & Daily Reports (Honest Labels)

- **Direct check:** `Device location checked · 7:02 AM (42m)` — green badge `Site confirmed`.
- **Carried-forward check:** `Prior job check · 7:02 AM (Ticket #10)` — teal/slate badge `Prior check (same job)`.
- **Off-site:** `Device reported off-site · 7:05 AM (1.8 km)` — neutral amber badge `Off-site`.
- **Not confirmed:** `Location not confirmed` — neutral gray badge.
- **Counts in summaries / reports:** Report `Direct site checks`, `Carried forward`, `Off-site`, and `Not confirmed` separately so direct checks are never inflated.
- **CO Packet PDF:** Prints `Site Check: Device location checked at 7:02 AM (42m)` / `Prior job check at 7:02 AM` / `Off-site` / `Location not confirmed` + `Webhook Received` timestamp (and `Provider Sent` timestamp only when present). Never prints raw street lat/lng on customer-facing PDFs.

---

## 10. Consent, Revocation, Access & Retention

- **Opt-in (EN/ES):** At onboarding or via WhatsApp `LOCATION ON` / `UBICACION ON`: *"Jentyx records your device location only when you start the day or switch jobs—never in the background."*
- **Revocation anytime:** Worker texts `LOCATION OFF` / `UBICACION OFF` on WhatsApp (immediately clears `location_consent_at = NULL` and active check pointers, replies confirming opt-out) or Office Manager toggles off in Crew Directory.
- **Access control:** Raw coordinates (`buckets.latitude`, `buckets.longitude`) are visible only to authenticated `OM`/`SU` users of that tenant inside Work Logs—never exposed on public links or customer CO PDFs.
- **Retention:** Configurable per node (`location_retention_days`, default `90`). Because raw coordinates are stored only on originating check rows (not copied onto inherited tickets), a retention sweep nulls `latitude`/`longitude` older than N days while preserving `location_status`, `location_source`, `location_distance_m`, and `location_captured_at` for payroll/CO audit history.

---

## 11. Pre-Launch Device Test Matrix

Run on real physical **iPhone (iOS WhatsApp in-app browser)** and **Android (WhatsApp Chrome Custom Tabs)** over HTTPS:
1. Two taps in one day (different tokens) — verify OS permission prompt behavior.
2. Denied OS location permission — verify non-blocking fallback.
3. WhatsApp link-preview bot `GET` — verify token stays unconsumed until `POST`.
4. Weak indoor signal (`accuracy > 150m`) — verify degrades to `not_confirmed`, not false `confirmed`/`off_site`.
5. Overlapping sites in picker mode — verify mini page prompts user to pick instead of guessing.
6. Race condition: tap 📍 right after replying `"1"` in WhatsApp — verify stale link does not alter resolved ticket.
