# 23 · Schedules

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Choose timing and timezone, preview next run, pause and inspect history.

## Evidence and review

The list and detail show the schedule timezone, and detail identifies the next local fire time. Creation and editing open separate dialogs. The edit form explains which properties are fixed. Escape restores the invoking control.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/fleet/schedules` | [390 px](../browser/23-0-390.png) · [1440 px](../browser/23-0-1440.png) |
| `/pulse/fleet/schedules/s1` | [390 px](../browser/23-1-390.png) · [1440 px](../browser/23-1-1440.png) |

[Observations](../browser/23.json) · [Method and limitations](../browser/README.md) · [index.vue](../../../../apps/web/pages/%5Bproject%5D/fleet/schedules/index.vue) · [id route](../../../../apps/web/pages/%5Bproject%5D/fleet/schedules/%5Bid%5D.vue)

10 Chromium cases across five widths. The related [fleet-schedule-edit-dialog.spec.ts](../../../../apps/web/tests/components/fleet-schedule-edit-dialog.spec.ts) suite passed 21 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-23.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 23-01 · P2 · Scheduling controls lose their names and correction context

Axe flagged six inputs and four selects in creation and five inputs and three selects in editing. Submit a blank new schedule. Errors appear for name, repository and cron, yet focus moves to BODY with no aria-invalid controls.

**Retest** — Associate each label, example and error with its field. Move focus to the first invalid field and announce changes to next run with the selected timezone. Verify order and reachability on a small screen.

## Next session

2026-12-16 · Isolated review recorded. Verify valid and invalid cron previews, DST boundaries, missed runs, pause approval, overlapping triggers and the history tab with real job records.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
