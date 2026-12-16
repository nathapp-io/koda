# 22 · Budget policies

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Set limits, understand usage and overrides, recover paused jobs.

## Evidence and review

Global and project entry points distinguish editable scope and read-only fleet limits. The dialog names the consequences for running jobs. Escape returns to Add policy.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/fleet/budgets` | [390 px](../browser/22-0-390.png) · [1440 px](../browser/22-0-1440.png) |
| `/pulse/fleet/budgets` | [390 px](../browser/22-1-390.png) · [1440 px](../browser/22-1-1440.png) |

[Observations](../browser/22.json) · [Method and limitations](../browser/README.md) · [budgets.vue](../../../../apps/web/pages/admin/fleet/budgets.vue) · [budgets.vue](../../../../apps/web/pages/%5Bproject%5D/fleet/budgets.vue)

10 Chromium cases across five widths. The related [fleet-budget-edit-dialog.spec.ts](../../../../apps/web/tests/components/fleet-budget-edit-dialog.spec.ts) suite passed 8 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-22.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 22-01 · P2 · Budget amounts and enforcement choices are unnamed

Open Add policy in either scope. Axe reported two unnamed input controls and four unnamed selects per dialog, including the scope selector. The choices can change the fate of running work.

**Retest** — Give each scope, period, threshold and enforcement field a persistent associated label. Read back units and enforcement in the confirmation. Test keyboard-only correction and review.

## Next session

2026-12-16 · Isolated review recorded. Verify hard stop versus warning, inherited limits, cap changes on running jobs and approval-gated resume with a paused job.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
