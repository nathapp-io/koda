# 43 · Audit log

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Filter events, inspect actor and outcome and retain context on return.

## Evidence and review

The audit log offers actor and key filters, local boundaries and Refresh. Dates persist in the URL. Inspecting the actual query revealed an impossible window.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/audit` | [390 px](../browser/43-0-390.png) · [1440 px](../browser/43-0-1440.png) |

[Observations](../browser/43.json) · [Method and limitations](../browser/README.md) · [audit.vue](../../../../apps/web/pages/admin/audit.vue) · [useAuditLog.ts](../../../../apps/web/composables/useAuditLog.ts)

5 Chromium cases across five widths. The related [admin-audit.spec.ts](../../../../apps/web/tests/pages/admin-audit.spec.ts) suite passed 19 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-43.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 43-01 · P2 · An invalid interval can masquerade as no audit activity

Set December 15 as start and December 10 as end. The URL and request retain both values, both inputs remain valid and the page reports no matches on an empty response. This can mislead someone checking a period of activity.

**Retest** — Validate typed and bookmarked dates before querying. Keep the last valid table, focus the erroneous boundary and offer a clear reset. Check the shared pattern from [24](../24-analytics/AUDIT.md).

## Next session

2026-12-16 · Isolated review recorded. Test real actor names, outcome details, paging, expansion and return navigation. Check a restricted administrator and the timezone boundary.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
