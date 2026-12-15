# Agent Instructions

This file is auto-generated from `.nax/context.md`.
DO NOT EDIT MANUALLY — run `nax generate` to regenerate.

These instructions apply to all AI coding agents in this project.

---

## Project Metadata

> Auto-injected by `nax generate`

**Project:** `@nathapp/koda-web`

**Language:** TypeScript

**Key dependencies:** @nuxtjs/color-mode, @nuxtjs/i18n, @nuxtjs/tailwindcss, @unovis/vue, @vee-validate/zod, lucide-vue-next, nuxt, radix-vue, shadcn-nuxt, vue

**Commands:** test: `npx turbo test test:tooling` | lint: `bunx turbo lint` | typecheck: `bunx turbo type-check`

---
# Koda Web Context

This is the app-specific source-of-truth context for `apps/web`.

## Role In The Monorepo

`apps/web` is the human-facing Nuxt 4 client for Koda.

It should:
- provide the main interactive UI for projects, tickets, agents, labels, and KB workflows
- rely on the API for business logic and persistence
- keep SSR, auth, and i18n behavior coherent across pages
- use Nuxt-native composables and proxying for API integration

It should not:
- duplicate backend workflow logic in components
- introduce a generated web API client unless the architecture decision changes

## Stack

- Nuxt 4 SSR (4.6.2+); retain the existing root-level pages/components/composables layout
- Tailwind CSS
- Shadcn-nuxt components in `components/ui/`
- `@nuxtjs/i18n`
- `@nuxtjs/color-mode`
- `vee-validate` + `zod`
- Jest and Playwright

## Architecture

Key files:
- `apps/web/nuxt.config.ts`: modules, route proxying, runtime config, i18n
- `apps/web/composables/useApi.ts`: API wrapper and JSON-envelope unwrapping
- `apps/web/composables/useAuth.ts`: cookie-based auth session handling
- `middleware/auth.global.ts`: route protection and auth hydration
- `pages/`: route entrypoints
- `components/`: reusable UI and workflow components

Current route areas:
- `/login`
- `/register`
- `/projects`
- `/agents`
- `/:project`
- `/:project/agents`
- `/:project/kb`
- `/:project/labels`
- `/:project/tickets/:ref`
- `/:project/fleet/jobs/:id/logs` (fleet run-log viewer, S2a: entries pages, live `fleet_log` events, filters in the URL)
- `/:project/fleet/analytics` and `/admin/fleet/analytics` (fleet cost and quality analytics, S2b: window and group in the URL, one panel per query, no polling)

## API Access Pattern

Current-state note based on code:
- the web app intentionally uses hand-written Nuxt composables for API access
- there is no `apps/web/generated/` directory by design
- the generated web client was dropped because Nuxt provides a better fit for SSR, cookie auth, and proxied API access in this app

Networking pattern:
- browser code uses relative `/api` paths
- Nuxt proxies `/api/**` to the configured API host
- SSR uses `apiInternalUrl` from runtime config to reach the API safely
- auth token is stored in the `koda_token` cookie

## UI Structure

Main folders:
- `pages/` for route-level screens
- `components/` for shared application components
- `components/ui/` for local shadcn-derived primitives
- `composables/` for API, auth, and toast behavior
- `layouts/` for page shells
- `tests/` for unit/component/page coverage

Run logs and other runner- or agent-written text render through `{{ }}` interpolation only, never `v-html`: a log line is untrusted text. The one exception is thread assistant message content (fleet S5a B4-D1): it renders through `renderThreadMarkdown` (`lib/thread-markdown.ts`), which runs `renderMarkdownOrEscape` and then removes every `img` element — so agent-steered text cannot make the browser fetch a URL. The second exception is ticket comment bodies (a comment can be agent-written, via MCP or fleet): `CommentThread.vue` renders them through `renderMarkdownWithoutImages` (`lib/markdown.ts`), which sanitizes, removes every `img` element, then sanitizes again (a regex strip over serialized HTML can re-open an attribute, so the second pass is required). Every other runner- or agent-written string in threads (user messages, `errorReason`, tool `name` / `input` / `preview`, question text, `session.reason`) stays interpolation-only.

Confirmations (e2e-1121): never call the native `confirm()` (`window.confirm`, `globalThis.confirm` or the bare global); `apps/web/.eslintrc.cjs` bans all three outside `*.spec.ts`. Ask through `useConfirm().confirm({ title, body?, confirmLabel?, destructive? })` (`composables/useConfirm.ts`), which resolves `true`/`false` and is rendered by the single `ConfirmDialogHost` mounted in `app.vue`. Call it from event handlers only (client-only, one dialog per tab: a new call resolves the pending one `false`). Copy convention: the existing confirm key is the title, a new `<key>Body` key carries the explanation, and `confirmLabel` reuses the button that opened the dialog. A leave guard awaits it inside an async `onBeforeRouteLeave` (see `pages/[project]/fleet/repos/[id]/config.vue`).

