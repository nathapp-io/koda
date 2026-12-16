# 25 · Project search

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Search, refine, handle no matches, navigate results and restore query.

## Evidence and review

A project deep link initialized the query. Enter changed the URL to restoreSession and requested all five sources. Filtering to Tickets showed PULSE-42 with a localized status. The source counts remained visible.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/search?q=restore` | [390 px](../browser/25-0-390.png) · [1440 px](../browser/25-0-1440.png) |

[Observations](../browser/25.json) · [Method and limitations](../browser/README.md) · [search.vue](../../../../apps/web/pages/%5Bproject%5D/search.vue) · [useProjectSearch.ts](../../../../apps/web/composables/useProjectSearch.ts)

5 Chromium cases across five widths. The related [useProjectSearch.spec.ts](../../../../apps/web/tests/composables/useProjectSearch.spec.ts) suite passed 7 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-25.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 25-01 · P2 · A shared search link loses the selected source

Select Tickets after searching. The URL remains ?q=restoreSession. Source selection is local, and the query watcher clears it. Reloading or sharing a narrowed search can expose a much larger list than the operator was reviewing.

**Retest** — Represent a valid source in navigation state alongside the query. Restore it on reload and Back. If access changes, return to available sources and explain the change.

## Next session

2026-12-16 · Isolated review recorded. Check real result navigation and Back with mixed source permissions, a denied source, slow results and a deleted destination.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
