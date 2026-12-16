# 21 · Fleet overview

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Compare capacity, availability and drill into affected jobs across scopes.

## Evidence and review

Global and project views describe the scope and refresh cadence. Zero counts coexist with explicit no-job and no-runner states. Recorded tile destinations point to attention, active jobs and runners. Analytics links use the correct global or project path.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/fleet` | [390 px](../browser/21-0-390.png) · [1440 px](../browser/21-0-1440.png) |
| `/pulse/fleet/overview` | [390 px](../browser/21-1-390.png) · [1440 px](../browser/21-1-1440.png) |

[Observations](../browser/21.json) · [Method and limitations](../browser/README.md) · [Overview.vue](../../../../apps/web/components/fleet/dashboard/Overview.vue) · [Tiles.vue](../../../../apps/web/components/fleet/dashboard/Tiles.vue)

10 Chromium cases across five widths. The related [fleet-dashboard-pages.spec.ts](../../../../apps/web/tests/pages/fleet-dashboard-pages.spec.ts) suite passed 11 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-21.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 21-01 · P3 · Queued and Running lead to the same undifferentiated destination

Both tiles link to #fleet-dashboard-active in both scopes. A person selecting a specific count gets no state in the target URL. The extra scanning effort with many jobs is a reviewer risk.

**Retest** — Clarify that the destination is the combined active list or highlight the selected state. With a mixed list, verify focus and visible context after following each tile.

## Next session

2026-12-16 · Isolated review recorded. Run with mixed queued and running jobs, a delayed poll, a failed poll and a restricted project. Confirm that the attention links identify the affected work.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
