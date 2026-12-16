# 07 · Run inspector

[Master index](../MASTER-PLAN.md) · 2026-12-16 · main c774a679c · Blocked on live verification, unscored

A project operator opening a run from [history](../06-history/AUDIT.md) needs to know whether intervention is safe. A late response reversed a failure on screen. Retry hid a pending approval behind an exception. Cancel remained available while cancellation was already pending.

[Phone EN](en-390.png) · [Phone ZH](zh-390.png) · [Desktop EN](en-1440.png) · [Desktop ZH](zh-1440.png) · [Browser observations](results.json)

## Evidence and scope

The [probe](probe.cjs) mounted the [job page](../../../../apps/web/pages/%5Bproject%5D/fleet/jobs/%5Bid%5D/index.vue), Vue Router, job client and child views with a [synthetic service](fixture.js). It supplied project events, permissions, identities, translations, toasts, API and log responses. The app shell, budget banner and configuration views were excluded. Browser requests stayed local. No real jobs or rulings were submitted.

Chromium 145.0.7632.6 ran at 320, 390, 768, 1280 and 1440 CSS px with English/light and Chinese/dark. Built CSS predates HEAD. These resized desktop runs used pointer interaction and synthetic input. Reproduce from the repo root with `node docs/ux/audits/07-inspector/probe.cjs` using installed dependencies, Chromium and built CSS. Related Jest coverage passed 395 tests in 28 suites.

Preserve the two connected story nodes, attempt-specific log link, visible agent output truncation marker and confirmation before cancelling. Finish on a draft PR linked to the exact approval and disabled repeat submission. Use that pattern below. Clicking the ruling keyword selector left it collapsed in all ten runs. Track that under [06-01](../06-history/AUDIT.md#06-01--p1--three-advanced-filters-cannot-open) to avoid double counting.

## Findings and acceptance tests

### 07-01 · P1 · An older refresh restores Cancel after failure

Hold a running snapshot, resync again with FAILED, wait for Retry, then release the first response. Cancel returned enabled in 10/10 cases. The page assigns each response on arrival in reloadSilently. An operator can act on obsolete state.

**Retest** with reversed response order and an intervening mutation. Only the newest applicable snapshot may update status, related data and actions. Recheck an open confirmation before submitting.

### 07-02 · P1 · Retry hides an approval request behind an error

Click Retry once on a failed run. The [controller](../../../../apps/api/src/fleet/jobs/fleet-jobs.controller.ts) allows a pending approval. The [client](../../../../apps/web/composables/useFleetJobs.ts) assumes a dispatch result and the page applies its missing job. All ten cases reported “Cannot read properties of undefined (reading 'id')”. A user could retry again without knowing a request exists. Compare the different success message in 06-02.

**Retest** with pending, denied and immediate responses. Show a durable link for pending requests, prevent repeat submission across reloads and show placement only for a real dispatch. Align confirmation with history before submitting a potentially billable retry.

### 07-03 · P1 risk · Cancel stays available through two pending states

Confirm Cancel. The toast correctly names the pending approval, but the button remains enabled. Separately supply cancelRequestedAt on the next running snapshot. The pending label and enabled Cancel coexist in all ten cases. Duplicate server effects remain unverified.

**Retest** both stages across refresh and a second tab. Show the linked approval or cancellation status, allow no duplicate submission, and restore the action only after a refusal or expiry when the job remains eligible.

### 07-04 · P2 · A live refresh erases an unsent ruling

Type “Reviewed the failing test” on draft PR 73, item A. Trigger resync with unchanged data and a 120 ms rulings fetch. [Open items](../../../../apps/web/components/fleet/FleetJobOpenItems.vue) unmounts the form during loading. The reason returned empty in 10/10 cases.

**Retest** with focus and selection inside the reason. Preserve the draft by job and item across background reloads and failures. If another reviewer settles it, retain copyable text and explain why submission is disabled.

### 07-05 · P2 · A failed timeline reads as empty

Fail the initial event request, then open Timeline. A temporary error is followed by “No events yet” alongside an attempt log. The [timeline](../../../../apps/web/components/fleet/FleetJobTimeline.vue) offers no retry. Operators cannot distinguish lost connectivity from an idle run.

**Retest** with first-load failure, recovery, successful zero rows and a later paging failure. Keep an inline error and Retry until recovery, preserve known rows and reserve empty copy for successful loads.

### 07-06 · P2 · Mobile timestamps crowd out the event

At 320 px the fixed step and timestamp columns leave 48 px for the event. “Assigned to Running” breaks midword over three lines in [English](en-timeline.png). [Chinese](zh-timeline.png) also takes three lines. At 390 px the description gets 118 px.

**Retest** a compact metadata line above a full-width event on narrow screens. Check long reasons, folded time ranges, both locales and 200% zoom for readable order, intact words and no horizontal scrolling.

## Next session

- 2026-12-16 · Six findings open. No product changes. Repeat on a current authenticated build with controlled approval outcomes and delayed responses. Confirm server deduplication, cross-tab settlement and real toast wording.
- Check read-only roles, permission changes, keyboard and assistive technology, analytics, configuration jobs, bundle expiry and recovery on reconnect. Verify the shared selector separately. Follow the attempt link into 08 Log viewer.