New-thread agent readiness (e2e-1121): both new-thread pages show one `AgentReadinessNotice` per not-ready ACP agent, with the probe's reason and time (`AgentChoice.probe`, from the runner offer's `lastError` / `checkedAt`). Its Re-check button (`useAgentRecheck`) posts `/fleet/runners/:id/reprobe` for each runner the probe names (approval-gated `fleet.runner.update`; 200 when done, 202 when it waits on approval), then re-reads the runner list every 10 s, up to 12 times, until `checkedAt` changes or the agent becomes available. A kept offer (still selectable while `lastError` is set) is the runner's last-good memory, not a stale cache bug.

## i18n Rules

Web i18n uses locale JSON files under `apps/web/i18n/locales/`.

Rules:
- all user-facing UI text should use i18n keys
- update both `en.json` and `zh.json`
- do not assume API and web keys are shared

## Testing Rules

- component/page logic should have Jest coverage where practical
- end-to-end journeys belong in Playwright
- keep SSR and auth-sensitive behavior in mind when changing routing or composables
- nax acceptance: one generated file per feature, `apps/web/.nax/features/<feature>/.nax-acceptance.test.ts`, holds every story's ACs as `it('AC-<n>: ...')`. The web jest config ignores `.nax/`, so `bun run test` never runs it. nax runs it with bun's test runner; run it from `apps/web` the same way: `bun test .nax/features/<feature>/.nax-acceptance.test.ts --timeout=60000 -t "AC-<a>:|AC-<b>:"`, filtered to your story's AC ids (listed per `storyId` in the repo-root `.nax/features/<feature>/acceptance-refined.json`). Keep the trailing colon so `AC-1` does not also match `AC-10`. Never copy the file into `tests/`, never edit it, and never change the jest `testPathIgnorePatterns` to run it.

Useful scripts:
- `bun run test`
- `bun run test:e2e`
- `bun run type-check`
- `bun run build`

## Password journeys (e2e)

- The `/forgot-password`, `/reset-password/[token]` and `/settings/account` journeys live in
  `tests/e2e/{forgot-password,reset-password,account-password}.e2e.spec.ts`; the helpers are in
  `tests/e2e/fixtures/password-journeys.ts`.
- The reset tokens and the pre-used refresh token come from the API's e2e seed: it writes them to
  `$E2E_AUTH_FIXTURE_FILE` (the Playwright config points it at a file under the OS temp directory)
  and `readAuthFixture()` reads them back. A journey cannot build them for itself — the reset
  request route writes no token while email is unconfigured, and only the sha256 of a token is stored.
- One account per token: a confirmation spends its token and discards the account's other
  outstanding links, so a shared account would let one journey change the answer another one sees.
- Never change the seeded admin's password in a journey: every spec logs in as `E2E_ADMIN` and the
  e2e database is reset only at the start of a run.
- The `zh` assertions set the `koda_locale` cookie: with the `no_prefix` strategy the i18n module
  reads that cookie while it renders on the server.

## Fleet analytics (S2b)

- Pure logic lives in `lib/fleet-analytics-{types,format,range,chart}.ts`; composables `useFleetAnalytics`,
  `useAnalyticsPanel`, `useRefetchOnVisible`; components in `components/fleet/analytics/` plus
  `components/fleet/JobAnalytics.vue` (the job page section).
- Money arrives as 4-place strings: show it with `usd()` and never sum or re-round it in the browser (A7).
- Charts are `@unovis/vue` in `*.client.vue` wrappers only; Jest cannot mount them, so pages are tested with chart
  stubs. Tooltip HTML goes through `crosshairHtml`/`rateHtml`, which escape every label (keys come from bundles).
- Colors are `--chart-1`..`--chart-8` and `--chart-other` (globals.css, light and dark); `assignSlots` keeps a key's
  color across refetches.

## Fleet overview (S2b (c))

- `/admin/fleet` (global admin) and `/:project/fleet/overview` (members) both render `FleetDashboardOverview` from
  `components/fleet/dashboard/`; data comes from `useFleetDashboard(scope)` (10 s poll while visible, 1 s clock, a
  failed poll keeps the last snapshot, a 403 stops polling). No SSE.
- The API sends attention items as structured fields, never prose: word them in `lib/fleet-dashboard.ts`
  (`attentionMessage` -> i18n keys + params, `renderText`). A new API enum value needs its key under
  `fleet.dashboard` and its pin in `tests/i18n/fleet-locale-parity.spec.ts`.
- Ages are measured on the server clock (`serverNow`: `generatedAt` + client time since arrival), never by comparing
  the browser clock with server time.
- The project scope never shows credential chips, versions or runner links (B5); the API already nulls them.
- `/admin/fleet/credentials` (S3) renders `components/fleet/credentials/` from `useFleetCredentialBoard` (load on
  mount + Refresh, no polling). Board logic is pure in `lib/fleet-credential-board.ts`; a new cell state needs its key
  under `fleet.credentials.state` and its pin in `tests/i18n/fleet-locale-parity.spec.ts`.

