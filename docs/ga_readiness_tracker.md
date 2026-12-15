# Jentyx Field — GA Readiness Execution Tracker

Tracks all deliverables for **Workstream A (License, Terms & Privacy on Web + WhatsApp)** and **Workstream B (Design System Normalization, Screen-by-Screen UI Polish & Full API/Button Verification)** defined in [`docs/ga_readiness_design.md`](./ga_readiness_design.md).

---

## Master Summary

| ID | Work Package | Title | Priority | Status | Target Files |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GA-R01` | WP-0 | Flat SMB Role Model (`Office` / `Field Lead` / `Crew`, zero `foreman_id` visibility wall, Day-1 Web Chat Bar Office fallback) | P0 | Done | `src/services/foremanAgent/{qa,handle,goals,crewOnboarding}.ts`, `src/services/chatTools/{shared,memory}.ts`, `src/services/chatTools/tools/{siteDirectory,siteManagement,crewRoster,pendingConfirmation,crewOnboarding}.ts`, `src/controllers/{webhook,dispatcherChat}.ts`, `frontend/src/pages/{Members,SiteCrew,Users}.tsx` |
| `GA-L01` | WP-1 | Add root `LICENSE` & `THIRD_PARTY_NOTICES.md` | P0 | Done | `LICENSE`, `THIRD_PARTY_NOTICES.md` |
| `GA-L02` | WP-1 | Add DB migration `0015_legal_terms_acceptance.sql` | P0 | Done | `db/migrations/0015_legal_terms_acceptance.sql` |
| `GA-L03` | WP-1 | Build legal service, versioned constants & APIs | P0 | Done | `src/services/legal.ts`, `src/controllers/legal.ts`, `src/controllers/auth.ts`, `src/app.ts` |
| `GA-L04` | WP-1 | Wire WhatsApp/SMS bilingual Terms gate & onboarding links | P0 | Done | `src/controllers/webhook.ts`, `src/controllers/members.ts`, `src/controllers/joinHandler.ts` |
| `GA-L05` | WP-1 | Add `chat.legal_info` tool (`TERMS`/`PRIVACY`/`LICENSE`) | P0 | Done | `src/services/chatTools/tools/legal.ts`, `src/services/chatTools/registry.ts` |
| `GA-L06` | WP-2 | Build public `/legal/terms`, `/legal/privacy`, `/legal/license` pages | P0 | Done | `frontend/src/pages/LegalPage.tsx`, `frontend/src/App.tsx`, `src/app.ts` |
| `GA-L07` | WP-2 | Build Web blocking Terms acceptance modal & Login/Footer links | P0 | Done | `frontend/src/components/TermsAcceptanceModal.tsx`, `frontend/src/App.tsx`, `frontend/src/hooks/useAuth.tsx`, `frontend/src/pages/Login.tsx`, `frontend/src/components/Sidebar.tsx`, `frontend/src/pages/LocationCheck.tsx` |
| `GA-L08` | WP-4 | Display Terms compliance badges in Members & Users tables | P1 | Done | `frontend/src/pages/Members.tsx`, `frontend/src/pages/Users.tsx`, `src/controllers/members.ts`, `src/controllers/users.ts` |
| `GA-UI01` | WP-2 | Normalize design tokens (`Public Sans`, `slate-*`, valid TW v3 classes) | P0 | Done | `frontend/src/index.css`, `frontend/tailwind.config.js` |
| `GA-UI02` | WP-2 | Audit & polish shared Chrome (`Layout`, `Header`, `Sidebar`, `FieldNav`, `DispatcherChatBar`) | P0 | Done | `frontend/src/components/Layout.tsx`, `Header.tsx`, `Sidebar.tsx`, `FieldNav.tsx`, `DispatcherChatBar.tsx` |
| `GA-UI03` | WP-2 | Audit & fix Public & SU Admin screens (`Login`, `Nodes`, `Users`, `Costs`, `Integrations`) | P1 | Done | `frontend/src/pages/Login.tsx`, `Nodes.tsx`, `Users.tsx`, `Costs.tsx`, `Integrations.tsx` |
| `GA-UI04` | WP-3 | Audit & fix `CrewDesk` screen & APIs | P1 | Done | `frontend/src/pages/CrewDesk.tsx`, `src/controllers/crewOverview.ts` |
| `GA-UI05` | WP-3 | Audit & fix `Tickets`, `TicketDrawer`, `EditModal`, `ImageLightbox`, `AudioPlayerChip` | P0 | Done | `frontend/src/pages/Tickets.tsx`, `frontend/src/components/TicketDrawer.tsx`, `EditModal.tsx`, `ImageLightbox.tsx`, `AudioPlayerChip.tsx` |
| `GA-UI06` | WP-3 | Audit & fix `TicketDetail` screen & direct-route edge cases | P1 | Done | `frontend/src/pages/TicketDetail.tsx` |
| `GA-UI07` | WP-4 | Audit & fix `Projects`, `SiteCrew`, `ProjectCoordination`, `ProjectTimeline` | P0 | Done | `frontend/src/pages/Projects.tsx`, `SiteCrew.tsx`, `ProjectCoordination.tsx`, `ProjectTimeline.tsx`, `frontend/src/components/ProjectViewTabs.tsx`, `ProjectProgressReportView.tsx` |
| `GA-UI08` | WP-4 | Audit & fix `Members` & `LocationCheck` screens | P0 | Done | `frontend/src/pages/Members.tsx`, `frontend/src/pages/LocationCheck.tsx` |
| `GA-UI09` | WP-4 | Audit & fix `Timesheets`, `COPackets`, `RateCard`, `Reports` screens | P0 | Done | `frontend/src/pages/Timesheets.tsx`, `COPackets.tsx`, `RateCard.tsx`, `Reports.tsx` |
| `GA-QA01` | WP-5 | Add unit tests for `legal` tool, WA Terms gate & version checks | P0 | Done | `tests/legal.test.ts`, `tests/chat-utilities.test.ts` |
| `GA-QA02` | WP-5 | Add real-PostgreSQL E2E tests for Web & WA Terms acceptance + audit log | P0 | Done | `tests/api-crud.test.ts` |
| `GA-QA03` | WP-5 | Live browser E2E sweep across all 17+ screens (SU + OM + public routes) | P0 | Done | Browser verification report (desktop + mobile) |
| `GA-QA04` | WP-5 | Final green builds & test suite sign-off | P0 | Done | `npm run build:api`, `npm run build --prefix frontend`, `vitest`, `npm run test:crud` |

---

## Work Package Details & Acceptance Criteria

### WP-1 — Legal Backend, Migration `0015` & WhatsApp/SMS Compliance

#### `GA-L01` — Root `LICENSE` & `THIRD_PARTY_NOTICES.md`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `LICENSE` added at repo root with commercial proprietary software notice (clearly labeled for attorney review).
  - `THIRD_PARTY_NOTICES.md` lists primary OSS frameworks/libraries and their licenses.

#### `GA-L02` — Migration `0015_legal_terms_acceptance.sql`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Adds `terms_accepted_at`, `terms_version`, `terms_accepted_ip` to `users`.
  - Adds `terms_accepted_at`, `terms_version`, `terms_accepted_channel` to `members`.
  - Creates `legal_acceptances` audit table with index and RLS enabled.
  - Runs cleanly on fresh PostgreSQL (`npm run test:crud`) and idempotently on dev DB (`npm run db:harness:migrate`).

#### `GA-L03` — Legal Service & Web Auth APIs
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `GET /api/legal/current` returns current `termsVersion`, `privacyVersion`, `licenseVersion`, `effectiveDate`.
  - `GET /api/auth/session` includes `termsAcceptedAt`, `termsVersion`, and `requiresTermsAcceptance`.
  - `POST /api/auth/accept-terms` (authenticated) records acceptance on `users` + appends row to `legal_acceptances` with IP & User-Agent.
  - `src/app.ts` serves `/legal/*` SPA fallback locally when `VERCEL !== '1'` (matching `/loc/:token`).

#### `GA-L04` — WhatsApp / SMS Bilingual Terms Gate & Onboarding Links
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Admin invite message (`members.ts`) includes clickable `/legal/terms` & `/legal/privacy` URLs; `YES`/`SI`/`ACCEPT` confirmation records `members.terms_accepted_at/version` + `legal_acceptances` row.
  - `JOIN JTX` (`joinHandler.ts`) includes Terms & Privacy URLs.
  - Active member with `terms_version !== CURRENT_TERMS_VERSION` is prompted once (EN/ES) to reply `ACCEPT` / `ACEPTAR` before logging work (without blocking `LOCATION OFF`, `HELP`, or `TERMS`/`PRIVACY`/`LICENSE`).
  - Existing unit tests (`tests/controllers/whatsapp-crew.test.ts`, `tests/harness/`) remain 100% green.

#### `GA-L05` — On-Demand `chat.legal_info` Tool
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `src/services/chatTools/tools/legal.ts` registered in `registry.ts` (priority `16`, `read`, `['worker', 'foreman']`).
  - Matches `terms`, `privacy`, `license`, `términos`, `privacidad`, `licencia` (EN/ES) on both WhatsApp/SMS and Web Chat Bar.
  - Returns clickable links + recorded acceptance status/date.

---

### WP-2 — Design System, Shared Chrome, Legal UI & Admin Screens

#### `GA-UI01` — Design System Normalization (`index.css`)
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Fix `Public Sans` vs `Roboto` mismatch in `frontend/src/index.css`.
  - Remove invalid Tailwind v4 utility classes (`shadow-2xs`, `shadow-xs`, `py-0.2`) across all pages.
  - Document and apply consistent `slate-*` neutral scale, `primary-*`/`accent-*` brand tokens, `.btn-*` hierarchy, table header styling, and card spacing.

#### `GA-L06` & `GA-L07` — Public Legal Pages & Web Acceptance Gate
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `/legal/terms`, `/legal/privacy`, `/legal/license` render cleanly without auth, with EN/ES switch and Jentyx-specific clauses (AI disclaimer, optional GPS check, WhatsApp/SMS opt-out, data ownership).
  - `Login.tsx` displays legal links below Sign In.
  - `TermsAcceptanceModal.tsx` blocks app access in `ProtectedRoute` when `user.requiresTermsAcceptance` is true until checkbox + **Accept & Continue** succeeds (with **Sign Out** escape hatch).
  - Subtle `Terms · Privacy · License` links appear in `Sidebar.tsx` footer and `LocationCheck.tsx` footer.

#### `GA-UI02` — Shared Chrome Audit
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Verify `Layout`, `Header`, `Sidebar`, `FieldNav`, and `DispatcherChatBar` on desktop (`1440px`), laptop (`1280px`), and mobile (`390px`).
  - Confirm `DispatcherChatBar` stays mounted across route changes, sends/receives cleanly, and has zero layout overlap.
  - Confirm `OM` users never see SU-only nav items (`/nodes`, `/users`, `/costs`).

#### `GA-UI03` — Public & SU Admin Screens (`Login`, `Nodes`, `Users`, `Costs`, `Integrations`)
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `Nodes.tsx`: create, edit, GPS settings, **Chat Context Window slider (`0–30`)**, guarded delete, and clean delete all work and use consistent styling.
  - `Users.tsx`: create, edit, rotate password, soft delete, Terms badge, consistent `slate-*` table styling.
  - `Costs.tsx`: date range filter, KPI cards, conversation drilldown, edit provider rate card, Twilio reconcile button all work cleanly.
  - `Integrations.tsx`: all interest CTA buttons call `POST /api/integrations/interest` with toast feedback.

---

### WP-3 — Core Field Ops Screens (`CrewDesk`, `Tickets`, `TicketDetail`)

#### `GA-UI04` — `CrewDesk.tsx`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Loads `/api/crew/overview` cleanly, all links/filters/refresh work, consistent card/badge/typography styling, clean empty state.

#### `GA-UI05` — `Tickets.tsx`, `TicketDrawer.tsx`, `EditModal.tsx`, `ImageLightbox.tsx`, `AudioPlayerChip.tsx`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - All URL-synced filters (`status`, `project`, `change`, `locationStatus`, `search`, `sort`, `page`) work and survive Back navigation.
  - Drawer actions: Approve, Reject, Edit (`EditModal`), Photo Mismatch flag review/resolve, Manual GPS Override (`Confirm on-site`, `Mark off-site`, `Reset`), and `Request GPS Check` all call real APIs with toast confirmation and immediate state refresh.
  - Photo lightbox and audio player chip render and close cleanly on desktop & mobile.

#### `GA-UI06` — `TicketDetail.tsx`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Styling updated from raw `gray-*`/`sky-*` to design-system tokens.
  - All actions (Approve, Reject, Edit, Back to Tickets) work; invalid `/tickets/999999` shows clean not-found state instead of crashing.

---

### WP-4 — Sites, Roster, Billing & Reports Screens

#### `GA-UI07` — `Projects.tsx`, `SiteCrew.tsx`, `ProjectCoordination.tsx`, `ProjectTimeline.tsx`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `Projects.tsx`: Create/Edit/Delete site, Nominatim address lookup, lat/lng paste, radius save, OM GPS toggle banner, foreman assignment dropdown (including 409 conflict toast), `SiteCrew` badges, standardized `.btn-*` pagination buttons.
  - `ProjectCoordination.tsx` & `ProjectTimeline.tsx`: Tab switching, daily rollup generation (`POST /api/projects/:id/daily-summary`), refresh, consistent styling.

#### `GA-UI08` & `GA-L08` — `Members.tsx` & `LocationCheck.tsx`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `Members.tsx`: Invite, Approve, Resend Confirmation, Edit, Delete, Foreman promotion toggle, GPS consent toggle, and **Terms Accepted badge** all working with `slate-*` table styling.
  - `LocationCheck.tsx`: Public mobile-first view tested for valid/picker/expired/used/denied states + legal footer links.

#### `GA-UI09` — `Timesheets.tsx`, `COPackets.tsx`, `RateCard.tsx`, `Reports.tsx`
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - `Timesheets.tsx`: Week selector, member detail modal/expand, single & bulk approve, CSV export downloads valid file.
  - `COPackets.tsx`: Create packet, generate PDF, open PDF link, consistent `slate-*`/`primary-*` badges.
  - `RateCard.tsx`: Update base rate, add/upsert role rate, delete role rate; remove invalid `shadow-xs`.
  - `Reports.tsx`: Date range filters, honest GPS site-check breakdown cards, project & member tables; replace `indigo-*` and `shadow-2xs` with design tokens.

---

### WP-5 — Automated Verification & Live Browser E2E Sign-Off

#### `GA-QA01` & `GA-QA02` — Automated Unit & Real-PostgreSQL E2E Tests
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Unit tests cover `chat.legal_info` tool parsing/execution and WA Terms gate rules.
  - `tests/api-crud.test.ts` verifies `GET /api/legal/current`, `GET /api/auth/session` (`requiresTermsAcceptance`), `POST /api/auth/accept-terms`, `legal_acceptances` audit rows, and WhatsApp Terms acceptance flow against real PostgreSQL.

#### `GA-QA03` — Live Browser Click-Through Sweep (SU + OM + Public)
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - Start local API + frontend against seeded dev DB.
  - Walk every route as `SU`, `OM`, and unauthenticated user (including Terms acceptance modal on fresh login, `/legal/*`, `/loc/:token`, and every button/form/modal across all screens).
  - Record zero console errors, zero failed network requests (`>= 400` unexpected), and clean desktop + mobile layouts.

#### `GA-QA04` — Final Release Gate Builds
- [x] **Status:** `Done`
- **Acceptance Criteria:**
  - [x] `npm run build:api` passes with 0 errors.
  - [x] `npm run build --prefix frontend` (`tsc && vite build`) passes with 0 errors.
  - [x] Full unit & harness Vitest suite passes 100%.
  - [x] `npm run test:crud` (real PostgreSQL + all migrations `0001..0015`) passes 100%.

---

## Execution Log

| Date | Work Package | Notes |
| :--- | :--- | :--- |
| 2026-12-15 | Planning | Created [`ga_readiness_design.md`](./ga_readiness_design.md) and tracker; audited all 17 frontend screens, `index.css`, `App.tsx`, `src/app.ts`, and WhatsApp onboarding entry points. Ready to launch agents on WP-1 through WP-5. |
| 2026-12-15 | Wave 1 (`WP-1`, `WP-2`) | `ga_wp1_legal_backend` delivered `LICENSE`, `THIRD_PARTY_NOTICES.md`, migration `0015`, `src/services/legal.ts`, `src/controllers/legal.ts`, auth/users/members/joinHandler/webhook Terms flows, and `chat.legal_info` tool (`npm run build:api` + 16 unit tests passing). `ga_wp2_design_chrome` normalized `Public Sans` / `slate-*` design tokens, created `LegalPage.tsx` & `TermsAcceptanceModal.tsx`, updated shared chrome, and polished `Login`, `Nodes`, `Users`, `Costs`, `Integrations` (`npm run build --prefix frontend` passing). |
| 2026-12-15 | Wave 2 (`WP-3`, `WP-4`) | `ga_wp3_field_ops_ui` normalized and verified `CrewDesk`, `Tickets`, `TicketDrawer`, `EditModal`, `ImageLightbox`, `AudioPlayerChip`, and `TicketDetail` (fixed `py-0.2`, replaced `prompt()`, added 404/Back handling). `ga_wp4_sites_roster_billing_ui` normalized and verified `Projects`, `SiteCrew`, `ProjectCoordination`, `ProjectTimeline`, `Members` (added Terms badge), `LocationCheck` (scroll fix + legal footer), `Timesheets`, `COPackets`, `RateCard` (fixed `shadow-xs`), and `Reports` (fixed `shadow-2xs`). |
| 2026-12-15 | Wave 3 (`WP-5` + Browser E2E) | `ga_wp5_qa_integrator` verified zero legacy tokens/alerts across `frontend/src/`, added `tests/legal.test.ts` (9 tests) and real-Postgres `GA Legal & Compliance E2E` tests in `tests/api-crud.test.ts` (5 new tests; 16/16 CRUD tests passing). Live browser sweep verified public routes (`/legal/*`, `/loc/:token`, `/login`), SU & OM `TermsAcceptanceModal` blocking gates, all 17+ screens, `DispatcherChatBar` `TERMS` command, mobile `390x844` layout, and OM role guards. |
