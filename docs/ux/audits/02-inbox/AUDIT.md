# 02 · Inbox and approvals

[Ledger](../MASTER-PLAN.md) · [Design intent](../../redesign/INBOX.md) · 2026-12-16 · main c774a679c · Blocked on live approval verification, unscored

A reviewer can compare a ticket's previous and proposed values, inspect the stored input and decline one request. The main concern is what the interface communicates when the review deadline passes. A request can show 0:00 while both actions remain available. Prioritize reconciling that state before changing the layout.

## Evidence and boundaries

[English phone](en-390.png) · [English desktop](en-1440.png) · [Chinese phone](zh-390.png) · [Chinese desktop](zh-1440.png) · [Long comment](long-comment.png) · [Observations](results.json)

The [browser probe](probe.cjs) renders the Vue header, inbox, approval client, generic decision panel, ticket preview and controls. The [fixture](fixture.js) replaces network responses, counts, permissions, routing, translation lookup, events and polling. Chromium 145.0.7632.6 ran at 320, 390, 768, 1280 and 1440 CSS px in both themes. English used global scope and Chinese used project scope, giving 20 cases. These pairings sample both scopes but cannot isolate locale effects. Screenshots use desktop resizing and existing built CSS predating HEAD. The signed-in shell and real API were absent. All decisions were synthetic.

| Journey | Observation |
|---|---|
| Triage | The sooner deadline sorted first. Page 2 sent current=2. My requests sent mine=true. Project lists included the expected project ID. |
| Requester | The test user's own human-review request offered Cancel and hid Approve. |
| Review | Keyboard Enter opened the row. Original and proposed descriptions were visible. Expanded raw input caused zero document overflow in 20 cases. |
| Refresh failure | A simulated failed list refresh disabled Approve. A successful retry restored it. |
| Reject | A 2,001-character comment triggered validation. A subsequent valid rejection on a fresh future deadline produced one simulated POST and a linked settled status. |

## Findings and acceptance tests

All issues below are open. Reproduction confidence is high for this fixture. No changes have been applied.

### 02-01 · P1 risk · Expiry and available actions disagree

Open another user's pending ticket edit. Return a past expiry on the next detail read while the status is still pending, then refresh the list. All 20 cases showed 0:00 with Approve and Reject enabled. [Viewer actions](../../../../apps/web/lib/approval-requests.ts#L206) use status and actor. The [generic form](../../../../apps/web/components/approvals/ApprovalRequestPanel.vue#L59) disables buttons while busy. This leaves a reviewer unsure whether a decision still counts. The probe did not submit an expired request or test server enforcement.

**Proposed test.** At the deadline show “Checking request status”, suspend submissions and re-read authoritative state. Exercise clock skew, another reviewer deciding first, slow refresh and offline retry. Restore actions only after confirmation of eligibility. Display the settled outcome when known. Avoid inferring rejection or execution from the countdown.

### 02-02 · P2 · Collapsing a request loses the comment

Type "Please revise", collapse the open row and reopen it. The value was empty in 20/20 cases. The [inbox](../../../../apps/web/components/approvals/ApprovalRequestInbox.vue#L89) unmounts a panel whose [draft](../../../../apps/web/components/approvals/ApprovalRequestPanel.vue#L100) is local. A reviewer comparing two requests can lose their rationale.

**Proposed test.** Preserve an in-memory draft per request and signed-in identity while switching rows, or warn before discarding. Never transfer text to another request. Clear it on settlement, access loss and sign-out. Verify keyboard collapse and filter changes.

### 02-03 · P2 · Validation stays visible after correction

Enter 2,001 characters, click Reject and replace the text with a short reason. In 20/20 cases the error remained visible. The textarea lacked aria-invalid and aria-describedby, and focus remained on Reject. [Validation](../../../../apps/web/components/approvals/ApprovalRequestPanel.vue#L139) runs on submission. A reviewer can believe a valid correction is still rejected.

**Proposed test.** Show the 2,000-character limit, associate the error with the field, direct focus to it and clear the error once valid. Check the trimmed boundary at 2,000 and 2,001, both actions and screen reader announcements. Invalid input must result in zero writes.

### 02-04 · P2 · Settled comments widen the document

Reject with a 160-character unbroken token. The [decision history](../../../../apps/web/components/approvals/ApprovalRequestPanel.vue#L29) rendered a line wider than the viewport in 12/20 cases. The fixture's excess document width was 860 px at 320, 790 at 390 and 412 at 768. Neither desktop width overflowed. Long URLs and identifiers can push content beyond the screen.

**Proposed test.** Allow wrapping anywhere within history comments and long names. Keep copied values exact. Assert document width stays within all five viewports after settlement and reopening, including long URLs at 200% zoom in the actual shell.

### 02-05 · P2 · Focus falls back to the document

Activate Next page, then separately reject a request and wait for the linked outcome. Both transitions left BODY focused in 20/20 cases as the [pager](../../../../apps/web/components/approvals/ApprovalRequestInbox.vue#L447) or form disappeared. The probe used pointer activation here. Keyboard-only traversal and announcements remain to be checked.

**Proposed test.** Move focus to the new results heading after intentional paging and the updated request summary after a decision. Announce the result once. Check Enter, Space, Tab and Shift+Tab. Background refresh must preserve focus while the active control remains available.

## Reproduction

Run from the repository root with installed dependencies and built CSS. The probe overwrites its synthetic evidence. Preserve a copy before comparing builds.

```sh
node docs/ux/audits/02-inbox/probe.cjs
cd apps/web
node_modules/.bin/jest --maxWorkers=2 --testPathPattern='approval|inbox' --silent
```

34 suites and 564 tests passed. The browser probe checks expected controls and transport calls, and records suspected defects separately. Passing tests do not close these findings.

## Next session

1. On a disposable authenticated instance, wait through a real deadline and observe refresh, conflict handling and server outcome. Compare request IDs against [Threads 01-01](../01-threads/AUDIT.md) across two tabs. Separate decision status from applied work.
2. Verify global, project-only and denied access with matching and mismatched deep links, back/forward, count changes, delayed responses and more than 100 pending requests. Verify approval, cancellation, batch scope, budget and command-specific panels with safe fixtures.
3. Complete opposite locale/scope pairings, mobile keyboard and touch, 200% zoom, contrast and assistive technology checks. Reconcile the five issues, score and record the decision before remediation.
