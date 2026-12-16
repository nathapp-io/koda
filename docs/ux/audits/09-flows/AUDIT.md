# 09 · Flows

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Start from thread, inspect steps, answer questions and recover a stalled flow.

## Evidence and review

The flow list and detail agree on the running state, feature, spend and cap. The detail distinguishes reviewer and supervisor responsibilities. Stop opens a confirmation, and the pending response links to approvals.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/flows` | [390 px](../browser/9-0-390.png) · [1440 px](../browser/9-0-1440.png) |
| `/pulse/flows/f1` | [390 px](../browser/9-1-390.png) · [1440 px](../browser/9-1-1440.png) |

[Observations](../browser/9.json) · [Method and limitations](../browser/README.md) · [id route](../../../../apps/web/pages/%5Bproject%5D/flows/%5Bid%5D.vue) · [useFleetFlows.ts](../../../../apps/web/composables/useFleetFlows.ts)

10 Chromium cases across five widths. The related [fleet-flow-stop.spec.ts](../../../../apps/web/tests/pages/fleet-flow-stop.spec.ts) suite passed 10 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-9.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 09-01 · P1 risk · Stop can be confirmed again while approval is pending

Open the running flow, confirm Stop and return a pending request. The approval notice remains while Stop opens a second confirmation. The page guards the busy interval but omits the subsequent pending state. No second write was sent.

**Retest** — Keep the pending request linked by ID, reconcile on reload and disable repeated confirmation until a refusal or expiry makes stopping valid again.

## Next session

2026-12-16 · Isolated review recorded. Start from an authorized thread, pause for an answer and test refusal, expiry, a competing answer and stalled polling. Verify whether the service deduplicates repeated stop requests.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
