# 46 · Shared design system

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Review typography, density, tokens, controls, dialogs, notifications, theme and locale across audited features.

## Evidence and review

The shared test used the Labels page, a text field and color controls. The wider review used captures, dialog checks and document metadata across 09–47. English/light and Chinese/dark both rendered. No initial document exceeded the viewport width in the 290 main cases. This does not rule out clipping inside a panel.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/labels` | [390 px](../browser/46-0-390.png) · [1440 px](../browser/46-0-1440.png) |

[Observations](../browser/46.json) · [Method and limitations](../browser/README.md) · [nuxt.config.ts](../../../../apps/web/nuxt.config.ts) · [FormLabel.vue](../../../../apps/web/components/ui/form/FormLabel.vue) · [FormControl.vue](../../../../apps/web/components/ui/form/FormControl.vue) · [FormItem.vue](../../../../apps/web/components/ui/form/FormItem.vue)

5 Chromium cases across five widths. The related [form-control.spec.ts](../../../../apps/web/tests/lib/form-control.spec.ts) suite passed 3 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-46.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 46-01 · P2 · Chinese pages still declare English as their document language

Across all 116 Chinese cases, the document lang attribute was en. The Nuxt head supplies a fixed default. Screen readers can choose the wrong pronunciation even when visible text has been translated.

**Retest** — Set the document language from the active locale on first render and every switch. Recheck login, errors, dialogs and authenticated views in both directions. Verify pronunciation with an actual screen reader.

**Shared form follow-up.** FormLabel emits a plain label and FormControl forwards its slot. They do not automatically pair each control with its label. Verify the common fix across [14](../14-repositories/AUDIT.md), [22](../22-budgets/AUDIT.md), [23](../23-schedules/AUDIT.md), [32](../32-skills/AUDIT.md) and [40](../40-users/AUDIT.md). Keep the findings on the affected workflows to avoid an additional count here.

## Live verification · 2026-12-16

[Local koda-test evidence](../live/2026-12-16-koda-test.json) · v0.5.13 · 4f5ebe1f6 · Chromium · 390 px unless specified.

46-01 reproduced on the Chinese sign-in screen. Visible text was Chinese while the document language was en. English sign-in correctly declared en.

## Next session

2026-12-16 · Isolated review recorded. Check actual screen readers, contrast in all component states, touch and 200% zoom. Verify the shared Select issue owned by [06-01](../06-history/AUDIT.md) on a full build with populated options. Repeat the dialog validation matrix after shared changes.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
