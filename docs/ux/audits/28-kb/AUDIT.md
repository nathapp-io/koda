# 28 · Knowledge base

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Add document, follow indexing, search and assess results and verdicts.

## Evidence and review

The page explains search scope and distinguishes the initial prompt from an empty result. A matched document displays source, score and confidence. The fixture deliberately reversed the order of two responses.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/kb` | [390 px](../browser/28-0-390.png) · [1440 px](../browser/28-0-1440.png) |

[Observations](../browser/28.json) · [Method and limitations](../browser/README.md) · [kb.vue](../../../../apps/web/pages/%5Bproject%5D/kb.vue) · [KbResultCard.vue](../../../../apps/web/components/KbResultCard.vue)

5 Chromium cases across five widths. The related [kb-empty-states.spec.ts](../../../../apps/web/tests/pages/kb-empty-states.spec.ts) suite passed 3 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-28.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 28-01 · P1 · A slower previous query replaces the current result

Submit slow with Enter, then fast 90 ms later. The fast card appears first. The delayed 900 ms response then replaces it with Result for slow under the newer input. Enter can bypass the busy button, and handleSearch applies every response. An operator can use evidence from the wrong question.

**Retest** — Track the newest request and submitted query. Only that request may replace cards, verdict, loading or errors. Repeat with an older failure and rapid Enter submissions. Confirm the result always identifies its query.

### 28-02 · P2 · Optimize is offered even when the document read is refused

The restricted case has no granted keys and the document request is refused, yet Optimize is enabled. The control is gated only by its busy flag. This finding concerns the offered action. No real optimization was requested.

**Retest** — Base availability on the appropriate capability. Provide read-only or unavailable guidance before activation and reconcile the control when project access changes.

## Next session

2026-12-16 · Isolated review recorded. Verify upload, indexing progress, duplicate verdicts, stale document removal, failed optimization and access changes. Include a result that would change the decision to file a ticket.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
