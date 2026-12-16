# 30 · Code intelligence

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Check repository selection, indexing progress, stale data and unavailable states.

## Evidence and review

An empty symbol search requests index status and explains how indexing limits coverage. The successful empty response reported that no repositories were indexed. The next query tested a failed lookup in the same view.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/code-intel` | [390 px](../browser/30-0-390.png) · [1440 px](../browser/30-0-1440.png) |

[Observations](../browser/30.json) · [Method and limitations](../browser/README.md) · [code-intel.vue](../../../../apps/web/pages/%5Bproject%5D/code-intel.vue)

5 Chromium cases across five widths. The related [code-intel-empty-scope.spec.ts](../../../../apps/web/tests/pages/code-intel-empty-scope.spec.ts) suite passed 5 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-30.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 30-01 · P1 · A failed lookup is presented as a negative search result

Search for restoreSession, then return 503 for offline. A temporary Lookup unavailable message accompanies persistent No symbols match copy and the preceding repository status. The catch path clears symbols while leaving the searched flag and earlier status in place. This can incorrectly rule out a relevant symbol.

**Retest** — Give failure its own inline state and Retry. Only a successful empty response may claim no matches. Clear or date prior status and ensure an older response cannot replace the retry.

## Next session

2026-12-16 · Isolated review recorded. Verify current, stale, partial and unavailable repository indexes plus symbol expansion and retry from a real project search link.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
