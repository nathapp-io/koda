# 18 · Provider keys

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Compare project and global keys, replace or revoke with masked feedback.

## Evidence and review

The global shortcut opens Model access on Stored keys. Blank submission explains provider and key constraints. The project surface separates repository scope from project scope and warns that values cannot be retrieved.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/fleet/provider-keys` | [390 px](../browser/18-0-390.png) · [1440 px](../browser/18-0-1440.png) |
| `/pulse/settings?tab=provider-keys` | [390 px](../browser/18-1-390.png) · [1440 px](../browser/18-1-1440.png) |

[Observations](../browser/18.json) · [Method and limitations](../browser/README.md) · [provider-keys.vue](../../../../apps/web/pages/admin/fleet/provider-keys.vue) · [SettingsProviderKeysCard.vue](../../../../apps/web/components/SettingsProviderKeysCard.vue)

10 Chromium cases across five widths. The related [admin-fleet-provider-keys.spec.ts](../../../../apps/web/tests/pages/admin-fleet-provider-keys.spec.ts) suite passed 27 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-18.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 18-01 · P2 · The model provider picker has no accessible button name

On project Keys and tokens the axe scan flags a button in the model key form. Scope switching also exposed a selector that remained collapsed in the empty fixture. Repository availability is a separate prerequisite.

**Retest** — Name the provider trigger from its visible label and announce its current selection. Check repository and provider independently with options populated. Verify no secret is included in accessible names.

## Next session

2026-12-16 · Isolated review recorded. Use synthetic keys to verify replacement, revoke, masking on failure, vault-off behavior and scope authorization. Retest selector activation with 06-01.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
