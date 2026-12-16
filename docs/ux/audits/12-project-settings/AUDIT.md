# 12 · Project settings

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Edit defaults, dispatch, knowledge, memory, VCS and web settings, confirm destructive changes.

## Evidence and review

General, Automation, Knowledge, Memory and VCS opened via tab URLs. The delete dialog focused Cancel and Escape returned to its opener. A refused memory change produced visible feedback. VCS offered a path to Repositories.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/settings` | [390 px](../browser/12-0-390.png) · [1440 px](../browser/12-0-1440.png) |
| `/pulse/settings?tab=automation` | [390 px](../browser/12-1-390.png) · [1440 px](../browser/12-1-1440.png) |
| `/pulse/settings?tab=knowledge` | [390 px](../browser/12-2-390.png) · [1440 px](../browser/12-2-1440.png) |
| `/pulse/settings?tab=memory` | [390 px](../browser/12-3-390.png) · [1440 px](../browser/12-3-1440.png) |
| `/pulse/settings?tab=vcs` | [390 px](../browser/12-4-390.png) · [1440 px](../browser/12-4-1440.png) |

[Observations](../browser/12.json) · [Method and limitations](../browser/README.md) · [settings.vue](../../../../apps/web/pages/%5Bproject%5D/settings.vue) · [SettingsDangerZoneCard.vue](../../../../apps/web/components/SettingsDangerZoneCard.vue) · [SettingsDispatchCard.vue](../../../../apps/web/components/SettingsDispatchCard.vue) · [SettingsKnowledgeCard.vue](../../../../apps/web/components/SettingsKnowledgeCard.vue)

25 Chromium cases across five widths. The related [settings-tabs-url.spec.ts](../../../../apps/web/tests/pages/settings-tabs-url.spec.ts) suite passed 15 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-12.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 12-01 · P1 risk · The destructive confirmation omits the project identity

Open Delete Project. The confirmation says the action cannot be undone but omits Pulse, the slug and affected work. The component receives the project and could identify it. A multi-project administrator must rely on context behind the overlay. No deletion was submitted.

**Retest** — Include the project name and slug in the accessible confirmation with a concise impact statement. Preserve Cancel as default. Verify with similarly named workspaces.

### 12-02 · P2 · Dispatch and knowledge editors lack accessible names

The initial axe scans flag the profiles input on Automation and the patterns textarea on Knowledge. Visible supporting copy does not supply a field name.

**Retest** — Associate visible labels via stable IDs, link syntax guidance and verify that both fields can be identified from a screen reader forms list.

### 12-03 · P2 · General settings offer writes without project grants

The restricted case returns readable project metadata and no permission keys. Save Project and Delete Project remain enabled. Automation and Knowledge already explain missing permissions. The General controls imply that a read-only operator can proceed. No successful write or authorization bypass is inferred.

**Retest** — Check the required grants independently, including a mid-session downgrade. Keep project details readable where allowed and remove or explain unavailable changes before users edit or confirm.

## Live verification · 2026-12-16

[Local koda-test evidence](../live/2026-12-16-koda-test.json) · v0.5.13 · 4f5ebe1f6 · Chromium · 390 px unless specified.

12-01 reproduced. The deletion dialog omitted both project name and slug. Cancel received focus. Escape closed the dialog and restored focus to Delete Project. No deletion was submitted.

## Next session

2026-12-16 · Isolated review recorded. Verify a successful save and concurrent change, web access gating under Tools, and pending writes. Use disposable data for a full deletion rehearsal.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
