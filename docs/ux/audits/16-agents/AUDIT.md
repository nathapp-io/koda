# 16 · Agents

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Find, create and assign agents, inspect readiness, roles and deletion consequences.

## Evidence and review

Project accounts point to Settings → Members for assignment. The global creation dialog validates Name and Slug, and Escape restores the opener.

| Synthetic entry | Browser captures |
|---|---|
| `/agents` | [390 px](../browser/16-0-390.png) · [1440 px](../browser/16-0-1440.png) |
| `/pulse/agents` | [390 px](../browser/16-1-390.png) · [1440 px](../browser/16-1-1440.png) |

[Observations](../browser/16.json) · [Method and limitations](../browser/README.md) · [agents.vue](../../../../apps/web/pages/agents.vue) · [agents.vue](../../../../apps/web/pages/%5Bproject%5D/agents.vue) · [CreateAgentDialog.vue](../../../../apps/web/components/CreateAgentDialog.vue)

10 Chromium cases across five widths. The related [create-agent-dialog-steps.spec.ts](../../../../apps/web/tests/components/create-agent-dialog-steps.spec.ts) suite passed 20 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-16.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 16-01 · P2 · An invalid first step loses keyboard focus

Choose New agent account and activate Next with both fields blank. Both error messages appear. The active element becomes BODY, with zero aria-invalid fields. Keyboard users must rediscover the first correction.

**Retest** — Focus Name, associate each error and mark each invalid field. Verify that correcting Name and accepting an automatic slug advances once and Back preserves the values.

## Next session

2026-12-16 · Isolated review recorded. Exercise readiness, project assignment and role changes, one-time key recovery and deletion with active work.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
