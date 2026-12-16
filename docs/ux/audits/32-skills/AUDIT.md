# 32 · Skills

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Add sources, inspect sync and verify project skill selection.

## Evidence and review

The admin catalog and project selection have distinct descriptions. The source dialog explains repository and ref syntax. Canceling with Escape restored the opener. The project tab displayed selection instructions against an empty catalog.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/skills` | [390 px](../browser/32-0-390.png) · [1440 px](../browser/32-0-1440.png) |
| `/pulse/settings?tab=skills` | [390 px](../browser/32-1-390.png) · [1440 px](../browser/32-1-1440.png) |

[Observations](../browser/32.json) · [Method and limitations](../browser/README.md) · [skills.vue](../../../../apps/web/pages/admin/skills.vue) · [AddSkillSourceDialog.vue](../../../../apps/web/components/AddSkillSourceDialog.vue) · [ProjectSkillsPanel.vue](../../../../apps/web/components/ProjectSkillsPanel.vue)

10 Chromium cases across five widths. The related [add-skill-source-dialog.spec.ts](../../../../apps/web/tests/components/add-skill-source-dialog.spec.ts) suite passed 14 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-32.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 32-01 · P2 · The source ref input is unnamed when validation fails

Open Add source and submit blank. Axe flags skill-source-ref. Visible guidance requests a branch, tag or commit, while focus drops to BODY and no invalid field is marked.

**Retest** — Associate the ref label and hint with the input, expose validation errors and place focus at the first correction. Keep URL, ref and optional path intact on refusal.

## Next session

2026-12-16 · Isolated review recorded. Check reachable, duplicate and failed sync states. Confirm the selected project skills after refresh and verify scope with a user who cannot manage sources.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
