# 33 · MCP and tool settings

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Configure project tools, review pending tools and explain unavailable prompts or resources.

## Evidence and review

The Tools tab explains where web access applies. Turn off all-tools mode, add read_docs, turn all tools on and off again. The constrained draft survives. The form describes the difference between an empty allowlist and all tools.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/settings?tab=tools` | [390 px](../browser/33-0-390.png) · [1440 px](../browser/33-0-1440.png) |

[Observations](../browser/33.json) · [Method and limitations](../browser/README.md) · [SettingsMcpCard.vue](../../../../apps/web/components/SettingsMcpCard.vue) · [SettingsMcpPendingTools.vue](../../../../apps/web/components/SettingsMcpPendingTools.vue) · [SettingsWebCard.vue](../../../../apps/web/components/SettingsWebCard.vue)

5 Chromium cases across five widths. The related [settings-mcp-card.spec.ts](../../../../apps/web/tests/components/settings-mcp-card.spec.ts) suite passed 97 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-33.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 33-01 · P2 risk · A new server begins with all advertised tools selected

The new form starts with allTools true. The specific list is disabled until the broad option is cleared. Source maps that default to a null allowlist. A person configuring one tool can overlook the breadth of the initial choice. This is a scope-communication risk. No server was saved.

**Retest** — Make the effective selection prominent at review and distinguish all, none and named tools. Confirm the summary updates before saving, including when toggling back to a preserved list.

## Next session

2026-12-16 · Isolated review recorded. Check pending tools, unsupported prompts and resources, refused connection, authentication redirects, provider selection, timeouts and per-project isolation with a local test server.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
