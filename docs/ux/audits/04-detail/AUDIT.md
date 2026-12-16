# 04 · Ticket detail

[Audit ledger](../MASTER-PLAN.md) · 2026-12-16 · main c774a679c · Blocked on live approval and concurrency verification, unscored

**Two changes deserve priority.** Tell the reviewer when work is waiting for approval, and protect another person's changes when saving an edit. Both risks reproduced in every browser case. The browser captured misleading completion messages and stale outgoing data. Persistence and final approval outcomes need live verification.

[English phone](en-390.png) · [Chinese phone](zh-390.png) · [English desktop](en-1440.png) · [Chinese desktop](zh-1440.png) · [Deleted ticket](deleted-390.png) · [Recorded observations](results.json)

## Coverage

The [probe](probe.cjs) compiled the actual [ticket page](../../../../apps/web/pages/%5Bproject%5D/tickets/%5Bref%5D.vue), header, properties, transition dialog, activity, comments, editor, watch and linked work components. The [fixture](fixture.js) provided synthetic ticket data, permissions, service responses, project events, translation lookup, navigation links and Nuxt data hooks. It captured toast arguments. It did not render the toast host, app shell or destination pages. Network traffic was blocked. Built CSS predates HEAD.

Chromium 145.0.7632.6 ran English/light and Chinese/dark at 320, 390, 768, 1280 and 1440 CSS px. These ten desktop viewport cases sample language and theme together. All findings below appeared in all ten. No initial horizontal document overflow was measured.

| Journey | Evidence |
|---|---|
| Orient and inspect | The page showed the ticket reference, title, status, type and priority. A creation event appeared in Activity. The narrow layout offered a jump to status and properties. |
| Watch | Watch and unwatch changed aria-pressed to true and back to false. Actual notification delivery remains untested. |
| Linked work | Switching from Runs to Recent threads exposed the expected discussion link. The run targeted job1 and Dispatch carried PULSE-42 into PLAN. Removing grants hid dispatch and run links. |
| Transition | A refused Verify kept the status unchanged. The pending case is described below. A simulated successful Verify refreshed the chip to VERIFIED. |
| Editing | An ordinary failed save retained the edited title. Approval, concurrency and keyboard behavior need changes. |
| Attachments | No dedicated file upload control was found in the audited ticket detail, comment or Markdown surfaces. Link management is separate. Confirm any enabled integration before expanding scope. |

## Findings and acceptance tests

All findings are open. Each includes a proposed verification step for the fixed build.

### 04-01 · P1 · Pending requests produce completed-work messages

Return a pending approval summary for Verify, title save and Add Comment. The English toast calls were “Ticket updated successfully” twice and “Comment added”. Chinese returned equivalent completion text. The status was still CREATED, the old title remained and zero comments appeared. The edit form closed and the comment draft cleared. None of the three messages identified the pending request.

