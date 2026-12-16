# 05 · Dispatch

[Audit ledger](../MASTER-PLAN.md) · [Guided dispatch design](../../redesign/GUIDED-DISPATCH.md) · 2026-12-16 · main c774a679c · Blocked on live conflict and approval verification, unscored

Prioritize distinguishing a confirmed open pull request from a failed conflict check, preventing repeat submissions while approval is pending, and making it clear which submission an outcome belongs to. Dispatch correctly links to the Inbox for held work. That link can be replaced by another submission or remain under a different task.

[English phone](en-390.png) · [Chinese phone](zh-390.png) · [English desktop](en-1440.png) · [Chinese desktop](zh-1440.png) · [Browser observations and request bodies](results.json)

## Scope and evidence

The [probe](probe.cjs) mounts the actual [page](../../../../apps/web/pages/%5Bproject%5D/fleet/dispatch.vue), job and option clients, form validation, ticket and spec pickers, profile controls, runner placement, schedule dialog and result component. The [fixture](fixture.js) substitutes Nuxt hooks, the transport, permissions, error class, navigation links, translations and toast capture. It omits the shell and budget banner. Existing built CSS predates HEAD. Network requests were blocked. No jobs, approvals or schedules were created.

Chromium 145.0.7632.6 ran English/light and Chinese/dark at 320, 390, 768, 1280 and 1440 CSS px. These ten desktop viewport cases sample language and theme together. Findings 05-01 through 05-06 appeared in all ten. The separate timing experiment has a narrower scope.

| Journey | Result to preserve |
|---|---|
| Ticket → Plan | Replayed the PULSE-42 query captured in [04](../04-detail/results.json). Ticket and feature survived. Two demo/web repositories had distinct host labels and neither was silently selected. |
| Spec discovery | The matching spec was selected automatically. Case-insensitive search preserved it. Switching repositories dropped the old path. Failed discovery allowed a manual path. |
| Cost and placement | After validation settled, 10,001 produced an error and zero calls. An empty pin reopened advanced settings. The corrected 3.25 limit and recommended web profile reached the transport. Returning to automatic placement removed the pin. |
| Review and Fix | Both sent PR 73 without ticket references, feature, ref or spec. They retained the spending limit and profile. |
| Conflict and retry | A confirmed running job linked to its inspector. Editing the feature removed an earlier conflict prompt. Only the explicit PR confirmation sent acknowledgeOpenPr. |
| Scheduling | Implement with a linked ticket hid scheduling. Removing the ticket opened scheduling with the edited feature. Escape closed it without another dispatch. Saving and recurrence are covered by 23. |
| Layout and access | No initial page overflow. Revoking dispatch access hid the form. The prior job link remained. Job-read authorization must be checked separately. |

## Findings and acceptance tests

All findings are open. Priorities reflect the user impact if reproduced in live operation.

### 05-01 · P1 · A failed job lookup becomes a claim that a PR exists

