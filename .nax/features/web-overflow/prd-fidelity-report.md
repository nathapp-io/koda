# Spec Review — docs/specs/SPEC-web-overflow.md

**Reviewed against** Koda at `3dd7bf15d` on 2026-12-15 with the `native-codex-ds` plan in `prd.json`.

**Phases run** 1 of 9 (--phase 9: phases 1-8 skipped by request)

**Verdict** Ready with one minor addition. No blockers or majors.

## Summary

Phase 9 mapped all 27 spec criteria in order to 27 of 28 PRD criteria. Both stories retain explicit empty dependencies and the apps/web workdir. All 10 context files exist, both new tests appear only as expected files, and all seven exclusions match exactly. No inverted exclusions, conflicting story scopes, upstream files, modification declarations, meta criteria or cleanup stories. Checked all 28 criteria and both interface sections for naming drift. The two forward references are the planned test paths. Both agree with Creates. No new exported symbols.

## Minor finding — US-002 criterion 13

The spec's US-002 acceptance list ends at the populated dashboard check. The planner added a failed GET /home regression. This preserves the existing error branch in `apps/web/pages/index.vue` lines 12–14 and 57. The rejected request test in `apps/web/tests/pages/home-dashboard.spec.ts` lines 142–170 checks the error state. Keep this regression and verify the empty card is absent in that case. No new dashboard behavior is needed. The PRD is unchanged.

## Runtime checks

All mapped criteria retain integration assertions. In EnrollmentTokenDialog.vue lines 94–99, submitting empty labels reaches useFleetRunners.ts lines 56–57 with an empty array. The two handlers at lines 33 and 40 reach writeText(text) at line 115 with the token and command respectively. Line 92 passes origin and token to the two-string enrollCommand signature in fleet-enroll.ts line 5. All three invocation paths are reachable.

The descriptions and criteria preserve the synthetic fixture, both locales, viewport sizes, one-pixel tolerance, separate wrapping and containment checks, full-width values, Copy placement, manual selection and no automatic retry. The measurement mirror and header-account-link survive. The exclusions preserve monospace styling, permissions, focus, close guards and secret handling. The dashboard checks retain collapse, reopen and mobile resize behavior.

## Implementation handoff

For each reproduced overflow, record the first overflowing element, its bounds and the available parent width in the implementation PR. Use only synthetic enrollment values.

## US-001

### contextFiles

- `apps/web/components/fleet/EnrollmentTokenDialog.vue`
- `apps/web/components/ui/dialog/DialogContent.vue`
- `apps/web/lib/fleet-enroll.ts`
- `apps/web/pages/admin/fleet/runners.vue`
- `apps/web/tests/components/fleet-runner-dialogs.spec.ts`

### expectedFiles

- `apps/web/tests/e2e/runner-enrollment-overflow.e2e.spec.ts`

### Criterion mapping

| Spec | Spec criterion | PRD | Fidelity |
|---|---|---|---|
| 1 | [integration] Submitting the empty labels form in `EnrollmentTokenDialog` issues exactly one POST to `/api/fleet/enrollments` with JSON body `{"labels":[]}`. | US-001 #1 | Preserved |
| 2 | [integration] For each result element (token, command, Copy buttons and help text), the element's rendered horizontal range stays inside the visible intersection of `role=dialog` and the viewport. | US-001 #2 | Preserved |
| 3 | [integration] For each value (T in `enrollment-token` and C from `enrollCommand`), the result spans at least two visible lines at each US-001 size. | US-001 #3 | Preserved |
| 4 | [integration] Each value in `EnrollmentTokenDialog` spans the content width of its result group. | US-001 #4 | Preserved |
| 5 | [integration] Each result group's Copy button in `EnrollmentTokenDialog` sits above its value. | US-001 #5 | Preserved |
| 6 | [integration] Keyboard navigation exposes two distinct localized Copy button names identifying the token and command in `EnrollmentTokenDialog`. | US-001 #6 | Preserved |
| 7 | [integration] Activating the token Copy button calls `navigator.clipboard.writeText` once with T. | US-001 #7 | Preserved |
| 8 | [integration] Activating the command Copy button calls `navigator.clipboard.writeText` once with C. | US-001 #8 | Preserved |
| 9 | [integration] With `navigator.clipboard` unavailable or `writeText` rejecting, a Copy attempt shows the translated `fleet.common.copyFailed` toast. | US-001 #9 | Preserved |
| 10 | [integration] After a rejected copy, `navigator.clipboard.writeText` stays at one call until another Copy activation. | US-001 #10 | Preserved |
| 11 | [integration] After either clipboard failure, manual selection of each result in `EnrollmentTokenDialog` yields its complete original value T or C. | US-001 #11 | Preserved |
| 12 | [integration] The `fleet.runners.enrollment.commandHint` paragraph exposes the complete localized hint without truncation. | US-001 #12 | Preserved |
| 13 | [integration] At 844×390 the `common.done` button becomes fully visible by tabbing through the result controls. | US-001 #13 | Preserved |
| 14 | [integration] With T displayed, pressing Escape or clicking the backdrop preserves the current `enrollment-token` result. | US-001 #14 | Preserved |
| 15 | [integration] After Done, reopening `FleetEnrollmentTokenDialog` returns to the initial labels-only state. | US-001 #15 | Preserved |

## US-002

### contextFiles

- `apps/web/layouts/default.vue`
- `apps/web/pages/index.vue`
- `apps/web/components/EmptyState.vue`
- `apps/web/components/PageHeader.vue`
- `apps/web/tests/e2e/consolidated-nav.e2e.spec.ts`

### expectedFiles

- `apps/web/tests/e2e/workspace-dashboard-overflow.e2e.spec.ts`

### Criterion mapping

| Spec | Spec criterion | PRD | Fidelity |
|---|---|---|---|
| 1 | [integration] On the empty dashboard at `/` with the desktop sidebar open, document scroll width stays within the client width at every US-002 desktop size. | US-002 #1 | Preserved |
| 2 | [integration] At each open desktop size, the left edge of `#main` aligns with the right edge of the visible sidebar. | US-002 #2 | Preserved |
| 3 | [integration] On empty home the dashed `EmptyState` card spans the horizontal content box of `#main` at each desktop size. | US-002 #3 | Preserved |
| 4 | [integration] The full translation of `projects.noProjectsHint` renders within the empty card's horizontal bounds. | US-002 #4 | Preserved |
| 5 | [integration] With the long account email, each of the notification control, `header-account-link` and logout button lies fully within the desktop header's visible width. | US-002 #5 | Preserved |
| 6 | [integration] At 1024 pixels, the action group containing `header-account-link` starts at or beyond the right edge of the command palette trigger. | US-002 #6 | Preserved |
| 7 | [integration] Activating `#sidebar-toggle` to collapse the desktop sidebar expands `#main` to the document client width. | US-002 #7 | Preserved |
| 8 | [integration] Reopening the sidebar with `#sidebar-toggle` restores the original empty card bounds at the same viewport. | US-002 #8 | Preserved |
| 9 | [integration] At 390×844 with the drawer closed, the empty dashboard at `/` fits the document client width. | US-002 #9 | Preserved |
| 10 | [integration] At 390×844 opening the drawer leaves `#main` at its closed-drawer horizontal position. | US-002 #10 | Preserved |
| 11 | [integration] Resizing back to desktop after closing the mobile drawer restores the previous desktop sidebar offset of `#main`. | US-002 #11 | Preserved |
| 12 | [integration] On the seeded dashboard with `home-projects` visible, the page at `/` fits the document client width with the sidebar open at each desktop size. | US-002 #12 | Preserved |