The [ticket endpoints](../../../../apps/api/src/tickets/tickets.controller.ts#L249) and [comment endpoint](../../../../apps/api/src/comments/comments.controller.ts#L77) can return [pending requests](../../../../apps/api/src/approvals/route/approval-pending.ts). The [edit handler](../../../../apps/web/pages/%5Bproject%5D/tickets/%5Bref%5D.vue#L228), [transition handler](../../../../apps/web/components/TicketActionPanel.vue#L115) and [comment handler](../../../../apps/web/components/CommentThread.vue#L109) proceed after resolved requests without checking the returned outcome.

**Acceptance.** Show a persistent pending state with a link to the specific approval. Keep submitted content recoverable and prevent accidental duplicate submission. Only report completion after the corresponding write is confirmed. Check approval, rejection, expiry, failed execution, reload and decisions made in another tab. Correlate request and resulting ticket or comment IDs. Reuse the decision rules from [01-01](../01-threads/AUDIT.md) and [03-02](../03-board/AUDIT.md). Review other gated mutations individually.

### 04-02 · P1 risk · A title-only save sends an older description

Start editing the title. Deliver a simulated resync with a different description and wait for updated action controls. Save the title. The outgoing patch included the original description, priority and type. The fixture deliberately refused this save to inspect the payload safely. No database overwrite was tested.

[The edit state](../../../../apps/web/pages/%5Bproject%5D/tickets/%5Bref%5D.vue#L215) captures all four fields on entry. The [service](../../../../apps/api/src/tickets/tickets.service.ts#L379) includes a supplied description in its update. This places an unrelated concurrent edit at risk.

**Acceptance.** Send only fields the editor changed. If someone else changed a field being edited, retain both values and offer a conflict review. With two users, change the title in A and description in B, save B then A, and verify both survive reload. Repeat with competing descriptions and delayed approval.

### 04-03 · P2 · Refused transitions discard the reason

Choose Verify, enter a reason and simulate refusal. The error was reported, but reopening Verify presented an empty field. [The panel](../../../../apps/web/components/TicketActionPanel.vue#L135) clears the dialog before awaiting the result.

**Acceptance.** Keep the reason and selected action on refusal, focus actionable feedback and prevent repeat submission during the request. Retrying must send the retained reason exactly once. On a conflicting state change, explain the new state and allow copying the text.

### 04-04 · P2 · Editing remains available after permission loss

Remove all synthetic grants and refresh allowed actions to an empty list. Run and dispatch links disappeared. Edit, the E shortcut and the new comment field remained available. This is a UI observation. No unauthorized write was attempted.

**Acceptance.** Apply the resolved project permissions to [Edit](../../../../apps/web/components/TicketHeader.vue#L115), the [shortcut](../../../../apps/web/pages/%5Bproject%5D/tickets/%5Bref%5D.vue#L353) and comment creation consistently. Exercise read-only, comment-only and edit-only users and a permission change during drafting. Preserve unsent text for recovery when possible.

### 04-05 · P2 · A deleted ticket still offers actions

After the permission change, emit a deletion event for the open ticket. The [deletion notice](deleted-390.png) appeared above Edit, Add Comment and the watch control. The [page](../../../../apps/web/pages/%5Bproject%5D/tickets/%5Bref%5D.vue#L383) continues rendering the ticket. A user can keep drafting against a deleted record.

**Acceptance.** Switch to a clearly labeled read-only snapshot, disable mutations and shortcuts, offer a route back to the board and preserve drafts for copying. Repeat while editing and with normal grants.

### 04-06 · P2 · Escape in the comment field cancels a separate ticket edit

Edit the title, type in the separate comment composer, then press Escape. The title editor closed in every case. The [page key handler](../../../../apps/web/pages/%5Bproject%5D/tickets/%5Bref%5D.vue#L353) cancels editing before checking the event target.

**Acceptance.** Scope cancellation to the relevant editor. Let the active control handle Escape first. Verify a comment, mention picker or modal can be dismissed without losing the ticket draft. Warn before discarding changed content.

### 04-07 · P2 · Enter during text composition triggers a save

Dispatch a synthetic Enter with isComposing set on the title textarea. A patch was attempted in each case. [The title handler](../../../../apps/web/components/TicketHeader.vue#L70) saves on Enter without checking composition. Actual IME behavior needs physical keyboard testing.

**Acceptance.** Commit a Chinese candidate without saving. A subsequent intentional Enter should save exactly once. Test composition, ordinary Enter and explicit Save in both locales.

## Reproduction

Run from the repository root with installed Bun dependencies, built CSS and local Playwright Chromium. Preserve previous artifacts before rerunning. The probe replaces its own screenshots and results.

```sh
node docs/ux/audits/04-detail/probe.cjs
cd apps/web
node_modules/.bin/jest --maxWorkers=2 --testPathPattern='[Tt]icket|[Cc]omment|[Aa]ssignee' --silent
```

53 suites and 648 tests passed. The browser probe asserts selected successful journeys and records defects separately. No product code changed.

## Next session

1. Reconcile all three pending operations with Inbox and persisted state on an isolated authenticated instance. Run the two-user conflict test. Record response IDs and outcomes.
2. Verify assignment, labels, links, comment edit/delete, real watch delivery, all role combinations, rejected transitions and actual run/dispatch navigation including return to the same ticket.
3. Check touch, screen reader, physical IME, zoom, opposite locale/theme pairs, long history, loading, missing and offline cases. Carry forward editor localization under [03-07](../03-board/AUDIT.md). Review the evidence before scoring. Next in queue is 05 Dispatch.