Submit Implement with PULSE-42, return a generic conflict with code 409, then fail the active-job lookup. The UI offered [open-PR confirmation](lookup-failed.png). No evidence of an open PR was returned. The [conflict handler](../../../../apps/web/pages/%5Bproject%5D/fleet/dispatch.vue#L183) converts a failed lookup to null and infers an open PR from the command and ticket list. The [service](../../../../apps/api/src/fleet/jobs/fleet-jobs.service.ts#L99) checks for PRs separately from active-job conflicts.

**Acceptance.** Identify the conflict from a confirmed reason and show only affected references. When classification fails, explain that the cause could not be verified and offer a read-only retry. Do not present acknowledgement for an unknown conflict. Test an actual active job, an open PR on one of several tickets, failed lookup, delayed response and changed target.

### 05-02 · P1 risk · Pending dispatch can be submitted again

Start Plan, return hold-2 and activate the same button again without changing the committed payload. The second identical request reached the fixture and the link changed to hold-3. [Pending state](pending.png) shows the ordinary Start planning button and the approval link. The [busy guard](../../../../apps/web/pages/%5Bproject%5D/fleet/dispatch.vue#L168) ends when the transport resolves. The probe establishes repeated client calls. Server deduplication, duplicate execution and any cost impact remain unverified.

**Acceptance.** Make View approval the primary action for unchanged pending work. Keep a stable request reference and preserve editing. Exercise Enter, repeat clicks, refresh, two tabs, expiry and rejection. Reconcile request and job IDs with Inbox before claiming that work ran. Coordinate with [01-01](../01-threads/AUDIT.md), [03-02](../03-board/AUDIT.md) and [04-01](../04-detail/AUDIT.md).

### 05-03 · P1 · Previous results appear under a different action

After a held Plan, switch to Review PR and enter 73. [The Plan approval link remains under Review PR](changed-target.png). After a queued Review, switch to Fix. The earlier job link remains without identifying which command created it. The [revision watcher](../../../../apps/web/pages/%5Bproject%5D/fleet/dispatch.vue#L217) clears conflicts but retains the result. A user may believe the new action was already submitted.

**Acceptance.** Separate the last submitted task from the editable draft. Label results with action, repository, ticket or PR, cap and ID, or move prior outcomes to accessible history. Check changes during a slow submission and after settlement. Remove outdated ticket-prefill guidance when switching to PR work.

### 05-04 · P2 · A typed ticket can be left out of a submission

With PULSE-42 selected, type PULSE-43 and click Start planning without pressing Enter or choosing the suggestion. The [visible draft](pending.png) remained in the field. The body contained only PULSE-42. The [picker](../../../../apps/web/components/fleet/TicketPicker.vue#L39) commits on Enter or selection. Typed text may represent an unfinished search, so automatically linking the first match could also be wrong.

**Acceptance.** When text remains, ask the user to add or discard it before submission. Provide a visible Add action for exact references. Confirm the final ticket list and test partial queries, unavailable suggestions, duplicate references and touch input.

### 05-05 · P2 · Disabled runners remain selectable

Open advanced settings, choose Pin and select the runner marked disabled. The disabled ID reached the client transport. The test supplied a refusal and the spending limit survived. [Runner labels](../../../../apps/web/pages/%5Bproject%5D/fleet/dispatch.vue#L157) explain status but [options](../../../../apps/web/components/fleet/NativeSelect.vue#L10) remain selectable. The [placement rules](../../../../apps/api/src/fleet/jobs/placement-rules.ts#L21) classify disabled as a permanent mismatch and the [service](../../../../apps/api/src/fleet/jobs/fleet-jobs.service.ts#L107) refuses it.

**Acceptance.** Keep disabled runners identifiable but unavailable for new pins. Explain how to switch to a ready runner or automatic placement. Treat temporarily offline runners separately. Revalidate a previously selected runner when availability changes.

### 05-06 · P2 · Validation leaves focus on the document

Enter 10,001 for Max cost, click Submit and allow validation to finish. An inline error appeared, but BODY held focus in all ten pointer cases. The error was within the sampled viewport. Keyboard-only traversal and screen reader impact still need verification.

**Acceptance.** Focus the first invalid control or an accessible summary. Preserve visible input and announce the reason. Check invalid cost, missing spec and collapsed runner settings. Verify no request is sent until a valid explicit submission.

### 05-07 · P2 risk · An immediate correction can change an in-flight submission

A [separate timing probe](timing.cjs) at 390 px activated Submit with 10,001 already marked invalid, then programmatically changed the field to 3.25. In the zero-delay trial, the input event ran while Submit was disabled, about 0.4 ms after activation. The synthetic transport received a 3.25 request without a second click. The five delayed trials sent nothing. See [timing data](timing.json). This is a synthetic race with one sample per delay. Ordinary typing, real hardware and server impact are unverified.

**Acceptance.** Validate an immutable snapshot or cancel submission if the form changes during validation. Exercise delayed validation, paste and autofill. An invalid original submission must require a fresh explicit action after correction.

## Reproduction

Run from the repository root with Node 22+, installed Bun dependencies, built web CSS and local Playwright Chromium. Preserve previous artifacts before rerunning. The probes replace their own evidence. Timing results may vary.

```sh
node docs/ux/audits/05-dispatch/probe.cjs
node docs/ux/audits/05-dispatch/timing.cjs
cd apps/web
node_modules/.bin/jest --maxWorkers=2 --testPathPattern='[Dd]ispatch|[Tt]icket-[Pp]icker|[Ww]ork-[Pp]rofiles' --silent
```

17 suites and 214 tests passed. Assertions cover selected journeys. Recorded findings remain open. No product changes were made.

## Next session

1. On an isolated authenticated environment reconcile approval IDs, active-job conflicts and open-PR response shapes. Verify retry and duplicate handling without starting chargeable work.
2. Check the real budget banner, paused scopes, unavailable explicit repository, delayed discovery, profile overrides, runner labels, placement changes, denied access, navigation to Inbox and return from job history. Dispatch uses profiles and runner placement on this page. No separate model selector was found.
3. Complete keyboard, assistive technology, zoom, real touch and opposite theme/language pairings. Score after required checks. Next in queue is 06 Run history.
