# 03 · Ticket board

[Audit ledger](../MASTER-PLAN.md) · 2026-12-16 · main c774a679c · Blocked on device and live approval verification, unscored

A reviewer can filter loaded tickets by reference, title, priority, type, assignee and label, then open a result with the keyboard. The most consequential problems occur during creation. Short windows clip the form, and a submission awaiting approval can be sent again.

[English phone](en-390.png) · [Chinese phone](zh-390.png) · [English desktop](en-1440.png) · [Chinese desktop](zh-1440.png) · [Measured results](results.json)

## Scope and evidence

The [probe](probe.cjs) mounts the actual [project page](../../../../apps/web/pages/%5Bproject%5D/index.vue), TicketBoard, TicketCard, filtering, pagination, CreateTicketDialog, editor and form controls. The [fixture](fixture.js) provides synthetic project data, API, events, route capture, translation lookup, toast capture and Nuxt hooks. It omits the app shell, setup checklist, legacy import and live service. CSS came from the existing build predating HEAD. Network requests were blocked.

Chromium 145.0.7632.6 ran 10 cases with English/light and Chinese/dark at 320×568, 390×844, 768×900, 1280×900 and 1440×900. Each included a 400 px high window. These are desktop viewport tests. Locale and theme effects cannot be separated. Synthetic titles remained in English.

| Task | Observation |
|---|---|
| Scan 100 tickets across six lanes | No document overflow with ordinary names. Visible references, text priority and type chips supplement color. |
| Combine filters | Selecting Alex Chen, Bug, Release and High returned the expected 25 cards. Clear removed the filters. |
| Find PULSE-101 | The initial empty state correctly limited its claim to loaded tickets. Load more failed once, then retry exposed the match. |
| Open a ticket | Enter and Space each requested /pulse/tickets/PULSE-101. The stub recorded navigation only. |
| Create and recover | A simulated error left the title intact. Pending and successful responses are covered below. |
| Move and reorder | [Board events](../../../../apps/web/components/TicketBoard.vue#L26) expose create and open. No board drag or reorder control was found. Assess status changes and rejection recovery in 04 Ticket detail. |

## Findings and acceptance criteria

### 03-01 · P1 · Create actions fall outside short windows

[320×568 screenshot](dialog-320.png). Open New Ticket, enter a title and select Bug. The submit button ended at y=605, 37 px below the viewport, even after scrollIntoView. Playwright could target a small visible portion. At 400 px height the title began at −55 and the button ended at 521. A pointer actionability check failed in all ten short-window cases after focus and scroll attempts. This does not establish actual mobile keyboard behavior.

The [shared dialog](../../../../apps/web/components/ui/dialog/DialogContent.vue) centers fixed content without an internal scrolling limit. Constrain the form to the available height, allow vertical scrolling and keep Cancel and Create reachable. Verify both controls, every field and inline errors at 320×568, 400 px height, 200% zoom and with a real software keyboard. Check other dialogs before changing shared styles.

### 03-02 · P1 risk · A held ticket can be submitted again

Return a pending ticket.create response. [The dialog](../../../../apps/web/components/CreateTicketDialog.vue#L133) preserves the draft and sends the approval ID to a toast. In 10/10 cases Create became enabled again and another click with unchanged fields reached the synthetic transport. Two simulated IDs appeared. Server deduplication and actual duplicate creation remain unverified. Compare [Threads 01-01](../01-threads/AUDIT.md) when deciding the shared behavior.

Keep the pending request visible in the form, link to its decision and guard accidental repeat submissions. Confirm one intended request under repeated clicks and Enter, preserve deliberate edits, and test rejection, expiry and two tabs. Correlate request IDs with created ticket references.

### 03-03 · P2 · Creation removes loaded search results

Load the second page, filter for PULSE-101 and create an unrelated ticket. [The previous match disappears](after-create.png) in all ten cases. The query stays intact but the count becomes 0 of 100. Load more restores the original match in every case. [handleCreated](../../../../apps/web/pages/%5Bproject%5D/index.vue#L121) refreshes page one. The [pagination watcher](../../../../apps/web/composables/useTicketBoardPages.ts#L23) clears later pages.

Refresh through the previously loaded page, as the live update path already does. Preserve query, selection and position where possible. Verify a page-two result remains visible without another click. When a new item falls outside filters, provide a direct route to it.

### 03-04 · P2 · Long assignee names widen the page

[Assignee stress case](long-assignee.png). Introduce one 70-character unbroken name through a simulated resync. The [assignee selector](../../../../apps/web/pages/%5Bproject%5D/index.vue#L169) produced 392 px of document overflow at 320 and 322 px at 390 in both sampled locales. Wider sizes had no excess. This is a synthetic stress case. Confirm real name limits.

Constrain flex controls to available width and keep the full selected value accessible. Test long labels and names in both languages. Horizontal scrolling should remain inside the lanes.

### 03-05 · P2 · Scroll arrows start below the visible board

With 100 tickets the right arrow started at y=1306–1450, below the initial viewport in every case. The [overlay](../../../../apps/web/components/TicketBoard.vue#L148) centers its button against the entire column height. The gradient and partial lane hint remain visible, but a mouse user must discover another scrolling method or scroll down to find the control.

Keep arrows near the lane headings or within the visible board area. Verify pointer and keyboard access from the first screen, correct boundary states and unobstructed card targets with uneven and densely populated lanes.

### 03-06 · P2 · Clear filters loses focus

Activate [Clear filters](../../../../apps/web/pages/%5Bproject%5D/index.vue#L184) after combining filters. Its removal leaves BODY focused in every pointer case. Return focus to search and announce the restored count. Check Enter, Space and subsequent Tab order with a screen reader before closing.

### 03-07 · P3 · Editor tabs remain English in Chinese

The five Chinese cases rendered Write and Preview from [hardcoded editor text](../../../../apps/web/components/MarkdownEditor.vue#L101). Localize both controls. Verify the tab names, selected state and switching behavior in both languages wherever this editor is reused.

## Reproduction and handoff

From the repository root with installed Bun dependencies, built CSS and Playwright Chromium, run the following. Preserve existing artifacts before rerunning because the probe replaces them.

```sh
node docs/ux/audits/03-board/probe.cjs
cd apps/web
node_modules/.bin/jest --maxWorkers=2 --testPathPattern='[Tt]icket|[Bb]oard|filter-bar|project-index' --silent
```

64 suites and 696 tests passed. The browser probe asserts selected journeys and records defects separately. No remediation or post-fix verification has occurred.

## Next session

1. Verify 03-01 on physical mobile devices and 03-02 with an authenticated disposable project. Exercise held, refused, cancelled and successful creation with correct permissions and request IDs.
2. Check first use, empty and offline states, the app shell, permission changes, legacy import when available, real back navigation and filter retention. Test touch scrolling, keyboard-only use, zoom, assistive technology, opposite theme pairings and large live boards.
3. Review findings and score after evidence is complete. The next feature is Ticket detail, including allowed status transitions and rejected changes.
