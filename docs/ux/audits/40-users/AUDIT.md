# 40 · User administration

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Create users, inspect status, change access and handle insufficient privileges.

## Evidence and review

New user opens a dialog with out-of-band handoff guidance. Blank submission identifies required fields visually. Escape returns to New user.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/users` | [390 px](../browser/40-0-390.png) · [1440 px](../browser/40-0-1440.png) |

[Observations](../browser/40.json) · [Method and limitations](../browser/README.md) · [users.vue](../../../../apps/web/pages/admin/users.vue) · [CreateUserDialog.vue](../../../../apps/web/components/CreateUserDialog.vue)

5 Chromium cases across five widths. The related [create-user-dialog.spec.ts](../../../../apps/web/tests/components/create-user-dialog.spec.ts) suite passed 2 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-40.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 40-01 · P2 · The create-user form lacks field names and error associations

Axe flags all three inputs in the empty submission state. Email, name and temporary password each show an error, but focus is on BODY and none is marked invalid. A keyboard user must search for corrections.

**Retest** — Associate each visible label, description and error with a unique field ID. Mark invalid inputs and focus Email first. Verify that password guidance remains distinct from the error.

## Live verification · 2026-12-16

[Local koda-test evidence](../live/2026-12-16-koda-test.json) · v0.5.13 · 4f5ebe1f6 · Chromium · 390 px unless specified.

40-01 reproduced. Email, text and password inputs had no associated label or explicit ARIA name. Empty submission left focus on BODY with zero aria-invalid controls. No user was created.

## Next session

2026-12-16 · Isolated review recorded. Use disposable identities to verify duplicate email handling, disabled users, role changes and rejected administrative writes.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
