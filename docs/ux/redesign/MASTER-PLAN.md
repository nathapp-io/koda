# Koda Web UX Redesign — Master Plan

> Source of truth for the multi-session redesign of `apps/web`.
> A fresh session should read this file first, then the slice it is about to work on.
> Update the **Status** table and **Decisions log** at the end of every slice.

Slice 0: branch `feat/web-ux-redesign-shell`, PR #215 (nathapp-io/koda). Later slices branch from `main` after the previous one merges.

User intent (2026-10-05): redesign the whole Koda UI/UX, **especially the UX**, using the ui-ux-pro-max skills. The user approved the look of `shell-preview.html`. Never commit, push or open PRs without being asked.

---

## 1. Goal

Make Koda faster to scan and operate for both humans and AI-agent supervisors. The emphasis is **UX** (navigation, flows, what needs attention) over decoration.

Principles:
1. **Needs-attention first.** Summaries and actionable items before detail.
2. **Project context is primary.** When inside a project, project navigation comes first.
3. **Keyboard and mobile are first-class.** Cmd/Ctrl+K, visible focus, drawer nav below 1024px.
4. **Dense, not cramped.** Linear-style density; one indigo accent; semantic colors only for state.
5. **State is never color alone.** Pair every status/priority color with a label or shape.

## 2. Visual direction

- Neutral slate surfaces, one indigo accent, tight density, subtle borders.
- System font stack (no new font dependency); `font-mono` for refs, IDs, logs.
- Tokens live in `apps/web/assets/css/globals.css` (HSL CSS variables, light + dark) and are exposed in `apps/web/tailwind.config.ts`:
  - core: `background foreground card muted accent primary destructive border input ring`
  - state: `status-{todo,active,review,done,rejected}`, `priority-{critical,high,medium,low}`
  - charts keep `--chart-1..8` (unchanged, used by unovis)
- Visual reference (open in a browser): [`shell-preview.html`](./shell-preview.html). It is a static mock with example data, not production code.

## 3. Hard constraints (read before touching code)

- Web strings: `apps/web/i18n/locales/{en,zh}.json`, both files, same keys. API i18n is separate.
- Do not move business logic into components. API owns workflow rules.
- Run logs and agent-written text use `{{ }}` only, never `v-html`.
- **Layout tests pin the template** (`apps/web/tests/layouts/*`). They SSR-render `layouts/default.vue` with a fixed set of setup bindings (`t, auth, route, sidebarOpen, projectSlug, breadcrumbItems, backTo, navLinkClass, activeClass, isGlobalAdmin`) and assert source order: SLO link before the project block; Timeline and Settings after KB; `py-4`/`px-6`/`w-56`/`fixed` present; label text immediately before `</a>`. Keep nav links inline in the template (not data-driven) and keep new template-only bindings optional. If a test must change, change it deliberately and say why in the PR.
- `TicketCard`/`TicketBoard` specs are source-pattern tests (they grep for `BUG`, `CRITICAL`, `font-mono`, `Avatar`, etc.). Additive edits only.
- Do not edit `apps/cli/src/generated/` or generated `AGENTS.md`.
- Verification before claiming done: `cd apps/web && bunx jest` (all pass), `bunx eslint <changed files>`, and `cd apps/web && bunx playwright test` (e2e; needs the test Postgres up via `bun run test:db:up` in `apps/api`). `vue-tsc` currently reports missing Nuxt auto-import types in `server/utils/api.ts` (pre-existing). `bunx nuxt prepare` is the likely fix but needs Node 22+ (the repo requirement); it fails on Node 18, so switch Node first. This is untested beyond that failure.

## 4. Status

