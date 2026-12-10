# Frontend UX & Usability Tracker

Tracks the 12 frontend usability, workflow, and technical polish items
identified during the `frontend/src/` review.

---

## Summary

| ID      | Title                                                               | Priority | Status | Target Files                                                                                                                                                                                                                                                                                                                              |
| :------ | :------------------------------------------------------------------ | :------- | :----- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FE-01` | Fix relative logo path on nested routes                             | P0       | Done   | [`Header.tsx`](../frontend/src/components/Header.tsx)                                                                                                                                                                                                                                                                                     |
| `FE-02` | Remove duplicate pipeline stepper on desktop                        | P0       | Done   | [`Layout.tsx`](../frontend/src/components/Layout.tsx), [`PipelineStepper.tsx`](../frontend/src/components/PipelineStepper.tsx)                                                                                                                                                                                                            |
| `FE-03` | Move mobile menu toggle into Header                                 | P0       | Done   | [`Header.tsx`](../frontend/src/components/Header.tsx), [`Sidebar.tsx`](../frontend/src/components/Sidebar.tsx)                                                                                                                                                                                                                            |
| `FE-04` | Add SU-only route guards & 404 fallback                             | P0       | Done   | [`App.tsx`](../frontend/src/App.tsx)                                                                                                                                                                                                                                                                                                      |
| `FE-05` | Replace `alert()` / `confirm()` with toasts & modal                 | P1       | Done   | [`Tickets.tsx`](../frontend/src/pages/Tickets.tsx), [`Projects.tsx`](../frontend/src/pages/Projects.tsx), [`Timesheets.tsx`](../frontend/src/pages/Timesheets.tsx), [`Members.tsx`](../frontend/src/pages/Members.tsx), [`RateCard.tsx`](../frontend/src/pages/RateCard.tsx), [`EditModal.tsx`](../frontend/src/components/EditModal.tsx) |
| `FE-06` | Sync ticket filters & page with URL query params                    | P1       | Done   | [`Tickets.tsx`](../frontend/src/pages/Tickets.tsx)                                                                                                                                                                                                                                                                                        |
| `FE-07` | Debounce search inputs & cancel stale requests                      | P1       | Done   | [`Tickets.tsx`](../frontend/src/pages/Tickets.tsx), [`Projects.tsx`](../frontend/src/pages/Projects.tsx)                                                                                                                                                                                                                                  |
| `FE-08` | Centralize API client (`credentials` & 401 handling)                | P1       | Done   | `frontend/src/lib/api.ts`, [`Header.tsx`](../frontend/src/components/Header.tsx), [`Timesheets.tsx`](../frontend/src/pages/Timesheets.tsx), [`ProjectCoordination.tsx`](../frontend/src/pages/ProjectCoordination.tsx)                                                                                                                    |
| `FE-12` | Add collapsible AI Dispatcher side chat bar (`web_chat`, no Twilio) | P1       | Done   | [`Layout.tsx`](../frontend/src/components/Layout.tsx), [`DispatcherChatBar.tsx`](../frontend/src/components/DispatcherChatBar.tsx), `src/controllers/dispatcherChat.ts`                                                                                                                                                                   |
| `FE-09` | Add "Needs Attention" count badges in Sidebar                       | P2       | Done   | [`Sidebar.tsx`](../frontend/src/components/Sidebar.tsx)                                                                                                                                                                                                                                                                                   |
| `FE-10` | Speed up weekly payroll approval in Timesheets                      | P2       | Done   | [`Timesheets.tsx`](../frontend/src/pages/Timesheets.tsx)                                                                                                                                                                                                                                                                                  |
| `FE-11` | Upgrade ProjectCoordination status, refresh & tabs                  | P2       | Done   | [`ProjectCoordination.tsx`](../frontend/src/pages/ProjectCoordination.tsx), [`ProjectTimeline.tsx`](../frontend/src/pages/ProjectTimeline.tsx)                                                                                                                                                                                            |

---

## P0 — Bugs & Navigation Quick Wins

### `FE-01` — Fix relative logo path on nested routes

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/components/Header.tsx`](../frontend/src/components/Header.tsx)
- **Problem:** `<img src="logo.jpg">` uses a relative path, so the logo breaks
  on nested routes (`/tickets/:id`, `/projects/:id/coordination`,
  `/projects/:id/timeline`).
- **Acceptance Criteria:**
  - Update the image source to `/logo.jpg`.
  - Logo renders cleanly on root routes and nested detail routes.

### `FE-02` — Remove duplicate pipeline stepper on desktop

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/components/Layout.tsx`](../frontend/src/components/Layout.tsx),
  [`frontend/src/components/PipelineStepper.tsx`](../frontend/src/components/PipelineStepper.tsx)
- **Problem:** Desktop screens show the exact same 3-step flow
  (`Daily Logs → Timesheets → Change Orders`) in both `Sidebar` ("Field
  Pipeline") and `PipelineStepper` at the top of `Layout`, wasting vertical
  space above tables.
- **Acceptance Criteria:**
  - Hide `PipelineStepper` on `md:` and wider viewports (`md:hidden`) while
    keeping the sidebar `Field Pipeline` as the desktop indicator.
  - Keep `PipelineStepper` visible on mobile screens where the sidebar is
    collapsed.

### `FE-03` — Move mobile menu toggle into Header

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/components/Header.tsx`](../frontend/src/components/Header.tsx),
  [`frontend/src/components/Sidebar.tsx`](../frontend/src/components/Sidebar.tsx),
  [`frontend/src/components/Layout.tsx`](../frontend/src/components/Layout.tsx)
