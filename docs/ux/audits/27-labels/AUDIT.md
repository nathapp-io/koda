# 27 · Labels

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Create, recolor, rename and remove labels without relying on color.

## Evidence and review

Editing Needs review exposed separate Save and Cancel controls. Entering Urgent left the original row available for explicit confirmation. Color controls have names and text entry is available alongside the picker.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/labels` | [390 px](../browser/27-0-390.png) · [1440 px](../browser/27-0-1440.png) |

[Observations](../browser/27.json) · [Method and limitations](../browser/README.md) · [labels.vue](../../../../apps/web/pages/%5Bproject%5D/labels.vue)

5 Chromium cases across five widths. The related [labels.spec.ts](../../../../apps/web/tests/pages/labels.spec.ts) suite passed 53 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-27.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 27-01 · P2 · The inline rename field lacks an accessible name

Choose Edit in the table. The create field has an associated label, while the inline input fails the axe label check. Escape leaves the edit open with its draft. A keyboard user needs a clear way to distinguish the active row from creation.

**Retest** — Name the editor using the original label and identify the matching Save and Cancel actions. Preserve the draft until explicit save or cancellation, then return focus to that row.

## Next session

2026-12-16 · Isolated review recorded. Verify name changes, invalid hex correction, contrast in both themes, cancellation and deletion while the label is used on tickets.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
