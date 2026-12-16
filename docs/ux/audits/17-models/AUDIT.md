# 17 · Models and access

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Check availability, distinguish defaults from explicit choices and verify picker feedback after access changes.

## Evidence and review

The access explanation distinguishes runner logins and stored keys. Switching to Profiles writes the tab to the URL.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/fleet/model-access` | [390 px](../browser/17-0-390.png) · [1440 px](../browser/17-0-1440.png) |

[Observations](../browser/17.json) · [Method and limitations](../browser/README.md) · [model-access.vue](../../../../apps/web/pages/admin/fleet/model-access.vue) · [fleet-credential-board.ts](../../../../apps/web/lib/fleet-credential-board.ts)

5 Chromium cases across five widths. The related [admin-fleet-model-access.spec.ts](../../../../apps/web/tests/pages/admin-fleet-model-access.spec.ts) suite passed 14 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-17.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 17-01 · P2 · Profiles becomes an empty panel on an unconfigured fleet

Open Profiles with no runners and no stored keys. The tab is selected but has no inventory or message. The Access tab has an empty branch while the Profiles content renders only when hasContent is true.

**Retest** — Explain why no profiles appear, offer the appropriate setup action and distinguish missing permission, unavailable inventory and an empty result.

## Next session

2026-12-16 · Isolated review recorded. Check inherited defaults and explicit model choices with multiple runners, then confirm picker updates after an access change. Verify shared selector behavior with 06-01.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
