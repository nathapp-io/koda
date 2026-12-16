# 37 · Invitation acceptance

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Check signed-out and signed-in paths, wrong account and expired invitation.

## Evidence and review

A synthetic signed-out invitation identified Pulse and offered a labeled name and password form. The test stopped at client validation and made no membership changes.

| Synthetic entry | Browser captures |
|---|---|
| `/invite/test-invitation` | [390 px](../browser/37-0-390.png) · [1440 px](../browser/37-0-1440.png) |

[Observations](../browser/37.json) · [Method and limitations](../browser/README.md) · [token route](../../../../apps/web/pages/invite/%5Btoken%5D.vue)

5 Chromium cases across five widths. The related [invite-accept.spec.ts](../../../../apps/web/tests/pages/invite-accept.spec.ts) suite passed 23 tests in the full web run. Browser observations and existing regression tests cover different states.

## Findings and acceptance tests

### 37-01 · P1 · Submitting an empty invitation form silently does nothing

Activate Create account and join with both fields empty. No request is made, text remains unchanged, focus stays on the submit button and no fields report invalid. The schema checks both values but the template never displays its validation errors. A visitor receives no direction to continue.

**Retest** — Show localized name and password guidance beside the controls, associate errors and focus the first invalid field. Verify one-field correction and successful continuation after both pass.

## Next session

2026-12-16 · Isolated review recorded. Test existing account, mismatched signed-in identity, revoked and expired links, and a successful join with controlled invitations.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