- **Problem:** The mobile hamburger button in `Sidebar.tsx`
  (`fixed left-4 top-16 z-50`) floats directly over page titles and filter bars
  on narrow screens.
- **Acceptance Criteria:**
  - Move mobile drawer open/close state to `Layout` (or a small context) and
    render the hamburger button inside `Header.tsx` to the left of the logo on
    `< md` viewports.
  - Remove the floating `fixed left-4 top-16` button from `Sidebar.tsx`.
  - Mobile page headers and filters are unobstructed.

### `FE-04` — Add SU-only route guards & 404 fallback

- [x] **Status:** `Done`
- **Target:** [`frontend/src/App.tsx`](../frontend/src/App.tsx)
- **Problem:** `/nodes` and `/users` only use `ProtectedRoute` without checking
  `user.role === 'SU'`, and unknown paths fall through to an unmatched blank
  route instead of redirecting.
- **Acceptance Criteria:**
  - Add a role-aware guard (e.g. `SuperUserRoute` or `requiredRole="SU"` on
    `ProtectedRoute`) around `/nodes` and `/users` that redirects non-SU users
    to `/tickets`.
  - Add `<Route path="*" element={<Navigate to="/tickets" replace />} />` at the
    end of `<Routes>`.

---

## P1 — Core Usability & Feedback

### `FE-05` — Replace `alert()` / `confirm()` with toasts & confirmation modal

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/pages/Tickets.tsx`](../frontend/src/pages/Tickets.tsx),
  [`frontend/src/pages/Projects.tsx`](../frontend/src/pages/Projects.tsx),
  [`frontend/src/pages/Timesheets.tsx`](../frontend/src/pages/Timesheets.tsx),
  [`frontend/src/pages/Members.tsx`](../frontend/src/pages/Members.tsx),
  [`frontend/src/pages/RateCard.tsx`](../frontend/src/pages/RateCard.tsx),
  [`frontend/src/components/EditModal.tsx`](../frontend/src/components/EditModal.tsx)
- **Problem:** Native `alert()` and `confirm()` block the browser thread across
  25+ call sites for approvals, locks, deletions, validation, and errors.
- **Acceptance Criteria:**
  - Add a lightweight `ToastProvider` (success / error / info auto-dismissing
    notifications) and a reusable `ConfirmModal` component.
  - Replace all `alert(...)` and `confirm(...)` calls in the pages/components
    above.
  - Zero remaining `window.alert` / `window.confirm` / bare `alert(` /
    `confirm(` calls in `frontend/src/`.

### `FE-06` — Sync ticket filters & page with URL query params

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/pages/Tickets.tsx`](../frontend/src/pages/Tickets.tsx)
- **Problem:** `statusFilter`, `projectFilter`, `changeFilter`, `sortCombined`,
  `search`, and `page` are stored only in `useState`, so navigating to
  `/tickets/:id` and hitting Back resets all filters to defaults and page 1.
- **Acceptance Criteria:**
  - Read and write filter, sort, search, and `page` state via React Router
    `useSearchParams()`.
  - Navigating to `/tickets/:id` and pressing browser Back restores the exact
    filtered list and page number.

### `FE-07` — Debounce search inputs & cancel stale requests

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/pages/Tickets.tsx`](../frontend/src/pages/Tickets.tsx),
  [`frontend/src/pages/Projects.tsx`](../frontend/src/pages/Projects.tsx)
- **Problem:** Typing in the search box fires `/api/worklog` or `/api/projects`
  on every keystroke with no request cancellation, causing unnecessary queries
  and potential out-of-order state overwrites.
- **Acceptance Criteria:**
  - Debounce search input by 250–300ms before triggering the fetch.
  - Pass an `AbortController` signal to `fetch` and abort previous in-flight
    requests on filter/search/page change or unmount.

### `FE-08` — Centralize API client (`credentials` & 401 handling)

- [x] **Status:** `Done`
- **Target:** `frontend/src/lib/api.ts` (new),
  [`frontend/src/components/Header.tsx`](../frontend/src/components/Header.tsx),
  [`frontend/src/pages/Timesheets.tsx`](../frontend/src/pages/Timesheets.tsx),
  [`frontend/src/pages/ProjectCoordination.tsx`](../frontend/src/pages/ProjectCoordination.tsx),
  [`frontend/src/hooks/useAuth.tsx`](../frontend/src/hooks/useAuth.tsx)
- **Problem:** Multiple `fetch` calls omit `credentials: 'include'`, and expired
  sessions (HTTP 401) fail silently instead of prompting re-authentication.
- **Acceptance Criteria:**
  - Create `frontend/src/lib/api.ts` wrapping `fetch` with
    `credentials: 'include'`, JSON parsing, consistent error messages, and
    optional `signal` support.
  - On HTTP `401` (outside `/api/auth/session` / `/api/auth/login`), clear auth
    state / redirect to `/login`.
  - Migrate existing page and component `fetch` calls to use the shared helper.

### `FE-12` — Add collapsible AI Dispatcher side chat bar (`web_chat`, no Twilio)

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/components/Layout.tsx`](../frontend/src/components/Layout.tsx),
  [`frontend/src/components/DispatcherChatBar.tsx`](../frontend/src/components/DispatcherChatBar.tsx),
  [`src/controllers/dispatcherChat.ts`](../src/controllers/dispatcherChat.ts)
