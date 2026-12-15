# Jentyx Field — GA Readiness Design: Legal/Compliance & Full-App UI/API Polish

> **Status:** Implemented & Verified (All WP-1..WP-5 Items Done)
> **Companion Tracker:** [`docs/ga_readiness_tracker.md`](./ga_readiness_tracker.md)
> **Scope:** Three GA release workstreams:
> 0. **Workstream 0 — Flat SMB Role Model (`Office` / `Field Lead` / `Crew`) — Implemented**
> 1. **Workstream A — License, Terms of Service & Privacy Policy (Web App + WhatsApp/SMS)**
> 2. **Workstream B — Design System Normalization, Screen-by-Screen UI Polish & Full Button/API Verification**

---

## 0. Flat SMB Role Model (Zero Hierarchy)

To stay lightweight for 5–40 person trade contractors and elastic labor pools, Jentyx Field uses **two orthogonal surfaces** rather than a deep org chart:

| Hat | Who wears it in an SMB | Surface | Capabilities & Boundaries |
| :--- | :--- | :--- | :--- |
| **Office** (`users.role = 'OM'`) | **Boss / Owner** and delegated **Office Manager(s)** | **Web App** (login) | Full dashboard access: approve/edit tickets, timesheets & payroll CSV, Change Order PDFs, rate cards, company settings, and Web Chat Bar (works immediately on Day 1 even before any Field Lead is promoted). |
| **Field Lead** (`members.member_kind = 'foreman'`) | Senior field lead / Foreman (and optionally the Boss's phone) | **WhatsApp** (no login) | Logs own work + sees & coordinates **all active company sites and crew** (status, goals, relays, adding/moving/removing crew, creating/updating sites) — **never sees billing rates or payroll margins**. |
| **Crew** (`members.member_kind = 'worker'`, default) | Workers, helpers, subcontractors | **WhatsApp** (no login) | Flat company pool (never permanently assigned under a foreman). Logs work/photos/voice on any active site; "On site today" derives automatically from `worker_site_activity`. |

- `projects.foreman_id` is strictly an **optional Site Digest Lead** (for routing site-specific digests/escalations), never a hard visibility or permission wall.
- `SU` remains internal-only for platform administration.

---

## 1. Release Goals & Non-Negotiables

Before opening Jentyx Field to paying construction & trade contractors (General Availability), two release gates must be closed:

1. **Legal & Compliance Readiness (Web + WhatsApp/SMS):**
   - Clear software license & third-party notices in the repo and web app.
   - Versioned **Terms of Service** and **Privacy Policy** publicly viewable at stable URLs (`/legal/terms`, `/legal/privacy`, `/legal/license`) without requiring login.
   - Verifiable, auditable user acceptance on **both** surfaces:
     - **Web App (OM / SU):** Blocking acceptance modal on first login (and upon Terms version bump) + persistent legal links on Login and app footer.
     - **WhatsApp / SMS (Foremen & Crew):** Bilingual (EN/ES) acceptance integrated cleanly into all onboarding entry points (admin invite, `JOIN JTX`, foreman vCard/`Add`, and first-message gate for legacy unaccepted active members) + on-demand `TERMS` / `PRIVACY` / `LICENSE` chat tool.
   - *Note:* All drafted legal copy will include a visible `[Attorney Review Recommended Before Public GA]` header comment in source so legal counsel can swap final prose without touching engineering logic.

2. **Consistent Visual Polish & Working End-to-End Controls (All 17 Screens + Shared Chrome):**
   - Single cohesive visual system (typography, color tokens, button hierarchy, badges, tables, cards, modals, empty/loading/error states) across every page.
   - Every visible button, tab, filter, search box, modal, drawer, export, and form verified against live backend APIs — zero dead buttons, zero console errors, zero 500s, zero cross-tenant leaks.

---

## 2. Workstream A — License, Terms & Conditions (Web App + WhatsApp/SMS)

### 2.1 Legal Documents & Public Routes

Create a single canonical legal content module so Web App, WhatsApp links, and version numbers stay in lockstep:

- **Repository files:**
  - `LICENSE` — Commercial proprietary software license notice for Jentyx Field (all rights reserved; authorized subscriber use only).
  - `THIRD_PARTY_NOTICES.md` — Attribution summary for major OSS dependencies (React, Hono, Vite, Tailwind, postgres.js, Vitest, Lucide, PDFKit).
- **Version Constants (`src/services/legal.ts` & mirrored metadata API `GET /api/legal/current`):**
  - `CURRENT_TERMS_VERSION = '2026-12-v1'`
  - `CURRENT_PRIVACY_VERSION = '2026-12-v1'`
  - `CURRENT_LICENSE_VERSION = '2026-12-v1'`
- **Public Unauthenticated Routes (Web + Local Single-Tunnel SPA Serving):**
  - `/legal/terms` — Terms of Service (EN + ES toggle)
  - `/legal/privacy` — Privacy Policy (EN + ES toggle)
  - `/legal/license` — End-User License Agreement (EULA) & Open-Source Notices
  - Serve `/legal/*` in `src/app.ts` alongside `/loc/:token` when `VERCEL !== '1'` so WhatsApp links work locally over ngrok as well as on Vercel production.

#### Required Jentyx-Specific Clauses in Terms & Privacy Drafts
1. **AI Assistance & Payroll Responsibility:** AI transcription (Whisper), photo validation (Vision), translation, and chat routing are productivity aids; the subscribing contractor and Office Manager remain solely responsible for reviewing and approving timesheets, payroll exports, and Change Orders.
2. **Optional Point-in-Time GPS Site Check:** Device location is requested **only** when a worker explicitly taps a confirmation link at shift start or job switch (never continuous background tracking), is revocable anytime via `LOCATION OFF` / `UBICACION OFF`, and raw coordinates purge automatically per the company's retention setting (`nodes.location_retention_days`).
3. **WhatsApp / SMS Messaging & Opt-Out:** Standard carrier/WhatsApp data rates may apply; users can reply `STOP` / `HELP` per Twilio A2P 10DLC & Meta WhatsApp Business Policy.
4. **Customer Data Ownership & Retention:** Contractors retain ownership of their tickets, photos, audio notes, timesheets, and Change Order PDFs.

---

### 2.2 Database Schema & Audit Trail (`db/migrations/0015_legal_terms_acceptance.sql`)

```sql
-- Web users (OM / SU) latest accepted terms
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz,
    ADD COLUMN IF NOT EXISTS terms_version varchar(32),
    ADD COLUMN IF NOT EXISTS terms_accepted_ip varchar(64);

-- Field crew & foremen (WhatsApp / SMS) latest accepted terms
ALTER TABLE members
    ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz,
    ADD COLUMN IF NOT EXISTS terms_version varchar(32),
    ADD COLUMN IF NOT EXISTS terms_accepted_channel varchar(24);

-- Append-only compliance audit ledger (immutable proof of acceptance)
CREATE TABLE IF NOT EXISTS legal_acceptances (
    id bigserial PRIMARY KEY,
    actor_type varchar(16) NOT NULL CHECK (actor_type IN ('user', 'member')),
    actor_id integer NOT NULL,
    node_id integer REFERENCES nodes(id) ON DELETE SET NULL,
    terms_version varchar(32) NOT NULL,
    privacy_version varchar(32) NOT NULL,
    channel varchar(24) NOT NULL, -- 'web_login' | 'web_gate' | 'whatsapp' | 'sms'
    ip_address varchar(64),
    user_agent text,
    provider_message_id varchar(128),
    accepted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS legal_acceptances_actor_idx
    ON legal_acceptances (actor_type, actor_id, accepted_at DESC);

ALTER TABLE legal_acceptances ENABLE ROW LEVEL SECURITY;
```

---

### 2.3 Web App Legal Flow

1. **API Endpoints (`src/controllers/legal.ts` + `src/controllers/auth.ts`):**
   - `GET /api/legal/current` (public) — returns `{ termsVersion, privacyVersion, licenseVersion, effectiveDate }`.
   - `GET /api/auth/session` — extends `user` payload with `termsAcceptedAt`, `termsVersion`, and `requiresTermsAcceptance: user.terms_version !== CURRENT_TERMS_VERSION`.
   - `POST /api/auth/accept-terms` (authenticated `requireAuth`) — validates `{ termsVersion, privacyVersion }`, updates `users.terms_accepted_at/terms_version/terms_accepted_ip`, appends row to `legal_acceptances`, and returns updated session state.
2. **UI Touchpoints:**
   - **Login page (`frontend/src/pages/Login.tsx`):** Clean footer below Sign In button: *"By signing in, you agree to the Terms of Service, Privacy Policy, and Software License."* with clickable links opening `/legal/terms`, `/legal/privacy`, `/legal/license`.
   - **Blocking Acceptance Gate (`frontend/src/components/TermsAcceptanceModal.tsx` inside `ProtectedRoute`):**
     - Triggered whenever `user.requiresTermsAcceptance === true` (first login or after a Terms version bump).
     - Shows concise summary of key points + clickable links to full Terms, Privacy, and License + required checkbox *"I have read and agree to the Terms of Service, Privacy Policy, and EULA"* + **Accept & Continue** and **Sign Out** buttons.
   - **Persistent Legal Footer:** Subtle link bar (`Terms · Privacy · License`) in `Sidebar.tsx` footer and at the bottom of public `LocationCheck.tsx` (`/loc/:token`).
   - **Compliance Visibility:** Small `Terms ✓` / `Pending Terms` status badge in `Members.tsx` and `Users.tsx`.

---

### 2.4 WhatsApp / SMS Legal Flow (Bilingual EN/ES)

All 4 field entry paths must converge on the same `recordMemberTermsAcceptance(sql, ...)` helper:

| Entry Path | File | Behavior |
| :--- | :--- | :--- |
| **1. Admin Invite Confirm** | `src/controllers/members.ts`, `src/controllers/webhook.ts` | Invite text includes `${baseUrl}/legal/terms` & `${baseUrl}/legal/privacy`: *"Reply YES to join & accept Terms."* When member replies `YES`/`SI`/`ACCEPT`, `confirmMemberByPhone` atomically records `terms_accepted_at` + `legal_acceptances` row. |
| **2. Self-Join (`JOIN JTX`)** | `src/controllers/joinHandler.ts` | Welcome message includes Terms & Privacy URLs and notes *"Reply ACCEPT to confirm our Terms & Privacy Policy."* |
| **3. Foreman Onboarding (`Add ...` / vCard)** | `src/services/foremanAgent/crewOnboarding.ts` | Newly added worker starts with `terms_accepted_at = NULL`; their first WhatsApp message hits the 1-step Terms gate below. |
| **4. First-Message Terms Gate (Active unaccepted members)** | `src/controllers/webhook.ts` | After member authentication (and after `LOCATION OFF` / `TERMS` / `PRIVACY` / `HELP` read-only commands), if `member.terms_version !== CURRENT_TERMS_VERSION`: <br>• If message is `ACCEPT` / `ACEPTAR` / `YES` / `SI` / `I AGREE` → record acceptance + reply *"✅ Thanks! Terms accepted. You're all set — send photos, voice notes, or text to log work."* <br>• Otherwise → reply with concise bilingual prompt + clickable `/legal/terms` & `/legal/privacy` URLs asking to reply **ACCEPT** (EN) or **ACEPTAR** (ES) before logging work. *(Guard: `LEGAL_TERMS_GATE_ENABLED` defaults to `true`, skipped in legacy unit tests only when `legal_acceptances` table is absent from lightweight mocks.)* |
| **5. On-Demand Legal Info Chat Tool** | `src/services/chatTools/tools/legal.ts` | Registered at priority `16` in `DEFAULT_CHAT_TOOLS` (`chat.legal_info`, `read`, `['worker', 'foreman']`). Matches `terms`, `privacy`, `license`, `términos`, `privacidad`, `licencia` on both WhatsApp and Web Chat Bar; replies with links + user's accepted version & date. |

---

## 3. Workstream B — Design System Normalization & Full-App Screen/API Audit

### 3.1 Root Styling Inconsistencies Identified in Current Codebase

Before touching individual pages, normalize the shared design system in `frontend/src/index.css` and `frontend/tailwind.config.js`:

1. **Font Mismatch (`frontend/src/index.css:2,17`):** Line 2 imports `Public Sans` from Google Fonts, but line 17 declares `font-family: 'Roboto', system-ui, sans-serif` (which isn't loaded). **Fix:** Use `'Public Sans', system-ui, -apple-system, sans-serif` consistently across `html` and headings.
2. **Invalid Tailwind v4 Utility Classes in Tailwind v3:** `shadow-2xs` (`Reports.tsx:172`), `shadow-xs` (`RateCard.tsx:291`), `py-0.2` (`Tickets.tsx:664`) are silently ignored in Tailwind v3. **Fix:** Replace with valid Tailwind v3 classes (`shadow-sm`, `py-0.5`).
3. **Mixed Neutral & Brand Palettes:** Pages mix `gray-*` (`Members.tsx`, `Users.tsx`, `COPackets.tsx`, `TicketDetail.tsx`, `Nodes.tsx`) with `slate-*` (`Layout.tsx`, `Tickets.tsx`, `Projects.tsx`, `Costs.tsx`), and mix `blue-*`/`indigo-*`/`sky-*` with semantic `primary-*`/`accent-*`. **Fix:** Standardize on `slate-*` for all neutrals, `primary-*` for brand actions/links, `accent-*` for high-emphasis CTAs, and semantic status colors (`emerald` approved/verified, `amber` pending/warning, `rose` error/rejected/destructive).
4. **Inconsistent Page Shells & Controls:**
   - Standardize page header (`h1` title + 1-line subtitle + right-aligned action buttons using `.btn-primary .btn-sm` / `.btn-secondary .btn-sm`).
   - Replace raw inline Tailwind pagination/action buttons (`Projects.tsx:725,735`, `TicketDetail.tsx`) with `.btn-secondary .btn-sm` / `.btn-ghost .btn-sm`.
   - Standardize table header (`bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-500`), row hover (`hover:bg-slate-50/80`), empty states, and loading skeletons/spinners.
   - Ensure mobile responsiveness (`< 768px`) has zero horizontal overflow and unobstructed headers on every page.

---

### 3.2 Complete Screen & API Verification Matrix (All 17 Pages + Shared Chrome)

Every screen below must be audited for (a) visual consistency, (b) every button/modal/filter/form action, (c) live API status codes & error handling, and (d) role guards (`Public` vs `OM/SU` vs `SU-only`).

| # | Route | Page / Component | Role | Backing APIs | Key Controls & Edge Cases to Verify |
| :-- | :--- | :--- | :--- | :--- | :--- |
| 1 | `/login` | `Login.tsx` | Public | `POST /api/auth/login` | Valid login, invalid password error banner, loading state, legal footer links |
| 2 | `/loc/:token` | `LocationCheck.tsx` | Public | `GET/POST /api/loc/:token` | Valid token, picker mode vs receipt mode, expired/used token states, denied geolocation fallback, legal footer |
| 3 | `/legal/*` | `LegalPage.tsx` *(new)* | Public | `GET /api/legal/current` | `/legal/terms`, `/legal/privacy`, `/legal/license`, EN/ES toggle, Back/Login link, mobile readability |
| 4 | Chrome | `Layout.tsx`, `Header.tsx`, `Sidebar.tsx`, `FieldNav.tsx`, `DispatcherChatBar.tsx` | OM/SU | `GET /api/reports/header-stats`, `GET/POST /api/dispatcher/*`, `POST /api/auth/logout` | Persistent chat drawer across route changes, mobile drawer toggle, SU-only nav hiding for OM, Needs Attention badges, logout, legal links |
| 5 | `/crew` | `CrewDesk.tsx` | OM/SU | `GET /api/crew/overview` | Refresh, worker/site cards, navigation links to `/tickets` & `/projects`, empty state |
| 6 | `/tickets` | `Tickets.tsx`, `TicketDrawer.tsx`, `EditModal.tsx`, `ImageLightbox.tsx`, `AudioPlayerChip.tsx` | OM/SU | `GET/PUT /api/worklog/*`, `POST .../approve`, `reject`, `location-override`, `request-location-check` | URL-synced filters (`status`, `project`, `change`, `locationStatus`, `search`, `sort`, `page`), row drawer open/close, photo lightbox, audio playback, approve/reject/edit, photo mismatch resolve, manual GPS override + Request GPS Check button, pagination |
| 7 | `/tickets/:id` | `TicketDetail.tsx` | OM/SU | `GET/PUT /api/worklog/:id`, `POST .../approve`, `reject` | Direct route load, back navigation preserving `/tickets` params, media rendering, edit/approve/reject, 404 invalid ID handling |
| 8 | `/projects` | `Projects.tsx`, `SiteCrew.tsx` | OM/SU | `GET/POST/PUT/DELETE /api/projects*`, `PUT /api/projects/:id/foreman`, `GET/PUT /api/settings/gps` | Create/Edit/Delete site, address Nominatim lookup, lat/lng & radius save, GPS Site Check OM toggle banner, foreman assignment dropdown + optimistic conflict (409) toast, `SiteCrew` today's crew chips, Coordination & Timeline nav links, pagination |
| 9 | `/projects/:id/coordination` | `ProjectCoordination.tsx`, `ProjectViewTabs.tsx` | OM/SU | `GET /api/projects/:id/coordination` | Tab switching (`Coordination` ↔ `Timeline`), goal status pills, blockers, refresh, empty state |
| 10 | `/projects/:id/timeline` | `ProjectTimeline.tsx`, `ProjectProgressReportView.tsx` | OM/SU | `GET /api/projects/:id/timeline`, `POST /api/projects/:id/daily-summary` | Daily rollup generation button, timeline entries, photos, print/export view |
| 11 | `/members` | `Members.tsx` | OM/SU | `GET/POST/PUT/DELETE /api/members*`, `POST .../approve`, `resend-confirmation` | Invite worker modal, approve pending member, resend confirmation, promote/demote foreman, GPS consent toggle, Terms accepted badge, edit/delete active & pending member |
| 12 | `/timesheets` | `Timesheets.tsx` | OM/SU | `GET /api/timesheets*`, `POST /api/timesheets/approve`, `GET /api/timesheets/export/csv` | Week picker, worker detail drilldown, single & bulk approve, CSV download (non-empty valid CSV) |
| 13 | `/copackets` | `COPackets.tsx` | OM/SU | `GET/POST /api/copackets*`, `POST /api/copackets/:id/generate` | Create CO Packet, select tickets, generate PDF, open/download PDF link, status badges |
| 14 | `/rate-card` | `RateCard.tsx` | OM/SU | `GET/POST/DELETE /api/rate-cards*`, `PUT /api/rate-cards/base-rate` | Update default base hourly rate, add/upsert role rate (case-insensitive), delete role rate, toast feedback |
| 15 | `/reports` | `Reports.tsx` | OM/SU | `GET /api/reports/summary` | Date range selector, project/member breakdown tables, honest GPS site-check breakdown cards (`Direct`, `Carried Forward`, `Manual Verified`, `Off-site`, `Not Confirmed`), print/export |
| 16 | `/integrations` | `Integrations.tsx` | OM/SU | `POST /api/integrations/interest` | QuickBooks / Gusto / ADP cards, submit interest button + confirmation toast |
| 17 | `/nodes` | `Nodes.tsx` | SU only | `GET/POST/PUT/DELETE /api/nodes*` | Create/Edit node, GPS settings, **Chat Context Window (`0–30`) slider dial**, guarded delete (400 when non-empty) vs clean delete, OM redirect check |
| 18 | `/users` | `Users.tsx` | SU only | `GET/POST/PUT/DELETE /api/users*` | Create OM/SU user, edit + password rotation, Terms status badge, soft delete, OM redirect check |
| 19 | `/costs` | `Costs.tsx` | SU only | `GET /api/costs/*`, `PUT /api/costs/rates/:id`, `POST /api/costs/reconcile-twilio` | Date range summary KPIs, conversation drilldown drawer/table, edit provider rate card, Trigger Twilio Reconcile button, OM redirect check |

---

## 4. Agent-Ready Parallel Execution Strategy

The tracker (`docs/ga_readiness_tracker.md`) partitions work into **5 clean, low-conflict Work Packages** so multiple agents can execute in parallel with minimal file overlap:

```mermaid
flowchart LR
    WP1["WP-1: Legal Backend, Migration 0015 & WA Gate"]
    WP2["WP-2: Design System, Chrome & Legal/Admin UI"]
    WP3["WP-3: Core Field Ops UI (Crew, Tickets, Detail)"]
    WP4["WP-4: Sites, Roster, Billing & Reports UI"]
    WP5["WP-5: Automated CRUD + Live Browser E2E Sweep"]

    WP1 --> WP5
    WP2 --> WP3
    WP2 --> WP4
    WP3 --> WP5
    WP4 --> WP5
```

- **Wave 1 (Parallel):** `WP-1` (Backend legal schema + WA gate + `/legal/*` APIs) and `WP-2` (Frontend design tokens in `index.css` + `LegalPage` + `TermsAcceptanceModal` + shared chrome + Login/Nodes/Users/Costs/Integrations).
- **Wave 2 (Parallel after `index.css` tokens land):** `WP-3` (`CrewDesk`, `Tickets`, `TicketDrawer`, `EditModal`, `TicketDetail`) and `WP-4` (`Projects`, `SiteCrew`, `ProjectCoordination`, `ProjectTimeline`, `Members`, `Timesheets`, `COPackets`, `RateCard`, `Reports`, `LocationCheck`).
- **Wave 3 (Final Gate):** `WP-5` (Real PostgreSQL `npm run test:crud` additions + unit tests + live headless/Chrome browser sweep clicking every route, button, modal, and verifying zero console/network errors for both `SU` and `OM` logins).

---

## 5. GA Definition of Done

1. `LICENSE` and `THIRD_PARTY_NOTICES.md` exist at repo root; `/legal/terms`, `/legal/privacy`, and `/legal/license` render cleanly unauthenticated (EN & ES).
2. Both Web App (`OM`/`SU`) and WhatsApp/SMS (`worker`/`foreman`) record versioned Terms acceptance in Postgres (`legal_acceptances`), and `TERMS` / `PRIVACY` / `LICENSE` chat commands work on both surfaces.
3. Zero invalid Tailwind classes, zero mixed `gray-*`/`slate-*` or font mismatches across `frontend/src/`.
4. Every button, form, modal, filter, export, and navigation link on all 17+ screens verified working against live APIs with zero unhandled console errors or 500s.
5. `npm run build:api`, `npm run build --prefix frontend`, unit/harness test suite, and `npm run test:crud` all pass 100%.
