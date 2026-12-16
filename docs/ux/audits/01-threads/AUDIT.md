# 01 · Threads

[Audit ledger](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · [Design intent](../../redesign/THREADS.md)

**Blocked on authenticated runner verification, unscored.** The first pass addresses an existing conversation. The highest priority is whether a writer can unintentionally submit a held message twice. The browser demonstrated a second callback. Server behavior remains unverified.

## Evidence

[Probe](probe.cjs) · [Ten observations](results.json) · [390 px light](light.png) · [390 px dark](dark.png)

Chromium via Playwright 1.58.2 on macOS, desktop keyboard at 320, 390, 768, 1280 and 1440 CSS px in both themes, English. The probe compiles the checkout's ThreadComposer, ThreadTimeline, Textarea and Button with Vue and uses existing built CSS. The CSS build predates HEAD. It substitutes simple message rows, router hooks, confirmation, translation lookup and send responses. Attachments and MCP status are stubbed. Network requests are blocked. The screenshots show the component fixture after the third send attempt. They exclude the app shell, live events, real agent and mobile keyboard.

All ten cases retained "Retry this" after a simulated failure and had zero document overflow at the final measurement. The composer displayed send shortcuts and a pending request ID in both themes. Preserve those cues. The prior December 14 review called for a way to return to recent messages. Latest now exists and needs a focus check after activation.

## Findings

### 01-01 · P1 risk · Repeated submission while awaiting approval

**Observed in the fixture, high confidence in UI behavior, downstream impact unknown.** Type "Retry this", press Enter and simulate a failure. Click Send and return a pending approval. With the same draft and a visible pending ID, press Enter again. All ten cases invoked the send handler three times total, including twice for the held text. The displayed ID changed from request-2 to request-3 in the fixture.

[Composer](../../../../apps/web/components/fleet/threads/ThreadComposer.vue#L281) retains the draft and enables Send after the handler resolves. [Controller](../../../../apps/web/lib/thread-controller.ts#L425) generates a fresh client message ID per send invocation. The existing composer test AC-8 intentionally permits editing and sending again. The [new-thread design](../../redesign/THREADS.md) cautions against resending held messages. Confirm intended behavior for replies separately.

**Proposal for product review.** Keep editing available, link to the existing decision and guard unchanged pending text plus attachment IDs. If sending the same content twice is intentional, require an explicit action. Avoid locking unrelated drafts. First verify server deduplication, cancellation and expiry behavior.

**Acceptance.** Repeated Enter and click on unchanged pending content leave a single intended request. Edits survive resolution, rejection or expiry. Verify two tabs, reload, held images and real failure retry. Count requests and applied messages separately. Update AC-8 only after the decision.

### 01-02 · P2 · Shift+Enter jumps to the end

**Reproduced in 10/10 browser cases.** Enter abcd, place the caret after a, press Shift+Enter and type X. Expected `a\nXbcd`. Observed `a\nbcdX`. Authors editing multi-line instructions can inadvertently change the wrong sentence.

[Composer line 175](../../../../apps/web/components/fleet/threads/ThreadComposer.vue#L175) replaces the draft without restoring the selection. Prefer native newline behavior or restore the selection after Vue updates the value. Verify the exact expected string with a collapsed caret and a selected range, no send, no extra newline and unaffected IME composition.

### 01-03 · P2 · Latest drops keyboard focus

**Reproduced in 10/10 browser cases.** In a 70-row conversation scroll up, focus Latest and press Enter. The button disappears and document.activeElement becomes BODY. The keyboard reader loses a visible location.

[Timeline](../../../../apps/web/components/fleet/threads/ThreadTimeline.vue#L66) updates scroll position and removes the trigger. Return keyboard focus to the existing focusable transcript with a meaningful accessible name and preserve the scroll position. Verify the latest row remains visible, the next Tab follows reading order and incoming content never steals focus from the composer.

### 01-04 · P2 · Prompt suggestions lack a programmatic link

**DOM evidence in 10/10 cases. Assistive technology impact pending.** Type / with two prompts and press ArrowDown. The textarea has an active descendant pointing to revise and no aria-controls. The [sibling listbox](../../../../apps/web/components/fleet/threads/ThreadComposer.vue#L339) has no corresponding ID or accessible label. A reader may miss which option Enter will insert.

Give the list a stable ID and name, associate it with the textarea while open and expose the highlighted option consistently. Validate the chosen textbox/listbox pattern with a screen reader. Arrow keys should announce each option, Enter should insert once without sending, and Escape should close suggestions and clear stale references.

## Reproduction and verification

Run the first two commands from the repository root with installed Bun dependencies, built web CSS and local Chromium. The probe overwrites its synthetic artifacts, so preserve baseline evidence before retesting. It records observations and does not assert that defects are fixed.

```sh
node docs/ux/audits/check.cjs
node docs/ux/audits/01-threads/probe.cjs
cd apps/web
node_modules/.bin/playwright test -c tests/e2e thread-review-input-containment --output=/tmp/koda-ux01-browser2 --reporter=line
node_modules/.bin/jest --maxWorkers=3 --testPathPatterns='[Tt]hread' --silent
```

The isolated Playwright test passed expanded approval input containment at 390, 768 and 1440 px. The installed Jest runner selected 664 suites including 98 matching Thread by path, 8,088 tests passed. A worker required forced shutdown. These results cover existing assertions. No product fixes or post-fix verification have occurred.

## Next session

1. Use an authorized disposable Koda environment with test creator and read-only accounts. Confirm the build matches source. The default end-to-end config runs a forced database reset. Use an isolated expendable database for that suite. Do not target shared data.
2. Reproduce 01-01 through the actual controller and approval service. Compare request IDs, timestamps and executed message counts before and after refresh. Verify pending, denied, failed, retried, expired and mixed outcomes against Inbox.
3. Exercise personal, project and repository history, filters, pinning and new-thread setup. Switch audiences with unsent text and attachments. Check that access, files and drafts remain scoped. Check model, effort, mode, hosting and cost limits. Use opencode-go/deepseek-4.1-flash if available on the test runner. No live model was used in this pass.
4. Run a harmless synthetic conversation. Inspect long replies, activity, questions, queue, steer, stop, disconnect, reconnect, stale session, handoff, publish preview, move and archive. Verify read-only restrictions and draft recovery. Record task duration, errors and return navigation.
5. Test the actual shell, Chinese and English, long identifiers, mobile keyboard, touch, zoom, contrast and screen reader. Reconcile all four findings, score applicable dimensions and update the ledger before moving to Inbox.
