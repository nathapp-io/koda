# 31 · Timeline

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Scan chronology, distinguish actors and open the relevant work.

## Evidence and review

The filters explain local calendar days. The captured request converted the chosen boundaries to UTC. A reversed span tested whether filtering and empty feedback remain trustworthy.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/timeline` | [390 px](../browser/31-0-390.png) · [1440 px](../browser/31-0-1440.png) |

[Observations](../browser/31.json) · [Method and limitations](../browser/README.md) · [timeline.vue](../../../../apps/web/pages/%5Bproject%5D/timeline.vue) · [useTimelineEvents.ts](../../../../apps/web/composables/useTimelineEvents.ts)

5 Chromium cases across five widths. The related [timeline-readable.spec.ts](../../../../apps/web/tests/pages/timeline-readable.spec.ts) suite passed 11 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-31.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 31-01 · P2 · A reversed date range looks like an empty timeline

Set From to December 15 and To to December 10. Both inputs remain valid, the client requests a later start than end and the synthetic empty response reads No timeline events yet. The inverted request is observable regardless of server response.

**Retest** — Block reversed ranges before loading. Link a clear error to both controls and retain prior events while correcting. Match the behavior of [Analytics](../24-analytics/AUDIT.md).

## Next session

2026-12-16 · Isolated review recorded. Try populated ticket, agent and decision events including former members and long titles. Verify same-day boundaries, paging and navigation back from an event.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
