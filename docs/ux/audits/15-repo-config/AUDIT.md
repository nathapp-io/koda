# 15 · Repository configuration

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Edit files, preserve unsaved work, preview diff, create configuration PR and inspect status.

## Evidence and review

Opened the context file at the displayed base revision, replaced Start with Updated context and saw the draft become discardable. Route-leave confirmation exists in source.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/fleet/repos/r1/config` | [390 px](../browser/15-0-390.png) · [1440 px](../browser/15-0-1440.png) |

[Observations](../browser/15.json) · [Method and limitations](../browser/README.md) · [config.vue](../../../../apps/web/pages/%5Bproject%5D/fleet/repos/%5Bid%5D/config.vue) · [NaxChangesPanel.vue](../../../../apps/web/components/fleet/config/NaxChangesPanel.vue)

5 Chromium cases across five widths. The related [fleet-repo-config-page.spec.ts](../../../../apps/web/tests/pages/fleet-repo-config-page.spec.ts) suite passed 12 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-15.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 15-01 · P1 risk · Discard all removes the unsaved draft immediately

Edit the context file and choose Discard all. The change list disappears in one activation, the PR count returns to zero and focus falls to the document. The handler replaces the entire draft with discardAll. No recovery action appears.

**Retest** — Offer a reversible discard or confirm the file count before removing work. Cancel must preserve every change and restore focus. Verify single-file and mixed add, delete and edit batches.

## Next session

2026-12-16 · Isolated review recorded. Exercise a multi-file edit, stale base, drift resolution, PR review, failed write and return from job status.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.
