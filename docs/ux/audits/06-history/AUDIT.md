# 06 · Run history

[Audit ledger](../MASTER-PLAN.md) · [Design intent](../../redesign/RUN-HISTORY.md) · 2026-12-16 · main c774a679c · Blocked on live verification, unscored

Three priorities emerged. Repository, runner and requester selectors stayed closed across all 90 attempts. A retry awaiting approval produced a success message. Closing the inline inspector lost a pending cancellation. The full job page belongs to 07.

[English phone](en-390.png) · [Chinese phone](zh-390.png) · [English desktop](en-1440.png) · [Chinese desktop](zh-1440.png) · [Browser observations](results.json)

## Evidence and scope

The [probe](probe.cjs) mounts the [history page](../../../../apps/web/pages/%5Bproject%5D/fleet/index.vue), actual job client, filters, inline inspector, Vue Router and browser history. The [fixture](fixture.js) supplies 23 jobs including 21 failures, a running job awaiting approval and a completed job. It substitutes service responses, project events, grants, identities, translations, toast capture and a detail destination. The shell, budget banner, real authentication and backend were absent. Every browser request was fulfilled locally or aborted. No real cancellations or retries were submitted.

Chromium 145.0.7632.6 ran at 320, 390, 768, 1280 and 1440 CSS px, pairing English/light and Chinese/dark. Existing built CSS predates HEAD. These are resized desktop cases. The observed outcomes below repeated across all ten. Backend filtering and production navigation need separate verification.

| Journey | Evidence to preserve |
|---|---|
| Scan and inspect | Running appeared first on the current page. The first 20 summaries triggered no detail requests. Opening one fetched only that job. Both initial and expanded filter layouts had zero document overflow. |
| Scope the list | Needs attention plus Thread found the running request. Failed plus Schedule returned one row. A delayed Active response did not replace a newer Completed result. |
| Recover | Failed user-initiated filter loads removed the old table and exposed Retry. A later resync correctly emptied the attention view when the pending count reached zero. |
| Follow work | The completed run offered Review for PR 73. Removing grants hid ticket counts and retry, and disabled dispatch. |
| Confirm actions | Both cancellation and retry required confirmation. Cancellation initially reported the pending request accurately. |

## Findings and acceptance tests

### 06-01 · P1 · Three advanced filters cannot open

Open [More filters](filters.png). Activate repository, runner and requester using click, Enter and ArrowDown. Every trigger was enabled and remained aria-expanded=false in 90/90 attempts. The options counted in the baseline are page-wide and include the two native selects. No advanced selection reached the list query.

The [shared Select wrapper](../../../../apps/web/components/ui/select/Select.vue) forwards all props to Radix. Its compiled optional Boolean open defaults to false. Radix expects undefined to manage its own open state. In a [controlled comparison](comparison.json) on the 390 px English case, the probe passed undefined for open in memory only. All three menus opened and the query included east, r and a. This identifies a likely shared cause. Other pages require independent confirmation.

**Acceptance.** Let Radix manage open state when omitted and preserve explicitly controlled usage. Verify mouse, keyboard and touch selection, dismissal, clear, combined query and page reset. Retest other consumers under 46, starting with Ticket Detail type and priority.

### 06-02 · P1 · Pending retry is reported as requeued

