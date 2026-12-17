# SPEC: Fix the P3 findings of the 2026-12-16 web UI/UX audit

## Summary

Fix the seven open P3 findings in `docs/ux/audits/MASTER-PLAN.md` in apps/web only. They are the last open findings of the audit's initial pass: the P1 findings shipped in #669 and the P2 findings in #670. Three are names (an editor with English-only tab labels in Chinese, two email fields and the command palette input named only by placeholder text), two are destinations (the empty dashboard's action and the fleet Queued and Running tiles), and two are state (a log download error that outlives its request, account sections that cannot be resumed from the URL).

## Motivation

P3 means minor friction that a user can work around. Each finding below was re-read against main at 1be324ce2 and still reproduces in the source. The finding IDs are the stable IDs of the per-feature `docs/ux/audits/<NN-slug>/AUDIT.md` trackers.

| Story | Findings |
|---|---|
| US-001 | 03-07, 13-02, 26-01 |
| US-002 | 10-01, 21-01 |
| US-003 | 08-08, 39-01 |

## Design

### Approach

**Localized and persistent names (US-001).** `MarkdownEditor.vue` (L101-102) renders the literal strings `Write` and `Preview`; it already calls `useI18n`. They become `t('common.editor.write')` and `t('common.editor.preview')`. The member-add email input in `ProjectMembersPanel.vue` (L301-307) and the invite email input in `ProjectInvitesPanel.vue` (L137-145) are named only by placeholder; the invite placeholder is an example address that names nothing. The invite input already has `id="email"` with no label pointing at it; it is renamed to `invite-email` because the page also renders the member-add form. Each input is wrapped with a native `<label for="…" class="text-sm font-medium">` in a `<div class="flex flex-col gap-1">`, so the label stays above its input inside the existing `flex flex-wrap gap-2` form row; the label is bound by `for` to the input's explicit id (`member-add-email`, `invite-email`), has distinct text, and the input keeps its placeholder, `name` and `data-testid`. The command palette `<input role="combobox">` in `CommandPalette.vue` (L244-255) gains `aria-label` `palette.inputLabel` and `aria-describedby="palette-input-hint"`. The hint is a new `<span id="palette-input-hint" class="sr-only">` next to the input that renders the same `palette.description` or `palette.descriptionNoProject` text as the dialog description. The radix-vue `DialogDescription` is left untouched: overriding its `id` could break the id the dialog primitive assigns and references from `DialogContent`.

**Destinations (US-002).** `EmptyState.vue` renders only its named `action` slot; `pages/index.vue` (L14-20) passes its New Project button as default content, so it is dropped. The button moves into `<template #action>`. A viewer without create access sees `projects.noProjectsReadOnlyHint` as the message instead of `projects.noProjectsHint`, which tells them to create a project they cannot create. The fleet dashboard Queued and Running tiles both link to the combined active list (`SECTION_IDS.active`), which already shows each job's state in its State column. The destination stays combined; the two tiles and the section heading say so: `DashboardTile` gains an optional `hint` i18n key, set to `fleet.dashboard.activeListHint` for `queued` and `running` only, rendered as a secondary line inside the tile link (the key sits directly under `fleet.dashboard`, outside the `fleet.dashboard.tiles` subtree that `tests/i18n/fleet-locale-parity.spec.ts` pins to the four tile ids), and the active section heading `fleet.dashboard.sections.active` ("Active jobs" today) changes to name both states.

