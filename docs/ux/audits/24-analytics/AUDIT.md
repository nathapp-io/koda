# 24 · Analytics

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Compare date ranges, units, empty charts, totals and accessible alternatives.

## Evidence and review

Admin and project analytics distinguish zero jobs from absent medians and cache share. Custom dates label the end as inclusive. Applying December 15 through December 10 exposes a clear ordering error and the 366-day limit. Use this feedback as a reference for [31](../31-timeline/AUDIT.md), [43](../43-audit-log/AUDIT.md) and [45](../45-objectives/AUDIT.md).

| Synthetic entry | Browser captures |
|---|---|
| `/admin/fleet/analytics` | [390 px](../browser/24-0-390.png) · [1440 px](../browser/24-0-1440.png) |
| `/pulse/fleet/analytics` | [390 px](../browser/24-1-390.png) · [1440 px](../browser/24-1-1440.png) |

[Observations](../browser/24.json) · [Method and limitations](../browser/README.md) · [RangePicker.vue](../../../../apps/web/components/fleet/analytics/RangePicker.vue) · [ChartDataTable.vue](../../../../apps/web/components/fleet/analytics/ChartDataTable.vue)

10 Chromium cases across five widths. The related [fleet-analytics-range.spec.ts](../../../../apps/web/tests/lib/fleet-analytics-range.spec.ts) suite passed 8 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-24.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

No independent defect established in this sample. Keep the verification work below open.

## Next session

2026-12-16 · Isolated review recorded. Run a nonempty custom window with multiple groups. Compare plotted values to the table, validate currency and token units, then verify table access without a pointer and independent retry on a failed panel.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
