# 10 · Dashboard

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Handle empty workspace, find urgent work, return to project and check redirect.

## Evidence and review

Both the workspace root and the legacy projects URL land on the dashboard. In an empty response, the header action reached the setup wizard. The invitation to create a project is prominent within the empty panel.

| Synthetic entry | Browser captures |
|---|---|
| `/` | [390 px](../browser/10-0-390.png) · [1440 px](../browser/10-0-1440.png) |
| `/projects` | [390 px](../browser/10-1-390.png) · [1440 px](../browser/10-1-1440.png) |

[Observations](../browser/10.json) · [Method and limitations](../browser/README.md) · [index.vue](../../../../apps/web/pages/index.vue) · [index.vue](../../../../apps/web/pages/projects/index.vue) · [EmptyState.vue](../../../../apps/web/components/EmptyState.vue)

10 Chromium cases across five widths. The related [home-dashboard.spec.ts](../../../../apps/web/tests/pages/home-dashboard.spec.ts) suite passed 7 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-10.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 10-01 · P3 · The empty dashboard drops its local action

The dashboard passes a second New Project button as default content. EmptyState renders only the named action slot. The empty panel therefore gives an instruction while the only working action is up in the header.

**Retest** — Supply the intended action slot or make the hint point to the header. A user with create access should have an obvious path from the empty message. A read-only user should see guidance appropriate to their role.

## Next session

2026-12-16 · Isolated review recorded. Check urgent rows, inaccessible projects, overdue counts and return navigation with populated and read-only accounts.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
