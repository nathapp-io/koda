# SPEC: Keep runner enrollment and the workspace dashboard within the viewport

## Summary

Bundle [#646](https://github.com/nathapp-io/koda/issues/646) and [#647](https://github.com/nathapp-io/koda/issues/647) in one web change. An administrator can read and copy both enrollment values. A signed-in user can see the full workspace dashboard beside the open sidebar.

## Motivation

The enrollment result is shown once. A clipped token or command is especially costly on plain HTTP where clipboard access may fail. On the empty dashboard, a user with the desktop sidebar open can lose sight of the account controls and the right side of the first-project card.

## Design

### Approach

Use local layout changes in the existing Nuxt pages and components. Reproduce each reported case with Playwright before choosing CSS. If the baseline fits, check the loaded fonts, account length, locale, viewport and sidebar state before widening the scope. Retain the regression coverage even if a reported case already fits.

**Enrollment, option A.** Use two stacked groups. Each group has a label and a Copy button on the row above its selectable value. Retain the existing monospace styling. Allow long unbroken strings to wrap visually anywhere. A read-only multiline control is one option for preserving token selection. Keep the command as a single logical line. Constrain grid tracks and their children locally. On short screens let the dialog scroll vertically to Done. Preserve visible focus and existing theme tokens.

**Dashboard.** Measure the shell and the page separately. The desktop sidebar occupies space on the left. Size the content to the remaining width, accounting for that offset once. Let optional email text truncate before action controls collide. Below the desktop breakpoint the drawer overlays the page. Keep its existing focus and dismissal behavior. Avoid masking layout errors with clipping.

### Failure handling

If clipboard access is unavailable or denied, retain the localized failure toast and selectable text. Use synthetic values for all browser tests and evidence.

### Integration

Baseline `3dd7bf15d`. Paths below are repository-relative.

- At `/admin/fleet/runners`, the existing enrollment action opens `FleetEnrollmentTokenDialog`. Its result branch uses `created.token` and the computed command from `enrollCommand(window.location.origin, created.value.token)`. The current `copy`, `guardClose` and `onOpenChange` handlers cover clipboard feedback and the one-time lifecycle. The token already exposes `enrollment-token`. Each existing Copy button can derive its accessible name from its corresponding field label.
- At `/`, `pages/index.vue` reads `HomeSnapshot` through `useAsyncData('home', ...)`. Zero projects selects `EmptyState` with `projects.noProjectsHint`. The shared layout already sets `min-w-0` and conditionally applies `lg:ml-56` beside a fixed `w-56` sidebar. Inspect the header groups and `#main` before changing this layout. Keep changes to the smallest affected container. Preserve the existing permission gate on the page header's create action.
- The Playwright setup in `apps/web/tests/e2e/consolidated-nav.e2e.spec.ts` demonstrates `webLogin`, `waitForHydration` and `createUser`. The empty home fixture is a unique user without project memberships in the isolated E2E environment. Use an email with a 50-character ASCII local part. Verify the empty hint is present before measuring. Use the seeded administrator for populated home and enrollment.
- Intercept the browser POST to `**/api/fleet/enrollments` before submitting empty labels. Fulfill it with HTTP 201 and the normal `{ ret: 0, data: ... }` envelope using the `FleetEnrollmentCreated` fixture shape from the dialog tests. Set token T to `ke_` followed by 192 ASCII x characters. Expected command C is `koda-runner enroll --server <origin> --token <T>` with the page origin and T substituted literally. Use a clipboard spy.

### Browser measurements

Run both locales (English and Chinese) after hydration and font readiness. Use CSS pixels with one pixel of rounding tolerance. For US-001 use 390×844, 844×390 and 1280×800. For US-002 use desktop widths 1024, 1280 and 1440 at height 900, then resize to 390×844 and back. Measure the document against `document.documentElement.clientWidth`. Check full horizontal bounds, including both edges, rather than accepting a partly visible element. Suggested measurement techniques follow. Check text overflow using scroll width versus client width. For text nodes measure the client rectangles of a DOM Range. For a multiline control use its live value in a measurement mirror with the same font, wrapping and inner width, comparing the line height with the control's usable height. The dashboard card's available width is the content box of `#main`, excluding horizontal padding.

## Out of Scope

- Exclude changes to enrollment APIs, token generation, lifetime, permissions and the runner command format.
- Exclude global clipping rules, changes to the shared dialog primitive and unrelated page redesigns.
- Exclude changes to dashboard data, project creation behavior and navigation structure.
- Exclude recording real tokens or commands in logs, snapshots or other evidence.
- Exclude changes to submission errors, in-flight close guards, theme tokens, monospace value styling, visible focus styling and visible Copy / Copied wording.
- Exclude changes to drawer focus, dismissal rules and the dashboard create permission gate.
- Exclude real enrollment, new dependencies and changes to Nax or the runner.

## Stories

1. **US-001: Read and copy wrapped enrollment values (#646)** — `Workdir: apps/web` — No dependencies.
2. **US-002: Fit the workspace dashboard beside the sidebar (#647)** — `Workdir: apps/web` — No dependencies.

### Context Files

**US-001**

- `apps/web/components/fleet/EnrollmentTokenDialog.vue`
- `apps/web/components/ui/dialog/DialogContent.vue`
- `apps/web/lib/fleet-enroll.ts`
- `apps/web/pages/admin/fleet/runners.vue`
- `apps/web/tests/components/fleet-runner-dialogs.spec.ts`

**US-002**

- `apps/web/layouts/default.vue`
- `apps/web/pages/index.vue`
- `apps/web/components/EmptyState.vue`
- `apps/web/components/PageHeader.vue`
- `apps/web/tests/e2e/consolidated-nav.e2e.spec.ts`

### Creates

**US-001**

- `apps/web/tests/e2e/runner-enrollment-overflow.e2e.spec.ts`

**US-002**

- `apps/web/tests/e2e/workspace-dashboard-overflow.e2e.spec.ts`

## Acceptance Criteria

### US-001

- [integration] Submitting the empty labels form in `EnrollmentTokenDialog` issues exactly one POST to `/api/fleet/enrollments` with JSON body `{"labels":[]}`.
- [integration] For each result element (token, command, Copy buttons and help text), the element's rendered horizontal range stays inside the visible intersection of `role=dialog` and the viewport.
- [integration] For each value (T in `enrollment-token` and C from `enrollCommand`), the result spans at least two visible lines at each US-001 size.
- [integration] Each value in `EnrollmentTokenDialog` spans the content width of its result group.
- [integration] Each result group's Copy button in `EnrollmentTokenDialog` sits above its value.
- [integration] Keyboard navigation exposes two distinct localized Copy button names identifying the token and command in `EnrollmentTokenDialog`.
- [integration] Activating the token Copy button calls `navigator.clipboard.writeText` once with T.
- [integration] Activating the command Copy button calls `navigator.clipboard.writeText` once with C.
- [integration] With `navigator.clipboard` unavailable or `writeText` rejecting, a Copy attempt shows the translated `fleet.common.copyFailed` toast.
- [integration] After a rejected copy, `navigator.clipboard.writeText` stays at one call until another Copy activation.
- [integration] After either clipboard failure, manual selection of each result in `EnrollmentTokenDialog` yields its complete original value T or C.
- [integration] The `fleet.runners.enrollment.commandHint` paragraph exposes the complete localized hint without truncation.
- [integration] At 844×390 the `common.done` button becomes fully visible by tabbing through the result controls.
- [integration] With T displayed, pressing Escape or clicking the backdrop preserves the current `enrollment-token` result.
- [integration] After Done, reopening `FleetEnrollmentTokenDialog` returns to the initial labels-only state.

### US-002

- [integration] On the empty dashboard at `/` with the desktop sidebar open, document scroll width stays within the client width at every US-002 desktop size.
- [integration] At each open desktop size, the left edge of `#main` aligns with the right edge of the visible sidebar.
- [integration] On empty home the dashed `EmptyState` card spans the horizontal content box of `#main` at each desktop size.
- [integration] The full translation of `projects.noProjectsHint` renders within the empty card's horizontal bounds.
- [integration] With the long account email, each of the notification control, `header-account-link` and logout button lies fully within the desktop header's visible width.
- [integration] At 1024 pixels, the action group containing `header-account-link` starts at or beyond the right edge of the command palette trigger.
- [integration] Activating `#sidebar-toggle` to collapse the desktop sidebar expands `#main` to the document client width.
- [integration] Reopening the sidebar with `#sidebar-toggle` restores the original empty card bounds at the same viewport.
- [integration] At 390×844 with the drawer closed, the empty dashboard at `/` fits the document client width.
- [integration] At 390×844 opening the drawer leaves `#main` at its closed-drawer horizontal position.
- [integration] Resizing back to desktop after closing the mobile drawer restores the previous desktop sidebar offset of `#main`.
- [integration] On the seeded dashboard with `home-projects` visible, the page at `/` fits the document client width with the sidebar open at each desktop size.
