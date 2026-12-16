# 45 · Service objectives

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Interpret thresholds, missing observations and breach status.

## Evidence and review

The zero-sample fixture separates no observations from target attainment. The cards include units, query count and target context. The date controls were tested with a reversed reporting window.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/slos` | [390 px](../browser/45-0-390.png) · [1440 px](../browser/45-0-1440.png) |

[Observations](../browser/45.json) · [Method and limitations](../browser/README.md) · [slos.vue](../../../../apps/web/pages/admin/slos.vue)

5 Chromium cases across five widths. The related [admin-slos-units.spec.ts](../../../../apps/web/tests/pages/admin-slos-units.spec.ts) suite passed 3 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-45.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 45-01 · P2 · An impossible reporting window still produces metric cards

Select December 15 through December 10. Both controls stay valid and the view requests the inverted interval. The fixture returns zero samples and the cards display No data. A reviewer cannot tell invalid input from a genuinely quiet period.

**Retest** — Validate date order before fetching. Label the currently displayed window and retain prior values with context until corrected. Reuse the range guidance from [24](../24-analytics/AUDIT.md).

## Next session

2026-12-16 · Isolated review recorded. Compare counts and percentage rounding at threshold boundaries. Check partial observations, no-target metrics and a real breach with contextual guidance.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
