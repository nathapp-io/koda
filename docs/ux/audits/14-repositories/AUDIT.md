# 14 · Repositories

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Add, import and connect repositories, validate reachability, review rules and overrides.

## Evidence and review

Both entry points opened Add repo. Manual entry offered owner or group and name when listing was unavailable. Escape dismissed both dialogs. The global form also requested a project.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/repos` | [390 px](../browser/14-0-390.png) · [1440 px](../browser/14-0-1440.png) |
| `/admin/fleet/repos` | [390 px](../browser/14-1-390.png) · [1440 px](../browser/14-1-1440.png) |

[Observations](../browser/14.json) · [Method and limitations](../browser/README.md) · [repos.vue](../../../../apps/web/pages/%5Bproject%5D/repos.vue) · [repos.vue](../../../../apps/web/pages/admin/fleet/repos.vue)

10 Chromium cases across five widths. The related [add-repo-dialog-picker.spec.ts](../../../../apps/web/tests/components/add-repo-dialog-picker.spec.ts) suite passed 31 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-14.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 14-01 · P2 · Repository fields have visible captions without accessible names

In the Add repo fallback, axe flagged owner and name plus the provider select. The global version also flagged the project select. Blank submission showed format instructions while the browser reported zero aria-invalid controls.

**Retest** — Associate captions and help with each input, mark invalid fields and move focus to the first invalid control. Check selection by keyboard and screen reader across both scopes.

## Next session

2026-12-16 · Isolated review recorded. Verify actual provider listing, import paging, reachability failure, overrides and a refused save with retained values.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
