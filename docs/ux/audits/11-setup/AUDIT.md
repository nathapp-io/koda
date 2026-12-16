# 11 · Project setup

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Create project, handle pending creation and finish setup checklist.

## Evidence and review

The form explains the URL identifier and shows how a key produces a ticket reference. The deep link starts on Basics.

| Synthetic entry | Browser captures |
|---|---|
| `/projects/new` | [390 px](../browser/11-0-390.png) · [1440 px](../browser/11-0-1440.png) |

[Observations](../browser/11.json) · [Method and limitations](../browser/README.md) · [new.vue](../../../../apps/web/pages/projects/new.vue)

5 Chromium cases across five widths. The related [project-wizard-frame.spec.ts](../../../../apps/web/tests/pages/project-wizard-frame.spec.ts) suite passed 18 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-11.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 11-01 · P2 · Later steps act like working buttons before a project exists

Click Ready check from a new wizard. Focus moves to the control, but Basics remains selected, the URL stays unchanged and no explanation appears. goToStep returns immediately when there is no project slug.

**Retest** — Render unavailable steps as noninteractive progress with a reason until creation succeeds. Then verify keyboard activation, reload and resumption.

### 11-02 · P2 · A pristine project form already displays validation failures

Open the wizard directly or from Dashboard. Name, Slug and Key already show minimum length or format errors before any edit. This makes it hard to distinguish initial guidance from a failed submit.

**Retest** — Show neutral constraints initially. Expose and associate validation messages on blur or submission and focus the first invalid control.

## Live verification · 2026-12-16

[Local koda-test evidence](../live/2026-12-16-koda-test.json) · v0.5.13 · 4f5ebe1f6 · Chromium · 390 px unless specified.

11-01 reproduced. Selecting the final step before creation left Basics active on the same wizard URL. No project was created.

## Next session

2026-12-16 · Isolated review recorded. Check pending approval across refresh and resume the repositories, people and readiness steps after actual project creation.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
