# 38 · Password recovery

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Request reset, handle expired or used links and return to sign-in.

## Evidence and review

The request page marks the empty email invalid, gives a message and focuses Email. The reset page shows the password length requirement and uses new-password autocomplete.

| Synthetic entry | Browser captures |
|---|---|
| `/forgot-password` | [390 px](../browser/38-0-390.png) · [1440 px](../browser/38-0-1440.png) |
| `/reset-password/test-reset` | [390 px](../browser/38-1-390.png) · [1440 px](../browser/38-1-1440.png) |

[Observations](../browser/38.json) · [Method and limitations](../browser/README.md) · [forgot-password.vue](../../../../apps/web/pages/forgot-password.vue) · [token route](../../../../apps/web/pages/reset-password/%5Btoken%5D.vue)

10 Chromium cases across five widths. The related [password-reset.spec.ts](../../../../apps/web/tests/pages/password-reset.spec.ts) suite passed 13 tests in the full web run. Browser observations and existing regression tests cover different states.

## Findings and acceptance tests

### 38-01 · P2 · The reset step loses accessible validation feedback

Submit an empty reset form. The minimum-length error appears, but focus is on BODY and neither input has aria-invalid. Source also lacks error associations on these fields. The preceding request page already handles this more clearly.

**Retest** — Apply the same focus and error association behavior on reset as on request. Verify mismatch feedback on the confirmation input and clearing of stale messages.

## Next session

2026-12-16 · Isolated review recorded. Verify generic request success, mismatched confirmation, used or expired links and post-reset return to sign-in using a controlled mailbox.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
