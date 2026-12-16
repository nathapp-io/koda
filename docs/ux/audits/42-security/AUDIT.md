# 42 · Security administration

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Review policy state, changes and lockout prevention using test identities.

## Evidence and review

The enforcement switch states its instance-wide scope and explains existing session behavior. Its synthetic PATCH was refused. The switch reverted to false and an error appeared. The source also restores prior state for a pending request.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/security` | [390 px](../browser/42-0-390.png) · [1440 px](../browser/42-0-1440.png) |

[Observations](../browser/42.json) · [Method and limitations](../browser/README.md) · [security.vue](../../../../apps/web/pages/admin/security.vue)

5 Chromium cases across five widths. The related [admin-security.spec.ts](../../../../apps/web/tests/pages/admin-security.spec.ts) suite passed 10 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-42.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 42-01 · P2 risk · An instance-wide change starts on the first toggle

Activating the two-factor switch immediately sends the change. Scope guidance is visible, but there is no review step before an action affecting every account. This is a reviewer concern about accidental changes. The test did not apply a policy.

**Retest** — Offer an impact review before committing enforcement. Show affected scope, current-session behavior and a way to cancel. A cancelled change must send no request. Retain the existing rollback.

## Next session

2026-12-16 · Isolated review recorded. Verify the pending and accepted paths with disposable identities. Confirm the recovery path, policy propagation and behavior of accounts without a configured second factor.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