## Fleet story graph (S2b (j))

- The job page renders `components/fleet/story-graph/FleetJobPipeline.vue`: heading, Graph | List toggle, the RUN
  stage strip (`PipelineStrip`), and either `StoryGraph` or the list (`FleetJobStories`). It re-renders from the
  job DTO the page reloads on `fleet_job` live events; it has no stream or timer of its own.
- All logic is pure in `lib/fleet-story-graph.ts` (`layoutStoryGraph`, `edgePaths`, `neighbourhood`,
  `pipelineStages`) and `lib/fleet-story-view.ts` (view persistence, `koda.fleet.storyView`). Keep class names in
  the `.vue` files: Tailwind does not scan `lib/`.
- Edges are measured from DOM boxes after mount (`ResizeObserver`), so Jest mount tests and SSR see nodes only;
  assert edges in E2E (`tests/e2e/fleet-story-graph.e2e.spec.ts`).
- Raw nax values (story statuses, `postRun` stage strings) show through `codeLabel` or as raw text; a new known
  stage state needs its key under `fleet.jobs.detail.pipeline.state` and its pin in
  `tests/i18n/fleet-locale-parity.spec.ts`.

## Fleet on tickets (C9)

- The ticket page renders `components/TicketFleetRuns.vue` under `TicketHeader`: it loads
  `GET /projects/:slug/tickets/:ref/fleet-jobs` itself and follows its own live events (this ticket, its jobs,
  any `QUEUED` job, resync). It is hidden when empty and never toasts a failed load. Unlink emits `changed`, and the
  page reloads its links (the fleet PR link goes with the job).
- Fleet PR links are ordinary `pr` ticket links with `source = 'fleet'` and a `jobId`; `TicketProperties` marks them
  "via fleet". The ticket page reloads links on every ticket live event, because the server announces new fleet
  PR links as `TICKET_UPDATED`.
- Pure logic lives in `lib/fleet-ticket-links.ts` (ref rules, the D461 feature slug, `?tickets=` parsing, picker
  matching, row reason and PR state). The dispatch form's tickets field is `components/fleet/TicketPicker.vue`.
- `FleetJobDto.tickets` is filled on single-job responses (detail, dispatch, cancel, requeue) and null on lists.

## UX redesign (in progress)

A multi-slice UX redesign of this app is planned and tracked in `docs/ux/redesign/MASTER-PLAN.md`. Read it before
changing layout, navigation, tokens or the ticket board, and update its Status table and Decisions log in the same PR.

- `layouts/default.vue` is pinned by `tests/layouts/*`: keep nav links inline in the template and keep the source order
  (SLOs before the project block; Timeline and Settings after KB). Project links are shown first with CSS `order-first`.
- `components/CommandPalette.vue` is the Cmd/Ctrl+K palette; new top-level destinations should be added there too.
- Colors come from the HSL tokens in `assets/css/globals.css` (including `status-*` and `priority-*`), never raw hex in components.
- Ticket chip styling (status/priority dots, type tints, card stripe) lives in `lib/ticket-chips.ts`;
  import it instead of copying chip class maps. `components/FilterBar.vue` is the shared filter-row
  grid. Pattern docs: `docs/ux/component-patterns.md`, `docs/ux/design-tokens.md`.

## Notifications (S4a)

- Header `components/NotificationBell.vue` (every signed-in page) reads `useNotifications()` (tab-shared
  `useState`), refreshed by `useUserEvents()`: one EventSource to `/api/me/events` per tab (shared hub,
  `server/api/me/events.get.ts`) plus a 60 s visible-tab poll backstop. Pages `/notifications` and
  `/settings/notifications`; `components/TicketWatchButton.vue` on ticket detail.
- Notification copy comes from `notifications.kinds.<kind>` with the row's `params`; an unknown kind falls back to the
  API `title`. A new kind needs both locales (pinned by `tests/i18n/notifications-locale-parity.spec.ts`).
- Every page holds a live stream open: E2E must never wait for `networkidle`; use `waitForHydration`.
- E2E sets `THROTTLE_LIMIT=1000` for the API (`playwright.config.ts`): every spec shares one client IP and the bell adds
  two reads per page load, which pushes a full run past the production 100/min default.
- @mentions: `MarkdownEditor` takes `mention-slug`; `@` opens a member picker that inserts
  `@[Name](user:<id>)` (grammar shared with `apps/api/src/notifications/mentions.ts` — keep the two regexes
  identical; the label is bounded to 1-100 chars without `[ ] @` or newline so matching stays linear). Comment bodies go through `withMentionChips` and then
  `renderMarkdownWithoutImages` (`.markdown-body` class); the ticket description goes through `withMentionChips` and then
  `renderMarkdownOrEscape`. The sanitizer keeps `class` only for `code.language-*` and `span.mention-chip`.
