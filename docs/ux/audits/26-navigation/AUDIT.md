# 26 · Navigation

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Exercise sidebar, mobile drawer, breadcrumbs, project switcher, command palette, deep links and browser history.

## Evidence and review

On phone widths, opening the drawer focused the project switcher and Escape restored the sidebar toggle. The command shortcut opened a searchable dialog and moved focus to the input. Escape dismissed it.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/search` | [390 px](../browser/26-0-390.png) · [1440 px](../browser/26-0-1440.png) |

[Observations](../browser/26.json) · [Method and limitations](../browser/README.md) · [default.vue](../../../../apps/web/layouts/default.vue) · [CommandPalette.vue](../../../../apps/web/components/CommandPalette.vue)

5 Chromium cases across five widths. The related [command-palette-ticket-search.spec.ts](../../../../apps/web/tests/components/command-palette-ticket-search.spec.ts) suite passed 20 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-26.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 26-01 · P3 · The command field relies on placeholder text for its name

Open the command palette. The combobox exposes its expanded state, list and active item, but field metadata contains no associated label or explicit accessible name. The scope hint disappears once a query is entered. Screen reader impact remains unverified.

**Retest** — Provide a localized stable name and associate the scope and shortcut explanation separately. Verify that active option changes announce while typing and focus returns to the trigger.

## Next session

2026-12-16 · Isolated review recorded. Check long project names, actual ticket deep links, project switching while filtering, desktop collapse persistence, keyboard cycling and touch dismissal.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