| # | Slice | Status |
|:--|:------|:-------|
| 0 | Shell, tokens, command palette, board filters | **Done** (PR #215 merged 2026-10-05) |
| 1 | Ticket detail page | **Done** (PR #222 merged 2026-10-06) |
| 2 | Dashboard / home | **Done** — PR #223 (`GET /home` aggregate API + needs-you/projects/activity dashboard) |
| 3 | Shared patterns + docs refresh | **Done** — PR #223 (`lib/ticket-chips.ts` + `FilterBar.vue`; docs/ux refreshed) |
| 4 | Fleet pages | **Done** — PR #223 (jobs list state chips + running-first, approvals keyboard inbox) |
| 5 | Settings, KB, Agents, Labels, auth pages | **Done** — feat/web-ux-slice-5 (settings split into SettingsProjectCard/SettingsVcsCard, token agent chips, PageHeader icon slot, FilterBar on memory/timeline, auth brand mark) |
| 6 | Polish: a11y audit, e2e, responsive sweep | **Done** — feat/web-ux-slice-6 (token-contrast jest guard + destructive-text swap, axe e2e with zero allowlists, drawer/palette/board-filter journeys, responsive sweep, dead-primitive removal; PR to follow) |
| 7 | Fleet threads list and navigation | **Done** — US-004 (project threads list, role-gated creation link, sidebar/palette/breadcrumb navigation) |
| 8 | Project settings Knowledge tab | **Done** — fleet-s5b US-007 (fourth settings tab `knowledge` with `SettingsKnowledgeCard`: repository index state, ADMIN re-index and corpus patterns editor) |
| 9 | Fleet flows and admin Outbox navigation | **Done** — US-012 (project Flows link and list/detail breadcrumbs); US-006 (permission-gated `/admin/outbox` link) |
| 10 | Audit polish (live koda-wk audit 2026-11-12) | **Done** — feat-web-ux-audit-polish: avatar fallback fill, `--link` token, fleet job state dots, readable board/activity labels, member-name fallback, table no-wrap, mobile header actions; nax feature `web-ux-audit-fixes` (#441, R2-1..R2-7, R1-15, R1-17..R1-20) merged and live on koda-wk `849f7eb6` 2026-11-12, tracked in [`AUDIT-2026-11.md`](./AUDIT-2026-11.md) |
| 11 | Shared UI audit follow-ups | **In progress** — web-shared-ui US-001 adds project breadcrumb leaves and narrow-screen breadcrumb link targets |
| 12 | Focused unslop polish | **Implemented locally** — `style/koda-unslop-polish`: sentence-case navigation, quieter shared headings and dark surfaces, neutral type chips and plain board counts; 5,587 Jest tests, lint/typecheck, accessibility/filter checks and desktop/mobile inspection pass |

| 13 | Unslop audit follow-ups U01–U09 | **Verified** — `style/koda-unslop-page-audit`; accessible Dispatch, responsive Labels, guarded invitations, quieter interior/auth/status treatments and localized knowledge results; [resolution record](./UNSLOP-FIXES-2026-11-13.md) |
| 14 | Account password navigation | **Implemented** — header and command palette expose account password settings (auth-passwords US-006) |
| 15 | Thread conversation-first UX | **Implemented** — e2e-1121-thread-ux US-002 reorders project thread panels, hides archived cap editing and explains flow pre-approval caps |
| 16 | Round 3 audit (koda-test `v0.5.4`, 2026-11-30) | **Open**: R3-1..R3-58 in [`AUDIT-2026-11.md`](./AUDIT-2026-11.md) (8 High: R3-1, R3-2, R3-5, R3-15, R3-36, R3-40, R3-41, R3-47; 9 Needs decision; R3-2, R3-4, R3-5, R3-13, R3-47 fixed in #551; R3-58 fixed in #553; R3-36, R3-40, R3-41 fixed in #555; R3-15, R3-16 fixed in #556; R3-9, R3-10, R3-11 fixed in #557; R3-26, R3-46 fixed in #558; R3-50 closed by account-2fa (profile in #559, sessions, 2FA enrollment, instance enforcement and the admin reset); `fix/ux-round3-polish`: fixed R3-3, R3-7, R3-12, R3-14, R3-17, R3-19, R3-20, R3-21, R3-24, R3-25, R3-28, R3-29, R3-31..R3-34, R3-37, R3-38, R3-39, R3-43, R3-48, R3-49, R3-51, R3-53, R3-55, R3-56, R3-57, partly fixed (API part remains) R3-8, R3-18, R3-22, R3-23, R3-27, R3-30, R3-35, R3-42, R3-44, R3-45, R3-52, R3-54; R3-1 fixed in #552; API parts of R3-6, R3-8, R3-18, R3-22, R3-23, R3-27, R3-30, R3-42, R3-44, R3-45, R3-52, R3-54 fixed in #568; R3-34, R3-35 no API change by ruling 2026-12-02) |
| 17 | Fleet Repos instance review timing | **Done** — US-007 adds the approval-aware instance timing card, webhook readiness details and once-per-mount settings load; explicit forge reachability checks remain unchanged |
| 18 | Project Repositories page | **Done** — US-004 adds the project-scoped repository list, registration entry point and navigation |
| 19 | Agent account terminology and project roster | **Implemented locally** — US-007 makes project rosters read-only and points access management to Settings → Members |
| 20 | Fleet model access navigation | **Done** — US-006 redirects legacy admin paths and unifies gated sidebar, palette and fleet links at `/admin/fleet/model-access` |
| 21 | Round 5 audit and everyday workflows | **Implemented locally** on `feat/web-ux-round-5`. [Round 5](./AUDIT-2026-11.md) covers R5-1 through R5-12. All 12 fixed and checked in the Compose preview. |
| 22 | [Unified threads](./THREADS.md) | Merged in #628 |
| 23 | [Guided Fleet Dispatch and schedules](./GUIDED-DISPATCH.md) | Merged in #629 |
| 24 | [Ticket work experience](./TICKET-WORK.md) | Merged in #630 |
| 25 | [Unified run history](./RUN-HISTORY.md) | Merged in #631 |
| 26 | [Unified inbox and approvals](./INBOX.md) | Implemented on `feat/unified-inbox` |
| 27 | [Project repository management](./REPOSITORIES.md) | Implemented on `feat/repository-management` |
| 28 | [Project knowledge search](./PROJECT-SEARCH.md) | Implemented on `feat/project-knowledge-search` |
| 29 | [Consolidated navigation](./NAVIGATION.md) | Implemented on `feat/consolidated-navigation` |
| 30 | UX P2 narrow-screen fixes | Implemented locally — web-ux-p2-fixes US-008 constrains assignee text, wraps settled comments, keeps board scroll hints sticky, stacks timeline rows and sizes the log pane to remaining viewport height |
| 31 | Full-width thread page with one scroll area | **Implemented** — thread-responsive-layout US-003: the layout's `fillHeight` page meta gives both thread detail pages the viewport height, so the page is a full-width flex column whose transcript is the only scroll area, the transcript scrollbar and the document `color-scheme` follow dark mode, and both new-thread forms start at a $10 cap |
| 32 | Compact thread chrome for worktrees | **Implemented** on `fix/thread-strip-and-publish-dialog`: the mode control sits in the controls row (explanations as tooltips and screen-reader text), each worktree row is one line with its stale banner on its own line, and the strip is capped and scrolls once a thread has two or more worktrees. The publish dialog's PR switch resets to its default on every open. |
| 33 | Thread spec approval bar | **Implemented** — thread-spec-panel-flow US-011 adds independent per-worktree caps and a separate publish-then-start bar within the spec panel. |
| 34 | Account passkeys | **Implemented** — US-009/010 preserve sign-in feedback and redirects when returning to login; US-011/012 add a Passkeys tab to list, add and remove passkeys. |

## 4b. Effort estimate (2026-10-05, a guess from file sizes, not measured)

About 6 more PRs, 8 to 12 focused sessions (2 to 3 weeks with review; up to 4 if the dashboard needs new API endpoints).

| Slice | Effort | Main risk |
|:--|:--|:--|
| 1 Ticket detail | 1.5 to 2 sessions | Splitting a 721-line page while ticket tests stay green |
| 2 Dashboard | 1 to 3 sessions | Possible new aggregate API endpoint |
| 3 Shared patterns + docs | 1 session | Keep it small |
| 4 Fleet pages (~20 files) | 2 to 3 sessions | Many pinned tests; charts and log viewers stay untouched |
| 5 Remaining pages | 2 to 3 sessions | Settings (502 lines) is the largest |
| 6 Polish + e2e | 1 to 2 sessions | Needs running app and test Postgres |

Recommended order: do slices 1 and 2 (most daily UX value), then decide whether 4 and 5 are worth the cost. They can be cut to the highest-traffic pages (fleet jobs and approvals, Settings), saving 3 to 4 sessions.

## 5. Slice 0 — shipped (reference)

Files changed:
- `layouts/default.vue`: grouped sidebar (project block first via flex `order-first`, then Workspace and Admin), section labels, mobile drawer + backdrop (auto-closes on route change), skip link, `aria-label`ed nav, header search button opening the palette, global Cmd/Ctrl+K handler, Menu/Search/Settings icons.
- `components/CommandPalette.vue` (new): Dialog with combobox/listbox semantics, arrow/enter navigation, static destinations + project-scoped pages + projects fetched from `/projects` on open + theme toggle.
- `components/TicketBoard.vue`: status dots, wider columns. `components/TicketCard.vue`: priority left stripe, keyboard activation (`role="button"`, Enter/Space), 2-line title clamp.
- `pages/[project]/index.vue`: client-side search + priority chips + "Showing n of total" (loaded tickets only).
- `assets/css/globals.css`, `tailwind.config.ts`: tokens above, `:focus-visible` ring, reduced-motion rule.
- `i18n`: `nav.{skipToContent,primary,section*}`, `palette.*`, `tickets.filter.*` (en + zh).

Known limits (deliberate, track in later slices):
- Board filter is client-side over loaded pages only (page size 100). If tickets exceed one page, filtering will not see unloaded ones. The API already supports server-side filters on `GET /projects/:slug/tickets`: `status`, `type`, `priority`, `assignedTo` (user id or `self`) and `unassigned` (see `apps/api/src/tickets/dto/list-tickets.query.ts`). It has **no text search** param. Follow-up: send the priority chip as `priority=` to the API and keep ref/title search client-side, or add a `q` param in `apps/api` (API-owned, then `bun run generate`).
- Timeline sits in the Knowledge group only because tests pin it after KB.
- No drag-and-drop on the board; status changes happen on the ticket page.
- Palette searches nav + projects only, not tickets.
- Slice 0 was verified with Jest (2,932 passing) and ESLint; it has **not** been checked visually in a running app. Do that first (see §9).

## 6. Slice plans

### Slice 1 — Ticket detail (`pages/[project]/tickets/[ref].vue`, 721 lines)
Why first: most-used screen; humans and agents both act here.
- Two-column layout ≥1024px: left = title, description (markdown), activity/comment thread; right = sticky properties panel (status, assignee, priority, type, labels, linked PRs/issues).
- One **primary next action** (the next valid workflow transition from the API) as a prominent button; secondary actions in a menu. Do not re-implement transition rules; read what the API exposes via `TicketActionPanel`.
- Single column below 1024px with the properties panel collapsed under the title.
- Keyboard shortcuts for common actions (document them in the palette).
- Split the 721-line page into components (`TicketHeader`, `TicketProperties`, `TicketActivity`) while keeping existing behavior and tests green.
- Acceptance: all existing ticket tests pass; new component specs; both locales; no horizontal scroll at 375px.

### Slice 2 — Dashboard (`pages/index.vue`)
- Replace the plain project-card grid with: **Needs you** (assigned tickets, pending approvals, failed/blocked fleet jobs), **Projects** (compact rows with open/blocked counts), **Recent activity**.
- Requires API data. Already available: ticket list filters incl. `assignedTo=self` and `status`/`priority` (see §5), `memory/timeline.controller.ts`, fleet approvals and jobs endpoints under `/fleet/*`. Not yet checked: a cross-project "my tickets" call (the ticket list is per project) and failed-job listing. If an aggregate endpoint is missing, add it in `apps/api` (API-owned), then `bun run generate` for the CLI client. Do not aggregate heavy data in the browser.
- Empty state for a new workspace: one primary "Create project" action.

### Slice 3 — Shared patterns + docs refresh
- Extract repeated patterns found in slices 1–2 (page header with actions, status/priority chips, filter bar, stat row) into `components/` and use them in `PageHeader`.
- Replace ad-hoc `typeBadgeClass`/`priorityClass` helpers with token-based ones.
- Refresh `docs/ux/*` (see §8).

### Slice 4 — Fleet pages (`pages/[project]/fleet/**`, `pages/admin/fleet/**`)
- Jobs list: status filter chips, running-first ordering, cost column. Approvals: inbox layout with keyboard approve/deny.
- Keep chart wrappers (`*.client.vue`, unovis) and `--chart-*` colors untouched.
- Untrusted-text rule for logs still applies.

### Slice 5 — Remaining pages
Settings (502 lines: split into tabs/sections with sticky section nav), KB, Agents, Labels, Memory, Timeline, Code Intel, admin Users/SLOs, login/register (`layouts/auth.vue`).

### Slice 6 — Polish
Accessibility audit (contrast 4.5:1 both themes, focus order, labels), Playwright journeys for palette, board filter, drawer nav, a responsive sweep at 375/768/1024/1440, and removal of dead styles.

## 7. Working agreement for each slice

1. New branch from `main` (or from the previous slice's branch if unmerged): `feat/web-ux-<slice>`.
2. Mock first when the layout is non-trivial: update `shell-preview.html` (or add `<page>-preview.html` next to it) and get a "looks good" before porting.
3. Port to Vue; keep tests green; add tests for new logic.
4. Update en + zh i18n.
5. `bunx jest`, `bunx eslint` on changed files.
6. Update §4 Status and §10 Decisions log in this file in the same PR.
7. One PR per slice; PR description lists what changed, what was verified, what was not.

## 8. Docs that Slice 0 made stale

Update these in Slice 3 (or sooner if you touch the area):
- `docs/ux/navigation-map.md` — sidebar rules (grouping, order, drawer, palette, skip link). The "Sidebar Rules" and "Always Visible" sections no longer match `layouts/default.vue`.
- `docs/ux/design-tokens.md` — add the color, status and priority token tables; it currently only documents toasts and similar.
- `docs/ux/component-patterns.md` — "Badges" section describes the old status/priority badge approach; board cards now use a priority stripe plus text chips.
- `.nax/mono/apps/web/context.md` — mention `CommandPalette`, the token set, and the layout-test constraints in §3. (Do not edit generated `apps/web/CLAUDE.md`/`AGENTS.md` by hand; run `nax generate`.)

## 9. First steps for a fresh session

1. Read this file, then `docs/ux/redesign/shell-preview.html` (open it in a browser).
2. `git log --oneline -5` and `git status` to see which slice is current.
3. If Slice 0 has not been checked visually: `cd apps/web && bun run dev`, click through `/`, a project board, a ticket, in light and dark and at <1024px. Fix anything off before starting Slice 1.
   - Known issue (2026-10-05): plain `bun run dev` 500s every page — `@nuxt/devtools@4.0.0-alpha.17` breaks `nuxt dev` (`#app-manifest` resolve failure → "Cannot access 'renderer' before initialization"). Workaround until fixed: `E2E_RUN=1 bunx nuxt dev --port 3101` (devtools off — this is how Playwright e2e boots the app, so it works). Verified this way: API on test Postgres (`bun run test:db:up` + `prisma db push` + `seed.ts`, `DATABASE_URL=postgresql://koda:koda@localhost:5433/koda_test`), then SSR 200s for `/login`, `/register`, `/`, `/projects`, a board, and a ticket page.
4. Pick the next "Not started" row in §4.

## 10. Decisions log

| Date | Decision | Why |
|:-----|:---------|:----|
| 2026-12-23 | Returning to login shows the success toast once, even if middleware redirects before the page mounts. Account creation still leads to home or the invited project. | While Nuxt checks a guest route, only the middleware can return the winning redirect. |
| 2026-12-22 | Passkeys follows 2FA in account settings. Adding and removing require a password and, when enabled, a second factor. | US-011/012 reuse the account tabs and explain why registration is unavailable on this browser or address. Listing and removal stay available so people can still manage existing sign-in methods. |
| 2026-12-31 | The thread detail pages opt into the viewport height with `definePageMeta({ fillHeight: true })`; the layout adds `h-dvh` to its main column and `flex flex-1 flex-col min-h-0` to `<main>` only for that flag, the page root is a full-width flex column that scrolls itself, and the transcript is its one flexible item (`flex-1` with a `min-h-64` floor) while every fixed panel keeps its natural height (`shrink-0`) | A `calc()` budget in the page would break whenever the sticky header or the breadcrumb bar changes, so the shell owns the height. The transcript becomes the only scroll area; only panels taller than the viewport make the page root scroll, and the window never scrolls on a thread page (thread-responsive-layout US-003) |
| 2026-12-31 | The document gets `color-scheme: light` on `:root` and `dark` on `.dark` in `globals.css`, and the `thread-timeline` viewport adds `[scrollbar-width:thin]`, `[scrollbar-color:hsl(var(--border))_transparent]` and `dark:[color-scheme:dark]` | Every native scroller and control follows the theme, so the transcript's thin scrollbar is not a white bar in dark mode (thread-responsive-layout US-003) |
| 2027-01-22 | The spec panel owns independent per-repository caps and a two-step approval bar: publish all needed specs explicitly, then submit one bundle request | Publishing remains a distinct human action, while the bundle approves each repository's flow in one request without combining its spend caps (thread-spec-panel-flow US-011) |
| 2026-12-30 | Narrow-screen P2 fixes wrap settled approval comments and assignee names, keep board scroll hints sticky, stack fleet timeline metadata and size log scrolling to remaining viewport height | Preserve all text and existing behavior while keeping long content usable on narrow screens (web-ux-p2-fixes US-008) |
| 2026-12-23 | Legacy fleet credentials and provider-key URLs redirect to `/admin/fleet/model-access`; navigation exposes one permission-gated Model access destination | Keep old bookmarks working while giving users one discoverable home for access, stored keys and profiles (US-006) |
| 2026-12-04 | Fleet Repos gains an instance review-timing card above the registry, with approval-pending feedback and webhook readiness notes; per-repo timing remains in the repo dialog | US-007 owns the shared default and settings routes, while the later repo-dialog story owns per-repo overrides; mounting still makes no implicit forge checks |
| 2026-12-11 | Each project gets a Repositories page as the first link in its Fleet section; list access uses project `fleet.repo.read`, while adding remains globally gated by `fleet.repo.create` | US-004 implements the #605/#606 owner ruling without adding a settings tab or changing create permission semantics |
| 2026-12-22 | Project agent rosters are read-only and link to Settings → Members; account-facing navigation says “Agent accounts” while thread backend selection says “Coding agent” | US-007 centralizes project access management without changing routes or navigation order, and distinguishes account entities from execution backends |
| 2026-11-30 | R3-50 account-profile portion adds editable display name and read-only email to `/settings/account`; sessions, 2FA and password rules remain deferred | US-003 owns only profile name editing; do not mark the full account feature complete before its later slices |
| 2026-12-20 | R3-50 account-sessions adds confirmed sign-out of one or all other sessions; account-2FA remains open | US-008 completes the Sessions slice without declaring the full account-page arc complete |
| 2026-12-21 | R3-50 closed: account-2fa adds personal TOTP with recovery codes, the two-step sign-in, the instance-wide "require two-factor" switch on a new Admin → Security page, and the audited admin reset on Admin → Users | The full account page the 2026-11-30 ruling asked for now ships; the enforcement switch is an admin page rather than an account control because it is instance-wide, and it is approval-gated so an agent cannot enforce a second factor for everyone |
| 2026-11-14 | Add Account beside logout and to the command palette | Make personal password settings discoverable without changing the sidebar order. |
| 2026-10-05 | Linear-style dense dev-tool look, indigo accent, system fonts | Fits a ticket + agent-fleet tool; no new font dependency or network load |
| 2026-10-05 | Project nav first via CSS `order-first`, DOM order unchanged | Layout tests pin source order; UX wants project links on top |
| 2026-10-05 | Client-side board filter for now | Simplest for a UI-only slice. Correction: the API does support `priority`/`status`/`type`/`assignedTo` filters (not text search); server-side priority filtering is a cheap follow-up |
| 2026-10-05 | Discard the ui-ux-pro-max auto-generated design system | It returned a wedding-style pink palette and landing-page pattern; not a fit for a dev tool |
| 2026-10-05 | Keep nav links inline in the layout template | Layout tests render the template with a fixed binding set; data-driven nav would render empty there |
| 2026-10-05 | Fleet overview links: `/admin/fleet` first in the admin fleet group, `/<project>/fleet/overview` above Fleet jobs (icon `Gauge`, label `nav.fleetOverview`), plus a command palette entry | Fleet S2b (c) dashboard (spec `docs/superpowers/specs/2026-10-05-fleet-s2b-c-dashboard-design.md` §4.1); slice 4 (fleet pages) restyles it with the rest |
| 2026-10-05 | Fleet job page: the flat story list becomes a Graph \| List toggle (Graph default at `md`+, choice kept in `localStorage` `koda.fleet.storyView`) with a RUN stage strip above it | Fleet S2b (j) (spec `docs/superpowers/specs/2026-10-05-fleet-s2b-j-story-graph-design.md` J3); slice 4 (fleet pages) restyles it with the rest |
| 2026-10-05 | Slice 1: page split into `TicketHeader` / `TicketActivity` / `TicketProperties`; the source-grep specs (`ticket-detail`, `ticket-detail-priority`, `ticket-edit-markdown`, `ticket-role-visibility`, `web-gap-ops`) now read the page + relevant components as one surface | The old specs grepped the 721-line page file; the split moves those strings into components. Assertions unchanged in intent, updated only in what they read |
| 2026-10-05 | Slice 1: action hierarchy in `TicketActionPanel` = exactly one filled primary (first of verify → start → fix → approveFix present), others outline, reject destructive. The mock's "More actions" dropdown is deferred to slice 6 | Ticket e2e journeys (`ticket-lifecycle`, `ticket-project-roles`, `ticket-detail-operations`) require each action to be a visible button by name; collapsing them into a menu means rewriting those journeys (do it together in slice 6) |
| 2026-10-05 | Slice 1: properties rail omits the status/priority/type chips the mock showed — the header chips row carries them | Same facts twice in one viewport read as noise; rail keeps assignee, created, git ref, synced-from, labels, links, danger zone |
| 2026-10-05 | Slice 1: rail mutations (assign/label/link/delete/transition) reload via silent GETs (`Promise.all`), never `refresh()` | `refresh()` flips `pending`, swaps the page for `LoadingState` and unmounts the rail mid-interaction — caught by the add-link e2e (input wiped between fill and click) |
| 2026-10-05 | Slice 1: chip markup keeps the label on the same line as the dot span | Playwright `getByText(/^X$/)` does not whitespace-normalize; a mustache on its own line renders `" X"` and broke `ticket-lifecycle`. `{ exact: true }` normalizes, regex does not |
| 2026-10-05 | Slice 1: activity timeline of system events (transitions, PR links) is not built — `CommentThread` stays the only activity source | Needs timeline/aggregate API data (same gap as the dashboard slice); revisit in slice 2 or 3 |
| 2026-10-06 | Slice 2: the dashboard's data comes from a new aggregate endpoint `GET /home` (`apps/api/src/home`), not browser-side fan-out | The plan's rule: API-owned aggregation, one request per dashboard. Member projects for users (all live projects for a global admin), pending approvals incl. no-project ones for admins, 7-day failed-job window, blocked jobs derived from pending approvals. openapi.json + CLI client regenerated |
| 2026-10-06 | Slice 2: "attention jobs" = FAILED/ESCALATED/CRASHED finished within 7 days plus QUEUED/ASSIGNED jobs holding a pending approval; per-project "attention" counts use the same set | "Needs you" should be finite and recent; everything older is history the fleet pages already cover |
| 2026-10-06 | Slice 2: caps at 8/8/8/10 (tickets/approvals/jobs/activity) with exact totals next to each list | Totals stay true behind the caps so "n of m" is honest without pagination on the dashboard |
| 2026-10-06 | Slice 2: `tests/pages/projects-index.spec.ts` deleted; `loading-states.spec.ts` grid pin now reads `data-testid="home-needs-you"` behind the v-else chain; harness `mount-sfc.ts` gained `useAsyncData` as an injectable auto-import | The card grid the old spec pinned no longer exists; the behavioral replacement is `tests/pages/home-dashboard.spec.ts` + three component specs |
| 2026-10-06 | Slice 3: one chip source — `lib/ticket-chips.ts` (dot/chip/stripe/type classes + safe fallbacks); TicketHeader, TicketBoard, TicketCard, HomeNeedsYou import it | Four copies of the same maps had already drifted (TicketCard used raw palette colors that break in dark mode); the per-level classes are pinned once in `tests/lib/ticket-chips.spec.ts` |
| 2026-10-06 | Slice 3: TicketCard's type/priority badges became the shared dot+label chips; `TicketCard.spec.ts` color pins moved to the token classes; `prStateVariant` (PR dots) kept as-is | The spec pinned the old red/blue/orange palette classes; token chips are the same hues via tokens and survive theme switches. No PR-state tokens exist yet, so that dot stays palette-colored |
| 2026-10-06 | Slice 3: `FilterBar.vue` extracted (literal `grid gap-3 sm:grid-cols-4`, slot-only) and adopted by the fleet jobs list; the stat row was NOT extracted — `fleet/dashboard/Tiles.vue` stays the pattern and is documented in component-patterns.md | Filter rows repeat; the stat row exists once, and promoting it would be speculative until a third page needs it |
| 2026-10-06 | Slice 3: docs refresh — navigation-map.md (real sitemap + grouped sidebar/drawer/palette rules), design-tokens.md (token tables replace palette badges), component-patterns.md (chips + shared patterns); `.nax/mono/apps/web/context.md` updated and agent files regenerated with `nax generate` | §8 listed all four as stale after slice 0 |
| 2026-10-06 | Slice 4: the jobs-list state filter became a single-select chip row (All + the nine API states) driving the same `filters.state`; the three name filters keep the shared `FilterBar columns="3"` | The API takes exactly one `state`, so chips are honest one-to-one; the pinned `fleet-filter-state` testid moved to the chip group |
| 2026-10-06 | Slice 4: running-first ordering is a client-side sort of the loaded page (`runningFirstJobs` in lib/fleet-jobs.ts): RUNNING/UPLOADING first (longest-running on top), then newest-queued | The API owns cross-page order and takes one state filter; a true cross-page running-first would be an API sort param — noted as a follow-up, not a UI lie |
| 2026-10-06 | Slice 4: approvals inbox gained a keyboard layer — j/k or arrows move a cursor, Enter opens, A approves, D denies, Esc closes; decisions go through the same `onDecide` path and `keyboardDecision` in lib/fleet-approvals.ts | Budget asks are D-only from the keyboard (approve needs a typed amount); a cut bash ask is deny-only, mirroring `bashChoices`. Keys ignore typing targets; the whole flow is covered by inbox component tests + the existing decide e2e |
| 2026-10-06 | Slice 4: chart wrappers untouched, cost column already existed (fleet S1) | MASTER-PLAN §6 slice 4 constraints |
| 2026-10-06 | Slice 5: Settings kept its existing two Tabs (project / VCS); the 502-line file was split into `SettingsProjectCard` + `SettingsVcsCard` instead of adding a sticky section nav | With only two sections a sticky nav is chrome, not UX |
| 2026-10-06 | Slice 5: agent status chips map ACTIVE/PAUSED/OFFLINE to the ticket status tokens done/review/todo; `tests/pages/agents.spec.ts` palette pins replaced with token pins | Deliberate spec change — the old pins held raw palette classes that break in dark mode; tokens are the slice-3 chip source |
| 2026-10-06 | Slice 5: settings source-grep specs (incl. the web-gap-ops spec, repointed) read page + SettingsVcsCard as one surface; e2e testids unchanged | Slice-1 precedent: splitting a file moves the grepped strings into components; assertions unchanged in intent |
| 2026-10-06 | Slice 5: no mock previews — every change reuses an established pattern (chips, FilterBar with an SSR-aware `stubFilterBar` helper in the memory/timeline specs, PageHeader icon slot) | Each change is an existing pattern applied to another page, not a new layout worth mocking first |
| 2026-10-06 | Slice 5: login/register pages untouched (register's root class is pinned; both already conform) — only the auth layout gained a brand mark | Smallest change that satisfies the slice; the pages already match the redesign language |
| 2026-10-06 | Slice 6: TicketActionPanel keeps the flat secondary stack — the mock's "More actions" dropdown is NOT built | At most 3 secondary actions ever render (`secondaryActions` in `components/TicketActionPanel.vue`); hiding them behind a menu adds a click and contradicts needs-attention-first; three e2e journeys (`ticket-lifecycle`, `ticket-project-roles`, `ticket-detail-operations`) select actions by visible name. Resolves the deferral in the 2026-10-05 slice-1 row |
| 2026-10-06 | Slice 6: contrast convention — `--destructive` is fill-only; destructive text on card/background uses `text-status-rejected` (dark-stepped token); light `--status-rejected` stepped to `0 72% 50%` | No single dark red passes both white-on-it (filled buttons, 6.70:1) and on-dark-card (2.68:1 → 6.01:1 after the swap); the light step (4.56:1 on background) also stops light `--status-rejected` literally equaling light `--destructive`. Guarded by `tests/lib/token-contrast.spec.ts` |
| 2026-10-06 | Slice 6: axe e2e added with zero allowlists — 12 real violations fixed in source (html lang, login title, sidebar/ticket-board contrast, BackButton aria-label, select placeholder labels, ColorPicker label prop, MarkdownEditor $attrs) | Allowlists hide regressions; every violation found had a small source fix. Known one-line follow-up if the design owner wants a dedicated token: `dark:text-ring` reuse on the TicketBoard new-ticket button |
| 2026-10-06 | Slice 6: responsive sweep was objective — throwaway Playwright overflow sweep (17 pages × 4 viewports × light/dark), not a manual pass | Manual sweeps are not repeatable; the script found 2 issues, both fixed (PageHeader actions row @375, TicketHeader long tokens @375); fleet pages swept empty-state only |
| 2026-10-06 | Slice 6: only `ui/separator/` was dead; `form/` + `radio-group/` stay, `setup.spec.ts` component list updated minimally | `form/` and `radio-group/` are live via Nuxt auto-import (no direct import to grep); separator had zero references |
| 2026-10-07 | Ticket page: a Dispatch link next to Edit (DEVELOPER+, project has a fleet repo, ticket open) and a "Fleet runs" card under the header; fleet PR links get a "via fleet" chip | Fleet C9 slice 2 (spec `docs/superpowers/specs/2026-10-06-fleet-c9-ticket-work-products-design.md` §4, D461); built from existing tokens and components (C9-5, no design pass) |
| 2026-10-08 | Header: a notification bell (unread badge, latest-10 dropdown) before the fleet approval badge; ticket page: Watch/Unwatch above the properties card; new pages `/notifications` and `/settings/notifications` | Fleet S4a PR 2 (spec `docs/superpowers/specs/2026-10-08-fleet-s4a-notifications-core-design.md` §5); built from existing tokens and components (Button, PageHeader, FilterBar patterns), no design pass |
| 2026-10-09 | Ticket properties rail: free-text `User ID` assignment input replaced by `AssigneePicker.vue` (200 ms debounce, People/Agents groups, paused tag) selected through `POST /tickets/:ref/assign`; project members panel gains a "Disabled" badge for rows whose `disabled` is true, with the role select and remove button hidden for those rows | US-007 (assignee picker + disabled-member badge) — API already returns `disabled` on `ProjectMember`; the picker reads from the new `GET /projects/:slug/assignees` (US-004) and never offers non-members. The role select and remove button are hidden via the same `member.disabled` flag, not via a separate gate |
| 2026-10-10 | Issue #252: the project roster `/:project/agents` gained a sidebar link in the project Work section (after Labels, `Bot` icon, `nav.agents`), a `project-agents` command palette entry, and its breadcrumb leaf; `default-sidebar.spec.ts` AC9 was tightened to pin the project-scoped `to`, and `tests/pages/agents-standalone.spec.ts` AC5 was repointed from the layout to `pages/agents.vue` (it pinned "no project-scoped agents link", which #252 now requires) | The roster is how an agent gets project access once scoping is on, so admins need to find it. The old AC9 assertion (`source.includes('agents')`) was satisfied vacuously by the global `/agents` link, which is why the gap survived. Reuses `nav.agents` — no new i18n key |
| 2026-10-14 | US-004: project threads use a dedicated list page, a WORK-section link after Agents, a project palette entry, and list/detail breadcrumbs; creation is linked only for fleet workers while the server feature switch is enabled | Threads are a fleet workflow, so their existing API surface is discoverable without moving workflow rules into the web client |
| 2026-10-16 | Project settings gained a fourth tab, Knowledge (`grid-cols-3` to `grid-cols-4`, after Skills), rendering `SettingsKnowledgeCard`; the shell is unchanged | Fleet S5b US-007 (3c-2-D12); built from the existing Tabs, Badge, Button and Textarea primitives and the SettingsProjectCard conventions, no design pass. Mutating controls show for the global ADMIN only (the CommandPalette rule); the API stays the authority |
| 2026-10-31 | Removed the `/:project/fleet/approvals` breadcrumb leaf in `layouts/default.vue` and the two retired fleet inbox redirect pages (`/admin/fleet/approvals`, `/:project/fleet/approvals`); sidebar order is untouched (SLOs before the project block, overview → fleet jobs → analytics, Timeline/Settings after KB) | P3 7c US-007: the pages are deleted, so the leaf would label a 404 and the redirect had no consumer left. Every fleet surface already opens the engine inbox (`/<slug>/approvals`), and the stored notification links that still say `/admin/fleet/approvals` are rewritten by the same feature's data migration (US-013). `fleet.approvals.title` stays in the locale files: its siblings under `fleet.approvals.*` are still rendered by the engine panels and `tests/i18n/fleet-locale-parity.spec.ts` pins it |
| 2026-11-09 | Added the ungated project Flows link immediately after Threads and project flows list/detail breadcrumbs; added `nav.flows` in English and Chinese | US-012 navigation acceptance: reuse the project-scoped inline nav pattern and the existing flow detail title key, without adding layout setup bindings or changing other breadcrumb branches |
| 2026-11-10 | Added the global `/admin/outbox` link after Audit, gated by `outbox.read`, with `nav.outbox` in English and Chinese | US-006 makes dead-letter delivery events discoverable to authorized callers; preserves inline links and admin ordering, and adds no palette entry |
| 2026-11-12 | Slice 10: new `--link` token (`text-link`) for text and icon accents; every bare `text-primary` moved to it, and the TicketBoard `dark:text-ring` workaround is gone. Light `--link` equals `--primary`; dark is `243 80% 74%` | Dark `--primary` must stay dark for white button text (5.0:1), so as text on a dark card it was 3.6:1 (Lighthouse flagged the fleet job links). Same split as the slice-6 destructive/status-rejected rule; `tests/lib/token-contrast.spec.ts` pins link on background/card/muted/accent and forbids bare `text-primary` |
| 2026-11-12 | Slice 10: fleet job states render as an outline Badge with a status-token dot (`lib/fleet-job-state.ts`): queued/assigned/cancelled todo, running/uploading active, completed done, escalated review, failed/crashed rejected | Completed used the indigo fill (read as "active") and Escalated a plain outline, so success, needs-a-human and failure were not distinguishable at a glance. Reuses the ticket chip dot; the label stays, so state is never color alone. The Badge, testid and `data-state` are unchanged for the pinned specs |
| 2026-11-12 | Slice 10: ticket status labels are words (`Created`, `In progress`, `Verify fix`, ...) instead of the enum; e2e `getByText` regexes in `ticket-lifecycle` and `ticket-project-roles` follow | The en/zh values were the raw enum, which the board columns, ticket header and dashboard all showed. `data-testid="board-column-<STATUS>"` keeps the enum for tests |
| 2026-11-12 | Slice 10: `useProjectMemberNames.nameOf` also names the signed-in user | A global admin opens projects without membership, so their own jobs read "Unknown member" and their threads showed a raw user id |
| 2026-11-12 | Slice 10: dashboard activity shows the action code as words (`lib/humanize-code.ts`) with the raw code as the tooltip, not a mono code chip | `TICKET_CREATED` next to `status_changed` read as debug output; the raw code stays one hover away |
| 2026-11-12 | Slice 10: smaller fixes: `AvatarFallback` fills its circle (initials were clipped to 15 px); the browser-notification toggle shows BellRing/BellOff (it was a second identical bell beside the inbox bell); fleet jobs filter selects get aria-labels, and command/runner/state/cost/queued cells do not wrap (cost right-aligned, tabular); thread list date/cost do not wrap; `PageHeader` actions left-align below `sm`; threads list pages use `PageHeader`; held FIX with no reason reads "PR not ready"; `fleet.command.THREAD` translated | Found in the live audit at 1440 and 390 px; fleet jobs Lighthouse accessibility 91 -> 100 |
| 2026-11-13 | Shared UI follow-up US-001: add exact-route project breadcrumb leaves for approvals, approval policies, timeline, memory, code intel and settings; make breadcrumb links `min-h-11` below `sm` | Resolves R2-10 without changing sidebar order or global-page breadcrumbs; follows the existing 44 px narrow-screen control convention |
| 2026-11-13 | Focused unslop polish: retain slate/indigo, system font, shell dimensions and workflows; neutralize dark surfaces and ticket types, soften shared headings, use sentence-case group labels, plain tabular board counts and 1.5px Lucide strokes | User approved the focused audit; color stays meaningful for priority, workflow and fleet data. Unslop by Damir Sokolovsky (https://x.com/heydamir), CC BY 4.0 |
| 2026-11-13 | Unslop U01–U09: explicit Dispatch label/error associations and native placement radios; stack Labels controls below sm; gate invitation submission on a loaded preview; sentence-case section labels, 28px/500 auth headings, muted comment pills, outlined passed work, static approval count and localized knowledge similarity | Fix observed accessibility, mobile and error-state defects while preserving API workflow rules, permission keys, routes, graph layout and established tokens. Populated conditional states checked in both themes; knowledge/registration-open responses were synthetic fixtures. |
| 2026-11-16 | Thread detail puts controls and conversation before the project flow panels; archived threads show a refusal-only composer and no Raise cap; cap prefill and pre-approval hint distinguish per-thread and flow caps | e2e-1121-thread-ux US-002 (F14): reduce the panels ahead of the conversation without redesigning the workspace thread page or changing API refusal rules. |
| 2026-11-30 | Round 3 rulings: R3-9 scoped sidebar groups, R3-10 sidebar project switcher, R3-11 missing entries inside the groups, R3-15 Next step hints from the linked PR state (no auto-transition), R3-16 one merged Activity feed, R3-26 both caps kept and relabeled in one Costs panel (slice 15 order kept), R3-46 project settings tabs, R3-50 full account page (name, sessions, 2FA) | User rulings on the Round 3 "Needs decision" rows; details in the rows of [`AUDIT-2026-11.md`](./AUDIT-2026-11.md) |
| 2026-12-13 | Round 5 keeps all workflow columns until filtered, protects unsent thread drafts with a leave prompt, stacks mobile thread rows and gates SLO navigation on admin.slo.read. | Matches stay visible, drafts stay out of storage and navigation reflects the API grant. |
| 2026-12-13 | Preserve desktop sidebar preference across mobile widths, explain empty ticket actions and show budget guidance for closed sessions. | Users can keep their place and understand the consequences of sending another message. |
| 2026-12-13 | Round 5 review covers direct thread changes, flow creation before navigation and Markdown line breaks. | Cancelling navigation preserves the draft and leaves a successful flow visible in the shared list. |
| 2026-12-13 | Start with a discussion and Auto. Show repository fields only for repository work. | Preserve personal visibility and project permissions across a shared UI. An explicit model stays selected. |
| 2026-12-13 | Lead dispatch with the intended action. Show cost and shell policy, summarize profiles and placement, and let eligible implementations seed a separate schedule. | Preserve server rules, avoid retyping run settings and keep one-time tickets out of recurring jobs. |
| 2026-12-13 | Group linked discussions, runs and PRs under one ticket work action. | Live execution guidance follows the linked work while ticket transitions remain explicit. |
| 2026-12-13 | Show project runs together and filter before pagination. | A single run may belong to multiple contexts. Fetch ticket links only when inspecting it. |
| 2026-12-14 | Share Inbox navigation and preserve separate unread and pending counts. | Reading updates must never settle decisions. Project filtering stays with the approval engine. |
| 2026-12-14 | Bring repository checks and automation to the project list. | Checks spend forge quota and require an explicit action. Keep global grants and credential management in Admin. |
| 2026-12-14 | Group project search by source and show partial results. | KB hybrid ranking, repository relevance, symbol matches and text filters have different semantics. Keep each server order and permission. |
| 2026-12-14 | Promote common workflows and reveal secondary links by route. | Supersedes the ordering of Agents before Threads and Fleet overview before Run history. Keep scoped grants, pinned threads and all direct URLs. |
| 2026-12-18 | Compact the thread chrome when a PROJECT thread grows worktrees. | At 1440x900 the mode panel and a two-row strip pushed the transcript under the sticky composer (live check of #674). Disabled-action reasons stay visible under their buttons (earlier decision, pinned by `button-disabled.spec.ts`); tooltips are added, not swapped in. |
| 2026-12-19 | Mount the thread side spec panel only on a wide (`lg`) screen; keep the sheet's worktree and tab in the page. | #702 W-M2: on a phone the CSS-hidden side panel still read the spec history, and each sheet open reset the panel. Decided after mount (`matchMedia`) so server and client render the same markup; a desktop shows the panel one tick after hydration. |
| 2026-12-24 | Added the project "Mocks" link (`/:project/mocks`) to the project Tools group, after Agents, with `nav.mocks` in English and Chinese | A project's mocks were reachable only from the thread that made them. Keeps inline links and source order; the command palette gets the same entry. |
