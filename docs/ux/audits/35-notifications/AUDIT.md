# 35 · Notifications

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Use bell and list, mark read, follow deep links and change delivery preferences.

## Evidence and review

Unread sent the unread flag and changed the empty message. Delivery settings distinguish unavailable email from blocked browser notifications. A refused in-app change returned the first checkbox to its previous checked state and showed an error.

| Synthetic entry | Browser captures |
|---|---|
| `/notifications` | [390 px](../browser/35-0-390.png) · [1440 px](../browser/35-0-1440.png) |
| `/settings/notifications` | [390 px](../browser/35-1-390.png) · [1440 px](../browser/35-1-1440.png) |

[Observations](../browser/35.json) · [Method and limitations](../browser/README.md) · [notifications.vue](../../../../apps/web/pages/notifications.vue) · [notifications.vue](../../../../apps/web/pages/settings/notifications.vue) · [useNotificationPreferences.ts](../../../../apps/web/composables/useNotificationPreferences.ts)

10 Chromium cases across five widths. The related [useNotificationPreferences.spec.ts](../../../../apps/web/tests/composables/useNotificationPreferences.spec.ts) suite passed 6 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-35.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

No independent defect established in this sample. Keep the verification work below open.

## Next session

2026-12-16 · Isolated review recorded. Verify bell and list count consistency, read and mark-all actions, deep links, multiple tabs and delayed preference writes. Check unavailable browser permission on an actual device.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