- **Problem:** Foremen and managers currently have to leave the Jentyx Work
  dashboard and switch to WhatsApp to talk to the AI Dispatcher (set goals, ask
  crew status, reply to blockers, or send asks). Neither surface should be
  forced on users.
- **Acceptance Criteria:**
  - Add a collapsible right-side **AI Dispatcher** chat drawer accessible from
    any authenticated page inside `Layout.tsx`.
  - Send natural-language foreman/manager messages (goals, status queries,
    blocker replies, crew asks) over authenticated HTTP
    (`provider = 'web_chat'`, `channel = 'web_chat'`) directly into the
    harness—**never** routed through Twilio (`$0` Twilio spend for the web chat
    turn itself).
  - Display conversation history and immediate harness replies inline in the
    chat bar; any cross-party outreach triggered by the foreman (e.g., asking
    Carlos or relaying a blocker decision) still flows through the standard
    policy-gated outbox on that recipient's preferred channel.
  - Share `actor_sessions`, `coordination_goals`, and `turn_commitments` with
    WhatsApp so switching between WhatsApp and the web chat bar is seamless.

---

## P2 — Manager Workflow Speed & Harness Polish

### `FE-09` — Add "Needs Attention" count badges in Sidebar

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/components/Sidebar.tsx`](../frontend/src/components/Sidebar.tsx)
  (plus optional header/summary endpoint check)
- **Problem:** Managers must click into each page individually to discover
  pending member approvals, unapproved/flagged tickets, or blocked project
  goals.
- **Acceptance Criteria:**
  - Show compact numeric badges next to **Daily Logs** (unapproved/flagged
    tickets), **Members** (pending approvals), and **Projects** (blocked goals)
    when counts are `> 0`.
  - Counts update cleanly without adding noticeable header/navigation latency.

### `FE-10` — Speed up weekly payroll approval in Timesheets

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/pages/Timesheets.tsx`](../frontend/src/pages/Timesheets.tsx)
- **Problem:** Approving an entire crew requires clicking Approve + Confirm one
  worker at a time; expanding a row briefly flashes `"No tickets found."` while
  `/api/timesheets/:memberId/details` loads; and the table lacks
  `overflow-x-auto`.
- **Acceptance Criteria:**
  - Add a week filter (`This Week` / `Last Week` / `All`) and a **Bulk Approve**
    action for unapproved rows in view (using the confirmation modal from
    `FE-05`).
  - Track per-row loading state (`loadingDetails[id]`) and show a loading
    indicator instead of `"No tickets found."` while details are in flight.
  - Wrap the timesheets table container in `overflow-x-auto`.

### `FE-11` — Upgrade ProjectCoordination status, refresh & tabs

- [x] **Status:** `Done`
- **Target:**
  [`frontend/src/pages/ProjectCoordination.tsx`](../frontend/src/pages/ProjectCoordination.tsx),
  [`frontend/src/pages/ProjectTimeline.tsx`](../frontend/src/pages/ProjectTimeline.tsx)
- **Problem:** Goal statuses render as plain unstyled text; `Refresh` calls
  `setData(null)` and blanks the page to `"Loading project…"`; and switching
  between `/projects/:id/coordination` and `/projects/:id/timeline` requires
  going back to `/projects`.
- **Acceptance Criteria:**
  - Render color-coded status pills (`blocked` / `overdue` highlighted, `active`
    blue, `completed` green) and sort `blocked` and `overdue` goals to the top
    of the plan list.
  - Keep existing `data` visible during manual refresh and indicate progress via
    a disabled/spinning `Refresh` button.
  - Add a shared two-tab header (`Plan & Activity` | `Timeline`) across
    `ProjectCoordination` and `ProjectTimeline`.

---

## Verification

After implementing items:

1. Run frontend type-check and production bundle build:
   ```bash
   npm run build --prefix frontend
   ```
2. Smoke-test in browser (`npm run dev` + `npm run dev --prefix frontend`)
   across desktop (`1280px+`) and mobile (`375px`) viewports, checking
   `/tickets`, `/tickets/:id`, `/timesheets`, `/projects`,
   `/projects/:id/coordination`, `/projects/:id/timeline`, `/members`,
   `/rate-card`, and `/nodes` (as both OM and SU).
