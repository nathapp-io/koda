# 44 · Outbox

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Identify failed delivery, inspect details and check recovery feedback.

## Evidence and review

The dead-event row displays event type, ID, attempt count and last error. A synthetic Retry returned an approval request, and the temporary message correctly distinguished submission from delivery.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/outbox` | [390 px](../browser/44-0-390.png) · [1440 px](../browser/44-0-1440.png) |

[Observations](../browser/44.json) · [Method and limitations](../browser/README.md) · [outbox.vue](../../../../apps/web/pages/admin/outbox.vue) · [useAdminOutbox.ts](../../../../apps/web/composables/useAdminOutbox.ts)

5 Chromium cases across five widths. The related [admin-outbox-retry.spec.ts](../../../../apps/web/tests/pages/admin-outbox-retry.spec.ts) suite passed 13 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-44.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 44-01 · P1 risk · Retry remains enabled after submission for approval

For a dead event with five prior attempts, activate Retry once. The pending toast appears, but the same action stays enabled and the table has no durable request reference. The handler returns on pending without reconciling row state. No duplicate delivery was attempted.

**Retest** — Show a linked pending state per event. Prevent repeat requests across refresh, expire or deny cleanly, and distinguish approval from actual delivery. Verify a second unrelated event remains usable.

## Next session

2026-12-16 · Isolated review recorded. Replay with an authorized test event, including approval refusal, eventual success and simultaneous operators. Verify deduplication and row reconciliation.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