**State (US-003).** In `pages/[project]/fleet/jobs/[id]/logs.vue`, `downloadError` is set by a refused session probe (L116) and cleared only at the start of the next attempt (L103). It is cleared whenever the route changes (the existing `watch(() => route.fullPath, ...)` at L240). A page-local counter `downloadAttempt` is incremented by that watcher and at the start of each `onDownload`; `onDownload` captures the value after its own increment, and a rejection is recorded only if `downloadAttempt` still equals the captured value. A stream, filter, search or attempt change therefore all discard a late rejection, because each changes the route. The account page (`pages/settings/account.vue`, L88) initializes `Tabs` to `profile` and keeps no URL state. The `Tabs` `default-value` is replaced by `:model-value` bound to a computed section read from `route.query.section`, validated against the four `accountTabs` values (anything else, missing or repeated reads as `profile`), and `@update:model-value` calls `router.replace({ query })` where `query` is the current `route.query` with `section` set, or with `section` removed for `profile`. The selected tab follows the route. `components/ui/tabs/Tabs.vue` is intentionally unchanged: it declares only `defaultValue` and `class`, so `model-value` and `update:model-value` reach the radix-vue `TabsRoot` by attribute fallthrough, the same way `MarkdownEditor`'s `v-model` already works. Only the section name enters the URL: no form value, code or 2FA setup step.

### Integration

Read-only (verified):
- `apps/web/components/EmptyState.vue`: props `message`, `icon`; renders `<slot name="action" />` only.
- `apps/web/lib/fleet-dashboard.ts` `SECTION_IDS` and `dashboardTiles(counts)`; `DashboardTile` has `id`, `value`, `href`, `tone`.
- `apps/web/components/fleet/dashboard/ActiveRunsTable.vue`: already has a State column (`fleet.dashboard.active.columns.state`).
- `apps/web/lib/fleet-log-download.ts` `startLogDownload(href, { probe, open })`.

### Failure Handling

- 08-08: a probe that rejects after the user changed stream, filter, search or attempt leaves no error on the new view. A probe that rejects while the view is unchanged still shows its message, as today.
- 39-01: an unknown or tampered `section` value never throws and never selects a hidden panel; it reads as `profile` and the URL is left as it is until the user selects a tab.

## Out of Scope

