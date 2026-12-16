# 20 · Fleet credentials

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Identify credential scope, change bindings and recover from invalid configuration.

## Evidence and review

The credentials route is a compatibility redirect. It leads to Model access, where Stored keys updates the URL and displays the vault prerequisite. Track the empty Profiles issue in [17](../17-models/AUDIT.md) and provider forms in [18](../18-provider-keys/AUDIT.md).

| Synthetic entry | Browser captures |
|---|---|
| `/admin/fleet/credentials` | [390 px](../browser/20-0-390.png) · [1440 px](../browser/20-0-1440.png) |

[Observations](../browser/20.json) · [Method and limitations](../browser/README.md) · [credentials.vue](../../../../apps/web/pages/admin/fleet/credentials.vue) · [model-access.vue](../../../../apps/web/pages/admin/fleet/model-access.vue)

5 Chromium cases across five widths. The related [admin-fleet-model-access-redirects.spec.ts](../../../../apps/web/tests/pages/admin-fleet-model-access-redirects.spec.ts) suite passed 2 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-20.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

No independent defect established in this sample. Keep the verification work below open.

## Next session

2026-12-16 · Isolated review recorded. Confirm whether the original binding workflow still exists with a populated fleet. Test the admin and project boundaries, unreadable vaults and legacy bookmarks before retiring or merging this row.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
