# 08 · Log viewer

[Master index](../MASTER-PLAN.md) · 2026-12-16 · main c774a679c · Blocked on live verification, unscored

An operator following a failing run can lose all displayed lines on a failed Jump to latest. The viewer continues to say “Following” even after resync fails to restart reads. Prioritize recovery before refining filters and layout.

[Phone EN](en-390.png) · [Phone ZH](zh-390.png) · [Desktop EN](en-1440.png) · [Desktop ZH](zh-1440.png) · [Observations](results.json)

## Evidence and scope

The [probe](probe.cjs) mounted the [log page](../../../../apps/web/pages/%5Bproject%5D/fleet/jobs/%5Bid%5D/logs.vue), Vue Router, [log client](../../../../apps/web/composables/useFleetJobLogs.ts), [viewer](../../../../apps/web/lib/fleet-log-viewer.ts) and controls. The [fixture](fixture.js) supplied a running job, completed attempt 1, current attempt 2, synthetic entries, API failures and project events. It opened the epoch=1 URL shape from [Run inspector](../07-inspector/AUDIT.md). The full shell, authentication, live transport and backend were excluded. Requests stayed local. No real logs were accessed or downloaded.

Run `node docs/ux/audits/08-logs/probe.cjs` from the repository root with dependencies, built CSS and Playwright Chromium. Browser 145.0.7632.6 ran English/light and Chinese/dark at 320 and 390 × 844 and 768, 1280 and 1440 × 900 CSS px. Desktop resizing, pointer, keyboard and scripted scroll were used. Existing CSS predates HEAD. All findings repeated in ten cases except where dimensions are specified. The focused Jest run passed 89 tests in 11 suites. The broader 141-test run included unrelated dialogs.

| Journey | Behavior to preserve |
|---|---|
| Enter from a historical attempt | Initial list failure exposed Retry. Recovery fetched attempt 1 despite attempt 2 being newest. No horizontal document overflow on entry. |
| Narrow and inspect | Minimum error level yielded 16 of 80 lines. Text and attempt persisted to stdout while level was omitted from its request. Empty stderr had localized copy. Expanding the last structured entry showed line 80. |
| Select and share | A DOM range selected the exact stdout message. No dedicated copy action was found. Actual clipboard transfer remains unverified. |
| Follow and resume | A live event added line 81. Scrolling up paused growth through resync. A successful jump subsequently fetched line 83. A refused download probe exposed an inline error. |

## Findings and acceptance tests

### 08-01 · P1 · Failed reads leave a blank viewer marked Following

Pause at 83 rows, return 503 to Jump to latest, then restore the service and resync. All 83 rows disappear. The [English](en-failed.png) and [Chinese](zh-failed.png) views retain Following with no in-place retry. List calls rose from 3 to 4 while entry calls stayed at 13. A separate failed stream opening also made zero entry requests on resync. The error had no live status or alert ancestor.

The viewer clears its view before jump succeeds. Growth requires an existing view. Retain prior rows and position until replacement succeeds, indicate interruption and offer Retry. **Retest** both failure paths with the same epoch, stream and filters. Announce failure once, restart reads on recovery and show Following only when caught up. Verify no gaps or duplicates.

### 08-02 · P2 · Filtering silently resumes a paused stream

Scroll up on attempt 2. While paused, add a line and resync. The count stays at 81. Apply “Attempt” and press Enter. The page recreates the viewer from job state and follows again. Even completed attempt 1 initially reports Following because the newer attempt is running.

**Retest** with an operator examining an older failure. Keep pause explicit across filter changes, let the operator resume deliberately and distinguish a completed attempt from a live stream. Check keyboard access to pause when the log is too short to scroll.

### 08-03 · P2 · The newest line opens below the visible screen

With Following displayed, the last row ended 301 px below the viewport at 320, 185 px at 390 and 52 px at 768 in both locales. At 1280 and 1440 it fit with 16 px to spare. The [full phone capture](en-390.png) includes content below the 844 px fold. The inner pane scrolls to its end while stacked controls consume the space above it.

**Retest** a layout with compact or collapsible filters and a pane sized to remaining height. Opening a followed stream should reveal the newest row without a second page scroll. Preserve the reading position while paused and test with the application header and 200% zoom.

### 08-04 · P2 risk · Download does not disclose that filters are excluded

Apply minimum error level and “failed”. The control still reads “Download” or “下载”. Its raw URL contains the attempt and stream but neither filter. An operator handing off a filtered excerpt could share unrelated lines. Evidence covers the generated link only.

**Retest** with distinct matching and nonmatching lines. Label the action “Download full log” and explain the scope while filters are active. Check the actual file against the selected attempt. Keep selection or a separate copy action available for excerpts.

### 08-05 · P2 · Expired logs still offer Download

Start with a nonempty summary and return 410 on switching to stdout. The [expiry notice](en-expired.png) and [Chinese version](zh-expired.png) report deletion while Download remains visible. The link consults the older list summary independently of the entry response.

**Retest** retention between list and entry requests. Suppress the action immediately for the expired stream, reconcile metadata and restore it only for a valid selection. Verify keyboard focus stays useful.

### 08-06 · P2 · Long searches silently drop the distinguishing suffix

Paste 256 x characters followed by UNIQUE. The URL holds 262 characters. The field and API request contain only 256. The [query parser](../../../../apps/web/lib/fleet-log-query.ts) caps values without a visible explanation in the [filters](../../../../apps/web/components/fleet/FleetLogFilters.vue). Shared searches can appear more specific than the executed query.

**Retest** pasted values and deep links at 255, 256 and 257 characters, including emoji. Explain the limit before applying a shortened query and keep displayed, shared and requested values consistent.

### 08-07 · P2 · Stream tabs lack arrow-key navigation

Focus Run log and press ArrowRight. Focus and selection both stay on Run log. The tablist presents ordinary buttons with tab roles. This adds navigation effort for keyboard users.

**Retest** with a named tablist, one tab stop, directional movement and linked panels, or use ordinary labeled toggle buttons. Confirm visible focus, activation and attempt preservation in both languages.

### 08-08 · P3 · A download error follows the user to another stream

Refuse the list probe for Run log, restore access, then open stdout successfully. The previous download error remains beside the new link.

**Retest** by changing stream and attempt after a refused probe. Clear or explicitly scope the message to the failed request. A delayed refusal must not attach to the next selection.

## Next session

- 2026-12-16 · Eight open findings. No product edits. Reproduce 08-01 on an authenticated current build with a controlled disconnect. Verify interrupted reads, server retention and downloaded file scope across roles.
- Exercise real clipboard copy and paste, touch scrolling, mobile keyboard, screen reader, zoom and contrast. Check earlier pages, large filtered gaps, throttling, long lines, truncated logs, permission loss and reconnect after requeue. Recheck the timeline return link. Next queued feature is 09 Flows.
