# 36 · Sign-in and registration

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Create account, authenticate, handle validation and second factor, restore intended destination.

## Evidence and review

An empty sign-in attempt exposed both invalid controls and focused Email. The intended project search URL remained in the redirect parameter. Closed registration explained the restriction and offered sign-in. Reuse this error behavior in [37](../37-invitation/AUDIT.md) and [38](../38-password-recovery/AUDIT.md).

| Synthetic entry | Browser captures |
|---|---|
| `/login?redirect=/pulse/search` | [390 px](../browser/36-0-390.png) · [1440 px](../browser/36-0-1440.png) |
| `/register` | [390 px](../browser/36-1-390.png) · [1440 px](../browser/36-1-1440.png) |

[Observations](../browser/36.json) · [Method and limitations](../browser/README.md) · [login.vue](../../../../apps/web/pages/login.vue) · [register.vue](../../../../apps/web/pages/register.vue)

10 Chromium cases across five widths. The related [login-accessibility.spec.ts](../../../../apps/web/tests/pages/login-accessibility.spec.ts) suite passed 6 tests in the full web run. Browser observations and existing regression tests cover different states.

## Findings and acceptance tests

No independent defect established in this sample. Keep the verification work below open.

## Live verification · 2026-12-16

[Local koda-test evidence](../live/2026-12-16-koda-test.json) · v0.5.13 · 4f5ebe1f6 · Chromium · 390 px unless specified.

Empty sign-in validation passed in both locales. Each attempt marked two invalid fields and focused Email. The test session was established through the local sign-in API, so interactive successful login, second factor and redirect behavior remain open.

## Next session

2026-12-16 · Isolated review recorded. Exercise open registration, sign-in, second factor, enrollment and return to the original destination using controlled accounts. Verify focus on refusal and when switching between code and recovery options.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
