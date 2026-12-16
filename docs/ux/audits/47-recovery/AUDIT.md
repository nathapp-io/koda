# 47 · Application recovery

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Exercise error.vue, permission loss, session expiry, offline recovery, not found and unsaved navigation.

## Evidence and review

An unavailable session on /pulse/search?q=restore produced an outage message with Retry. The fixture restored service only after activation. The app checked the session again and reached the original search with its query. A separate unknown route led to the dashboard through Go to home.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/search?q=restore` | [390 px](../browser/47-0-390.png) · [1440 px](../browser/47-0-1440.png) |
| `/missing/page/route` | [390 px](../browser/47-1-390.png) · [1440 px](../browser/47-1-1440.png) |

[Observations](../browser/47.json) · [Method and limitations](../browser/README.md) · [error.vue](../../../../apps/web/error.vue) · [AppErrorPage.vue](../../../../apps/web/components/AppErrorPage.vue) · [auth.global.ts](../../../../apps/web/middleware/auth.global.ts)

10 Chromium cases across five widths. The related [app-error-page.spec.ts](../../../../apps/web/tests/components/app-error-page.spec.ts) suite passed 15 tests in the full web run. Browser observations and existing regression tests cover different states.

## Findings and acceptance tests

No independent defect established in this sample. Keep the verification work below open.

## Next session

2026-12-16 · Isolated review recorded. Test real SSR, a fragment-bearing link, expired sessions, offline and online transitions, a revoked grant and unsaved navigation. Cross-check [15](../15-repo-config/AUDIT.md) before approving data-loss recovery.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