Inspect a failed job, choose retry and confirm. The fixture returned a pending fleet.job.requeue approval. The captured toast was “Job requeued” or “任务已重新排队”. The [row remained Failed and offered retry again](retry-pending.png). The [controller](../../../../apps/api/src/fleet/jobs/fleet-jobs.controller.ts#L80) can return a pending approval. The [web client](../../../../apps/web/composables/useFleetJobs.ts#L85) declares only a dispatch result, and the [inspector](../../../../apps/web/components/fleet/FleetRunInspector.vue#L83) reports success after any resolved call. Actual execution and duplicate server requests were not tested.

**Acceptance.** Recognize the pending response, link to the correct approval and prevent repeat submission of the held action. Announce a requeue only after confirmation. Test immediate success, pending, denial, expiry, conflict and failed execution. Cross-check the full job page in 07.

### 06-03 · P1 risk · Closing the inspector loses a pending cancellation

Confirm cancellation on the running job. The [pending notice](cancel-pending.png) names cancel-hold and hides Cancel. Collapse and reopen the same row while the approval remains pending. [Cancel returns](cancel-reopened.png). The [request ID](../../../../apps/web/components/fleet/FleetRunInspector.vue#L27) belongs to the inspector instance, which the [page removes](../../../../apps/web/pages/%5Bproject%5D/fleet/index.vue#L278) on collapse. The test did not submit a second cancellation.

**Acceptance.** Recover pending cancellation by job and request ID on reopen, pagination, reload and another tab. Distinguish pending approval from cancellation requested and cancelled. Re-enable the action only when authoritative state allows it.

### 06-04 · P2 · Back loses filters, page and inspected row

Choose Failed, advance to page two, inspect job22, follow its job link and use browser Back. The list requested only size=20 and lost the expanded row. Before navigation it requested state=FAILED and current=2. The URL stayed /pulse/fleet for both list states. The [page](../../../../apps/web/pages/%5Bproject%5D/fleet/index.vue#L35) initializes local filters and page on mount. This reproduction uses Vue Router with a synthetic detail page.

**Acceptance.** Restore valid filter and page state on Back and Forward. Restore focus to the originating row and reopen the inspector when possible. When a live change removes the row or page, explain the fallback and keep the nearest valid position.

### 06-05 · P2 · Failed live refresh leaves an outdated approval badge

Filter by Needs attention and Thread. Resolve the pending count in the fixture, fail the subsequent approval-event refresh and retain the previous list. The error toast fired, but the badge still indicated an outstanding approval with no persistent stale notice or Retry. Resync corrected the list. The [error branch](../../../../apps/web/pages/%5Bproject%5D/fleet/index.vue#L84) distinguishes background and user-initiated refreshes.

**Acceptance.** Keep useful rows, display the last successful refresh and offer a persistent retry. Revalidate action eligibility before confirmation. Clear the stale indicator after recovery without moving focus.

### 06-06 · P2 · Keyboard focus falls back to the document

Press Enter on Cancel to reveal confirmation, on Clear filters to restore the list, or on Next to paginate. All three transitions left BODY focused. The triggering control disappears during each update.

**Acceptance.** Move focus to the confirmation heading or non-destructive option, return it to the trigger on dismissal, and announce the page or restored result count after navigation. Check Tab and Shift+Tab with a screen reader. Background refresh should not steal focus.

### 06-07 · P2 · Identically named repositories are indistinguishable in rows

The two fixture repositories share demo/web on east.example and west.example. The first two rows both showed “demo/web · Alex”. The [row formatter](../../../../apps/web/composables/useFleetDispatchOptions.ts#L48) omits the host. The [filter labels](../../../../apps/web/lib/fleet-repo-choices.ts) already disambiguate these names.

**Acceptance.** Use the same disambiguated label in results and filters. Keep unique names compact. Verify long hosts, missing names, mobile wrapping and clear identification before retry or cancellation.

## Reproduction

Run from the repository root with Node 22+, installed Bun dependencies, built CSS and local Chromium. The baseline overwrites screenshots and results. The comparison writes only comparison.json and leaves application source unchanged.

```sh
node docs/ux/audits/06-history/probe.cjs
node docs/ux/audits/06-history/probe.cjs --compare-open
cd apps/web
node_modules/.bin/jest --maxWorkers=2 --testPathPattern='fleet-jobs|useFleetJobs|fleet-job-state|fleet-job-labels|run-inspector|run-history|fleet-job-reasons' --silent
```

Nine suites and 138 tests passed. The browser probe records findings separately from its passing assertions. No product changes or post-fix verification were performed.

## Live verification · 2026-12-16

[Local koda-test evidence](../live/2026-12-16-koda-test.json) · v0.5.13 · 4f5ebe1f6 · Chromium · 390 px unless specified.

06-01 reproduced. At 390 and 1440 px, repository, runner and requester remained collapsed in 18 of 18 attempts using click, Enter and ArrowDown. The 16 options recorded per attempt are page-wide counts and do not establish that any popup opened.

## Next session

1. Confirm the shared selector failure in the authenticated Nuxt shell. Verify browser Back through the actual job route and check focus and scroll restoration.
2. Reconcile cancellation and retry IDs with Inbox on a disposable instance. Exercise state changes across tabs, denied actions, live refresh interruptions and real permission boundaries.
3. Cover touch, zoom, assistive technology, opposite locale/theme pairs, long labels, budget banner and large changing lists. Review and score after required checks. Next in queue is 07 Run inspector.