- No API, CLI, runner or `openapi.json` change.
- 21-01: filtering or highlighting the active list by the selected tile is not done; the combined list and its State column are the destination (audit's first option).
- 26-01: focus return to the palette trigger is handled by the existing dialog primitive and is verified manually, not changed. Screen reader announcement of the new name and hint is manual verification.
- Verifying announcements with a physical screen reader, IME, devices and zoom, retesting the findings and updating the audit tracker status rows and counts stay manual steps after the run.

## Stories

### US-001: Localized and persistent control names

No dependencies. Workdir: `apps/web`.

The markdown editor's Write and Preview tabs follow the locale, the two project-membership email fields keep visible distinct labels while filled, and the command palette input has a stable accessible name and scope description.

### US-002: Empty dashboard action and fleet tile destinations

No dependencies. Workdir: `apps/web`.

The empty dashboard shows its New Project action inside the empty panel for a viewer who can create projects and role-appropriate guidance otherwise; the Queued and Running tiles say they lead to the combined active list.

### US-003: Log download error scope and account section in the URL

No dependencies. Workdir: `apps/web`.

A refused log download error belongs to its own request and view, and the selected account section survives reload and a shared link.

### Context Files

Test conventions for every story: new spec files may copy private harness code (mount helpers, `deferred`) from the existing suite they extend; a pending probe that is rejected later needs a `deferred` that also returns `reject`. US-002's new spec uses a local `EmptyState` stub that renders its `action` slot, like `home-dashboard.spec.ts`. component and page tests mount with `mountSfc` (`apps/web/tests/helpers/mount-sfc.ts`). Text assertions compare against the resolved English string, read from `apps/web/i18n/locales/en.json` the way the existing suites do through `enI18n`, unless an AC says "key". `Tabs` is the attribute-forwarding `uiStubs.Tabs` stub from `apps/web/tests/helpers/fleet-harness.ts`: its selected value is the forwarded `model-value` attribute, and "selecting a tab" means invoking its `onUpdate:modelValue` prop.

**US-001**
- `apps/web/components/MarkdownEditor.vue`
- `apps/web/components/ProjectMembersPanel.vue`
- `apps/web/components/ProjectInvitesPanel.vue`
- `apps/web/components/CommandPalette.vue`
- `apps/web/tests/components/markdown-editor-mentions.spec.ts`
- `apps/web/tests/components/ProjectInvitesPanel.spec.ts`
- `apps/web/tests/components/ProjectMembersPanel.spec.ts`
- `apps/web/tests/components/command-palette-scope-hint.spec.ts`

**US-002**
- `apps/web/pages/index.vue`
- `apps/web/components/EmptyState.vue`
- `apps/web/lib/fleet-dashboard.ts`
- `apps/web/components/fleet/dashboard/Tiles.vue`
- `apps/web/components/fleet/dashboard/Overview.vue`
- `apps/web/tests/pages/home-dashboard.spec.ts`
- `apps/web/tests/components/fleet-dashboard-attention.spec.ts`
- `apps/web/tests/components/fleet-dashboard-overview.spec.ts`
- `apps/web/tests/lib/fleet-dashboard.spec.ts`
- `apps/web/tests/pages/project-repos-page.spec.ts`
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts`

**US-003**
- `apps/web/pages/[project]/fleet/jobs/[id]/logs.vue`
- `apps/web/lib/fleet-log-download.ts`
- `apps/web/pages/settings/account.vue`
- `apps/web/tests/pages/fleet-job-logs-page.spec.ts`
- `apps/web/tests/pages/account.spec.ts`
- `apps/web/tests/pages/account-profile.spec.ts`
- `apps/web/tests/pages/account-sessions.spec.ts`
- `apps/web/tests/pages/account-two-factor.spec.ts`

### Creates

**US-001**
- `apps/web/tests/components/control-names-p3.spec.ts`

**US-002**
- `apps/web/tests/components/dashboard-destinations-p3.spec.ts`

**US-003**
- `apps/web/tests/pages/log-download-error-scope.spec.ts`
- `apps/web/tests/pages/account-section-url.spec.ts`

### Modifies

`en.json` and `zh.json` appear under both US-001 and US-002 with disjoint key sets.

**US-001**
- `apps/web/components/MarkdownEditor.vue` — Render the tab triggers with `t('common.editor.write')` and `t('common.editor.preview')`; keep `value="write"` and `value="preview"`.
- `apps/web/components/ProjectMembersPanel.vue` — Give the member-add email input `id="member-add-email"` and wrap it with a native `<label for="member-add-email">` showing `projects.members.addEmailLabel`.
- `apps/web/components/ProjectInvitesPanel.vue` — Change the invite email input id from `email` to `invite-email` and wrap it with a native `<label for="invite-email">` showing `projects.invites.emailLabel`.
- `apps/web/components/CommandPalette.vue` — Add `aria-label` `palette.inputLabel` and `aria-describedby="palette-input-hint"` to the input; add the sr-only `<span id="palette-input-hint">` with the scope description.
- `apps/web/i18n/locales/en.json` — Add `common.editor.write` ("Write"), `common.editor.preview` ("Preview"), `projects.members.addEmailLabel` ("Add an existing user by email"), `projects.invites.emailLabel` ("Invite by email"), `palette.inputLabel` ("Search pages, projects and tickets").
- `apps/web/i18n/locales/zh.json` — Add `common.editor.write` ("编写"), `common.editor.preview` ("预览"), `projects.members.addEmailLabel` ("通过邮箱添加已有用户"), `projects.invites.emailLabel` ("通过邮箱邀请"), `palette.inputLabel` ("搜索页面、项目和工单").

**US-002**
- `apps/web/pages/index.vue` — Move the empty-state New Project button into `<template #action>`; pass `projects.noProjectsReadOnlyHint` as the message when `canCreateProject` is false.
- `apps/web/lib/fleet-dashboard.ts` — Add optional `hint?: string` to `DashboardTile`; set `hint: 'fleet.dashboard.activeListHint'` on the `queued` and `running` tiles.
- `apps/web/components/fleet/dashboard/Tiles.vue` — Render `t(tile.hint)` as a secondary line inside the link when present, with `data-testid="fleet-dashboard-tile-<id>-hint"`.
- `apps/web/tests/pages/home-dashboard.spec.ts` — Register a local `EmptyState` stub (overriding `uiStubs.EmptyState`, following the project repos page test listed in Context Files) that renders `data-stub="empty-state"`, its `message` and its `action` slot, so AC-10 (empty-workspace New Project navigates) keeps passing; AC-11 and AC-12 keep passing. The shared fleet test harness stays unchanged.
- `apps/web/tests/lib/fleet-dashboard.spec.ts` — The `dashboardTiles (D423)` `toEqual` expectation gains `hint` on the `queued` and `running` entries.
- `apps/web/i18n/locales/en.json` — Add `projects.noProjectsReadOnlyHint` ("No projects yet. Ask an administrator to add you to a project."), `fleet.dashboard.activeListHint` ("Listed under Active jobs"); change `fleet.dashboard.sections.active` to "Active jobs (queued and running)".
- `apps/web/i18n/locales/zh.json` — Add `projects.noProjectsReadOnlyHint` ("暂无项目。请联系管理员将你加入项目。"), `fleet.dashboard.activeListHint` ("列于“活动任务”"); change `fleet.dashboard.sections.active` to "活动任务（排队中与运行中）".

**US-003**
- `apps/web/pages/[project]/fleet/jobs/[id]/logs.vue` — Add the `downloadAttempt` counter; increment it and clear `downloadError` in the existing `route.fullPath` watcher, unconditionally and before its `if (job.value)` guard; in `onDownload`, increment and capture it, and set `downloadError` in the catch only when it is unchanged.
- `apps/web/pages/settings/account.vue` — Replace `default-value="profile"` with `:model-value` from validated `route.query.section` and `@update:model-value` calling `router.replace`.
- `apps/web/tests/pages/account.spec.ts` — Its harness `globals` gain `useRoute` (returning a reactive `{ query: {} }`) and `useRouter` (whose `replace` spy assigns the given query to that route); existing assertions keep passing.
- `apps/web/tests/pages/account-profile.spec.ts` — Same `useRoute` and `useRouter` globals; existing assertions keep passing.
- `apps/web/tests/pages/account-sessions.spec.ts` — Same `useRoute` and `useRouter` globals on every `account.vue` mount (`mountAccountPage` and the standalone mount); existing assertions keep passing.
- `apps/web/tests/pages/account-two-factor.spec.ts` — Same `useRoute` and `useRouter` globals on its `account.vue` mount (replacing any existing `useRouter: () => ({})` there); existing assertions keep passing.

### Seams

- US-002 internal: `dashboardTiles` sets `hint`; `Tiles.vue` renders it. The AC mounts the real `Overview` with a snapshot and asserts the hint text on the Queued tile.
- US-003 internal: `onDownload` and the route watcher share `downloadError` and `downloadAttempt`. The ACs fail a probe, change the route and assert the error element is absent.

## Acceptance Criteria

### US-001

1. [unit] `MarkdownEditor` mounted with a `t` that resolves against `zh.json` renders its two tab triggers with the text `编写` and `预览`, and mounted with a `t` that resolves against `en.json` renders `Write` and `Preview`.
2. [unit] `en.json` and `zh.json` both define `common.editor.write`, `common.editor.preview`, `projects.members.addEmailLabel`, `projects.invites.emailLabel` and `palette.inputLabel`, and each zh value differs from its en value.
3. [unit] In `ProjectMembersPanel` with add access, a native `label` element whose text is the `en.json` value of `projects.members.addEmailLabel` has `for="member-add-email"`, and the member-add email input has `id="member-add-email"`.
4. [unit] In `ProjectInvitesPanel` with invite access, a native `label` element whose text is the `en.json` value of `projects.invites.emailLabel` has `for="invite-email"`, and the invite email input has `id="invite-email"` and `name="email"`.
5. [unit] After each email input's `onUpdate:modelValue` is invoked with `someone@example.com` and the component re-renders, its label still has the same text and a `for` equal to that input's `id`.
6. [unit] The `CommandPalette` input with `role="combobox"` has `aria-label` equal to the `en.json` value of `palette.inputLabel` and `aria-describedby="palette-input-hint"`.
7. [unit] The element with `id="palette-input-hint"` renders the `en.json` value of `palette.description` when a project is active and of `palette.descriptionNoProject` otherwise.
8. [unit] After a query is typed into the palette input and an option is active (the input has an `aria-activedescendant`), the element with `id="palette-input-hint"` is still rendered with the same text.

### US-002

1. [unit] The dashboard page with zero projects and create access renders the New Project button inside `[data-stub="empty-state"]`, and invoking its click handler calls `navigateTo('/projects/new')`.
2. [unit] With zero projects and create access, the `EmptyState` `message` is the `en.json` value of `projects.noProjectsHint`.
3. [unit] With zero projects and no create access, the `EmptyState` `message` is the `en.json` value of `projects.noProjectsReadOnlyHint` and no New Project button is rendered anywhere on the page.
4. [unit] `dashboardTiles(counts)` returns `hint: 'fleet.dashboard.activeListHint'` (key) on the `queued` and `running` tiles, and `'hint' in tile` is false for `runners` and `attention`.
5. [unit] `dashboardTiles(counts)` keeps `href` `#fleet-dashboard-active` on the `queued` and `running` tiles.
6. [unit] `Tiles.vue` renders `fleet-dashboard-tile-queued-hint` and `fleet-dashboard-tile-running-hint` inside their tile links with the `en.json` value of `fleet.dashboard.activeListHint`, and renders no hint element for `runners` or `attention`.
7. [unit] `Overview` mounted with a snapshot renders the Queued tile hint and the active section heading with the `en.json` value of `fleet.dashboard.sections.active`.
8. [unit] `en.json` and `zh.json` both define `projects.noProjectsReadOnlyHint` and `fleet.dashboard.activeListHint`; the en `fleet.dashboard.sections.active` contains `queued` and `running` case-insensitively, and the zh value contains `排队中` and `运行中`.

### US-003

1. [unit] On the log page, a Download click whose probe rejects with an API error renders `fleet-log-download-error` with the extracted message.
2. [unit] After that refusal, a route change to another stream removes `fleet-log-download-error`.
3. [unit] A Download click whose probe stays pending, followed by a route change to another stream and then a rejection of that probe, renders no `fleet-log-download-error`.
4. [unit] A Download click whose probe stays pending, followed by a route change that only adds a level filter (same stream and attempt) and then a rejection of that probe, renders no `fleet-log-download-error`.
5. [unit] After a refusal on one stream and a route change, a successful Download on the new stream renders no `fleet-log-download-error` and opens the new stream's href.
6. [unit] The account page mounted with `route.query.section = 'sessions'` passes `model-value` `sessions` to the `Tabs` node.
7. [unit] The account page mounted with `section` `bogus`, with `section` `['password', 'sessions']`, or with no `section` passes `model-value` `profile` to the `Tabs` node and does not throw.
8. [unit] With `route.query` `{ from: 'x' }`, invoking the `Tabs` node's `onUpdate:modelValue` with `password` calls `router.replace` with a query exactly equal to `{ from: 'x', section: 'password' }`, and after the route updates the `Tabs` node receives `model-value` `password`.
9. [unit] With `route.query` `{ from: 'x', section: 'sessions' }`, invoking `onUpdate:modelValue` with `profile` calls `router.replace` with a query exactly equal to `{ from: 'x' }`.
