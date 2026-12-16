# 19 · Runner registry

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Enroll, edit capabilities and diagnose offline or incompatible runners.

## Evidence and review

The enrollment dialog accepted optional labels and displayed a synthetic one-time token, expiry and command. Escape kept the one-time result open. The fixture used a dummy string and no runner was enrolled.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/fleet/runners` | [390 px](../browser/19-0-390.png) · [1440 px](../browser/19-0-1440.png) |

[Observations](../browser/19.json) · [Method and limitations](../browser/README.md) · [runners.vue](../../../../apps/web/pages/admin/fleet/runners.vue) · [EnrollmentTokenDialog.vue](../../../../apps/web/components/fleet/EnrollmentTokenDialog.vue)

5 Chromium cases across five widths. The related [admin-fleet-runners.spec.ts](../../../../apps/web/tests/pages/admin-fleet-runners.spec.ts) suite passed 16 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-19.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 19-01 · P2 · The one-time result loses focus when the form disappears

Submit Create token and inspect the active element on success. The dialog stays open but focus moves to BODY. The replaced form no longer anchors the keyboard at the only opportunity to capture the value.

**Retest** — Move focus to a result heading with expiry context or the first copy button. Keep the value out of live announcements. Confirm that Done restores the opener.

## Next session

2026-12-16 · Isolated review recorded. Verify copy success and refusal, explicit Done, timeout, label edits and diagnostics for incompatible and offline runners.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
