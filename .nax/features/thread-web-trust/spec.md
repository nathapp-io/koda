# SPEC: Trust web reads through the next read

Closes: #666

## Summary

On a native thread’s web-exposure approval, show the retained unvouched titles and URLs. A reviewer can allow this call and trust the thread through the displayed read count. If some history may be missing, require explicit confirmation that the grant covers omitted entries too.

## Motivation

Allow currently resolves one request. Repeated prompts for the same reviewed content interrupt work. The exposure restored by #661 can remember trust, but Koda has no way to grant it. A new read must restore the guard and unseen destinations still need their own decision.

## Design

### Approach

Use the existing approval round trip. Sending a separate trust command would allow a grant to succeed after its associated answer expired. Keeping a second history store would increase retention. The chosen design keeps long threads usable by warning about missing entries and requiring confirmation. Disabling trust permanently after history rolls over would strand those threads.

A read is one event. Several search results can share its sequence number. A review covers all reads through N, including omitted results. Display N separately from the number of retained entries. Show “Trust until next read” alongside “Allow once” and “Deny”. Explain that this allows the pending call and that unseen URLs still ask. When coverage is uncertain show “Some results may be missing. Trust all reads through N, including those not shown?” with explicit Confirm and Cancel actions.

### Failure Handling

Invalid grants fail closed at both boundaries. A stale request cannot turn into an ordinary allow. A newer read alone leaves the original count valid. A newer grant cannot be rolled back. An unavailable snapshot leaves one-call controls usable. Keep the existing distinction between queued delivery and runner acknowledgement, with manual retry after rejection.

### Integration

Baselines locate existing code only. Implement the targets.

- Fleet (`packages/fleet-protocol/src/threads.ts`). Baseline: ThreadAnswerPayload accepts requestId with text or an allow/deny decision. Target: only allow admits the optional webTrust below. ThreadWebReview describes the optional webReview on approval_requested and pending approvals. The index already re-exports threads.
- Runner (`apps/runner/src/thread/thread-job-run.ts`). Baseline: consume passes session events to ThreadEventWriter, trackWeb keeps message and stop hooks, readAnswer discards extras and applyAnswer forwards replies. Target: retain the active native exposure, enrich answerable web asks and bind each grantable request to its final count, warning flag and expiry within that session. Discard bindings on resolution or session teardown. Verify before decoding ordinary answers. Preserve the ordinary synchronous and async paths.
- API (`apps/api/src/fleet/threads`). Baseline: thread-line.ts, pendingEntryOf and readPendingApprovals carry webExposure. Target: preserve optional validated webReview through to ThreadPendingApprovalDto. Baseline: DecideThreadApprovalDto and both route command handlers pass only decision to decide. Target: forward optional webTrust through both services and decisionPayload, including policy replay. Match against the scoped request inside the existing command transaction in prisma-chat-thread.repository.ts. Reuse the approve audit key for queued intent.
- Web (`apps/web`). Baseline: ThreadApprovalCard, ThreadReview, both thread detail pages and thread-controller.ts pass requestId and decision. Target: carry optional webTrust as a third argument end to end, including manual resend. Keep delivery.decision as allow or deny.
- Read-only dependencies in nax-agent 0.96.9 include WebExposure.snapshot(), unvouchedReads(), grant(grant, throughReadCount?) and native session.answer(requestId, reply). The #661 store already subscribes to exposure changes. The writer's bounded catalog illustrates byte budgeting. Use existing permission keys and locale conventions from common.md and web.md.

Example fragments for a search with multiple results. The request ID travels in the HTTP path and rejoins the command payload.

```json
{
  "webExposure": true,
  "webReview": {
    "readCount": 5,
    "incomplete": true,
    "reads": [
      {"seq": 5, "title": "Guide", "url": "https://example.org/guide"},
      {"seq": 5, "title": "FAQ", "url": "https://example.org/faq"}
    ]
  }
}
```

```json
{
  "decision": "allow",
  "webTrust": {"grant": "until-next-read", "throughReadCount": 5, "confirmOmitted": true}
}
```

For a complete list omit confirmOmitted. Use the same count and completeness for the runner binding and the emitted card. Treat possible eviction conservatively because an event may contribute many results. Limit metadata before serialization. Retain only sanitized display text.

Native decision sketch after validation, with a captured exposure and immutable binding. The synchronous accepted branch executes before the next turn continuation.

```ts
const status = session.answer(requestId, { decision: 'allow' })
if (status === 'accepted') {
  exposure.grant('until-next-read', binding.readCount)
}
```

## Out of Scope

- Persistent sandbox-escape grants require separate authorization design.
- Additional web-history storage and database schema changes are deferred to limit retention.
- Dependency upgrades and changes to nax guard rules are outside this feature.
- ACP grant support and trust outside the current native thread are excluded.
- Replacing #661 persistence or guaranteeing recovery from an unflushed crash is outside this change.
- No new permission key, independent trust endpoint or automatic approval policy is introduced.

## Stories

### US-001: Define the review and grant contracts

No dependencies. Workdir: `packages/fleet-protocol`.

**No-test:** Type declarations only. Verify using the package type-check script.

### US-002: Capture a bounded native approval review

Depends on US-001. Workdir: `apps/runner`.

Budget the optional review against the serialized approval event.

### US-003: Apply an accepted grant and restore it

Depends on US-002. Workdir: `apps/runner`.

Exercise the actual exposure guard with harmless synthetic assessments across a flushed restart.

### US-004: Ingest reviews and expose pending approval details

Depends on US-001. Workdir: `apps/api`.

Carry validated display data across the event fold and pending JSON reader.

### US-005: Validate, queue and audit both decision routes

Depends on US-004. Workdir: `apps/api`.

Retain existing route policy replay and requester checks. Validate against the pending row inside the command transaction.

### US-006: Refresh the committed API document

Depends on US-005. Workdir: `.`.

**No-test:** Generated documentation only. Verification uses `bun run generate` at repository root per common.md. Generated CLI output is untracked.

### US-007: Review reads and confirm omitted history

Depends on US-003, US-005. Workdir: `apps/web`.

Carry the captured grant through the existing page callbacks and controller. Render untrusted text with the existing invisible-character treatment.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts`
- `packages/fleet-protocol/src/index.ts`

**US-002**
- `packages/fleet-protocol/src/threads.ts`
- `apps/runner/src/thread/thread-job-run.ts`
- `apps/runner/src/thread/thread-event-writer.ts`
- `apps/runner/src/thread/web/thread-web-run.ts`
- `apps/runner/test/unit/thread-job-run-web-track.spec.ts`

**US-003**
- `apps/runner/src/thread/thread-job-run.ts`
- `apps/runner/src/thread/web/exposure-store.ts`
- `apps/runner/test/unit/thread-job-run-answer-safety.spec.ts`
- `apps/runner/test/unit/thread-job-run-web-open.spec.ts`
- `apps/runner/src/thread/session-factory.ts`

**US-004**
- `apps/api/src/fleet/threads/ingest/thread-line.ts`
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`
- `apps/api/src/fleet/threads/domain/pending-approvals.ts`
- `apps/api/src/fleet/threads/dto/thread.dto.ts`
- `apps/api/test/integration/fleet/thread-pending-approvals.integration.spec.ts`

**US-005**
- `apps/api/src/fleet/threads/thread-route.commands.ts`
- `apps/api/src/fleet/threads/workspace-thread-route.commands.ts`
- `apps/api/src/fleet/threads/thread-decision.ts`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`
- `apps/api/src/fleet/threads/dto/thread.dto.ts`

**US-006**
- `package.json`
- `openapi.json`

**US-007**
- `apps/web/components/fleet/threads/ThreadApprovalCard.vue`
- `apps/web/components/fleet/threads/ThreadReview.vue`
- `apps/web/lib/thread-controller.ts`
- `apps/web/pages/threads/[id].vue`
- `apps/web/pages/[project]/threads/[id].vue`

### Creates

**US-002**
- `apps/runner/test/unit/thread-web-review.spec.ts`

**US-003**
- `apps/runner/test/unit/thread-web-grant.spec.ts`

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — Constrain webTrust to allow and export ThreadWebReview and ThreadWebTrust.

**US-002**
- `apps/runner/src/thread/thread-job-run.ts` — Bind the final review to its active native request and release bindings with the session.

**US-003**
- `apps/runner/src/thread/thread-job-run.ts` — Validate grant-bearing answers before the ordinary decoder and grant only on accepted native answers.

**US-004**
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — Extend the exact pending entry property set with optional webReview while retaining the four existing required fields.
- `apps/api/test/integration/fleet/thread-pending-approvals.integration.spec.ts` — Exercise the review round trip alongside legacy rows.

**US-005**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — Cover grant success and refusal on both existing decision routes with exact statuses.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — Document optional webTrust alongside the existing decision enum.
- `apps/api/src/fleet/threads/threads.service.ts` — Forward the optional validated grant to the project command.
- `apps/api/src/fleet/threads/workspace-threads.service.ts` — Forward the optional validated grant to the workspace command.

**US-006**
- `openapi.json` — Regenerate the approval input and pending review schemas from the API DTOs.

**US-007**
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — Extend the exact approval key set with every review and confirmation string in both locales.
- `apps/web/tests/components/thread-approval-card.spec.ts` — Preserve the original controls for legacy cards and exercise trust and resend for enriched cards.
- `apps/web/lib/thread-types.ts` — Model optional webReview and webTrust while retaining binary delivery decisions.
- `apps/web/i18n/locales/en.json` — Supply English review, warning and confirmation labels.
- `apps/web/i18n/locales/zh.json` — Supply matching Chinese review, warning and confirmation labels.

### Seams

- US-002 → US-003. Feed approval_requested through the run's session iterator then dispatch THREAD_ANSWER and observe the native grant call once across replay.
- US-002 → US-004. Ingest the emitted webReview shape and inspect the returned pending approval.
- US-004 → US-005. Submit a grant against the persisted review through both HTTP routes and inspect createCommand.
- US-005 → US-007. Trigger the card through each thread page and capture the scoped HTTP body. Shared protocol exports are type-only.

## Acceptance Criteria

### US-001

1. [review] packages/fleet-protocol/src/threads.ts defines ThreadWebReview with readCount number, incomplete boolean and ordered reads of numeric seq and string title and url.
2. [review] packages/fleet-protocol/src/threads.ts defines ThreadWebTrust with literal grant `until-next-read`, numeric throughReadCount and optional literal true confirmOmitted.
3. [review] packages/fleet-protocol/src/threads.ts restricts optional webTrust in ThreadAnswerPayload to the allow variant while preserving the three legacy forms.

### US-002

1. [unit] Feed a webExposure true approval_requested with answerable omitted (native human ask) into a native ThreadJobRun with readCount 5 and trustedThrough 4. The emitted webReview lists the two unvouched seq 5 results in order with title and URL, readCount 5 and incomplete false.
2. [unit] A native approval_requested with answerable false, absent webExposure, absent exposure, unexposed state, zero reads, unsafe counts, decreasing seq values or trustedThrough equal to readCount emits no webReview.
3. [unit] At the 50-entry retained snapshot history cap (before filtering already trusted entries), webReview.incomplete is true even if every visible seq agrees.
4. [unit] When the unvouched result list is empty despite a positive untrusted count, webReview.incomplete is true without iterating up to readCount.
5. [unit] For 50 large multibyte results, the approval_requested JSON including newline fits THREAD_STREAM_LIMITS.lineMaxBytes by dropping oldest result entries first.
6. [unit] A byte-trimmed webReview carries incomplete true even when only part of a sequence was dropped.
7. [unit] When even an empty review would overflow an otherwise fitting approval_requested, emit the original approval_requested unchanged.
8. [unit] The emitted webReview URL for https://user:pass@example.org/docs?token=private#fragment is https://example.org/docs.
9. [unit] For invalid or non-HTTP(S) result URLs, or entries exceeding 200 title or 2000 URL Unicode code points after redaction and URL normalization, a single such result yields exactly {readCount: 1, reads: [], incomplete: true}.
10. [unit] An emitted webReview title containing a known redactSecrets fixture shows its redacted value.
11. [unit] An approval_resolved event releases the matching ThreadJobRun binding.
12. [unit] After session teardown the next native session starts with zero review bindings.
13. [unit] With 20 live bindings the 21st approval_requested emits no webReview.
14. [unit] An expired binding frees capacity before the next approval_requested.
15. [unit] With the retained list below capacity and sanitized entries fitting the event, a sequence gap still sets webReview.incomplete even when another sequence has duplicate results.

### US-003

1. [integration] With a live native review at 5, send THREAD_ANSWER with decision allow and webTrust {grant: "until-next-read", throughReadCount: 5}. A spy observes grant("until-next-read", 5) synchronously after session.answer(requestId, {decision: "allow"}) returns accepted and before the resumed tool continuation.
2. [integration] Replaying that THREAD_ANSWER after acceptance produces no second grant call.
3. [unit] An invalid webTrust including null, confirmOmitted other than literal true when present, extra keys, wrong grant, nonpositive or unsafe integer count, text or deny combination, or a count unequal to the bound count is rejected before session.answer.
4. [unit] An incomplete bound review without confirmOmitted true is rejected before session.answer.
5. [unit] An incomplete review with confirmOmitted true grants exactly its captured throughReadCount on acceptance.
6. [unit] A grant with missing (including byte-budget fallback), expired, foreign-session, resolved, unexposed, zero-read or ordinary request binding is rejected before session.answer.
7. [unit] If trustedThrough already exceeds the bound count or live readCount falls below it, THREAD_ANSWER rejects the stale grant.
8. [unit] On expired, cancelled, unknown or thrown session.answer the grant spy receives zero calls.
9. [unit] Ordinary allow and deny, including promise-returning legacy answers, leave trustedThrough unchanged.
10. [unit] With a sixth read arriving before acceptance of the count 5 grant, the resulting trustedThrough is 5.
11. [integration] After a WebExposure grant at live count 5 through 5, a synthetic Bash git push assessment returns no web-exposure ask.
12. [integration] After WebExposure trust through the current count, assessing web__fetch on an unseen HTTPS URL returns the unseen-url row.
13. [integration] Recording one more WebExposure read after trust restores the web-exposure ask on the same synthetic push.
14. [integration] After granting via THREAD_ANSWER and awaiting tracked stop, reopen the same thread from its temporary exposure store. A synthetic push still draws no web-exposure ask.
15. [integration] Opening another thread with independent WebExposure in the same store after the first grant still draws the push ask.

### US-004

1. [integration] Ingest an answerable approval_requested with webExposure true and the example webReview through the job stream. Fetching thread detail returns that exact review in pendingApprovals.
2. [integration] A delivery update on that request preserves its webReview on the next thread detail read.
3. [integration] Ingesting approval_resolved makes its review unavailable in pendingApprovals.
4. [unit] The thread-line parser and readPendingApprovals each discard only webReview on absent webExposure, malformed or extra fields, nonpositive or unsafe readCount, nonboolean incomplete, more than 50 reads, decreasing or out-of-range positive integer sequences, fractional or nonpositive seq values, or non-string titles or URLs.
5. [unit] The thread-line parser discards a supposedly complete webReview with zero entries, a gap between distinct seq values, 50 entries or final seq different from readCount.
6. [unit] The pending entry reader retains an incomplete webReview with zero reads and a positive readCount.
7. [unit] The review decoder rejects entries exceeding 200 title or 2000 URL Unicode code points, or URLs carrying credentials, query, fragment or a non-HTTP(S) scheme.
8. [integration] Fetching a different thread in the same project exposes none of the first thread’s webReview entries.
9. [unit] Generated ThreadPendingApprovalDto schema advertises webReview as optional alongside the original required fields.
10. [unit] readPendingApprovals discards a supposedly complete webReview with zero entries, a gap between distinct seq values, 50 entries or final seq different from readCount.

### US-005

1. [integration] POST /api/projects/{slug}/threads/{id}/approvals/{requestId} as the permitted requester with the confirmed example against its incomplete review returns 200 with policy hold disabled.
2. [integration] POST /api/threads/{id}/approvals/{requestId} as the workspace requester with a complete review and matching unconfirmed grant returns 200 with policy hold disabled.
3. [integration] For each successful POST a createCommand spy receives one THREAD_ANSWER for the current job and lease with exactly {requestId, decision: "allow", webTrust: {grant: "until-next-read", throughReadCount: 5}} plus confirmOmitted true inside webTrust only for the confirmed case.
4. [integration] On both routes parse the raw @Allow webTrust before policy hold and on replay. Reject null, extra nested fields, grant other than until-next-read, malformed count including nonpositive or unsafe integers, confirmOmitted other than literal true, or deny with webTrust as 400 using threads.input.
5. [integration] Both POST routes return 409 threads.noApproval for absent, expired, non-web or snapshotless pending entries or mismatched throughReadCount.
6. [integration] Both POST routes return 409 threads.noApproval when an incomplete review lacks confirmOmitted true.
7. [integration] A project POST without thread.answer permission returns 403.
8. [integration] A project caller with any-row thread.answer other than the live requester receives 409 threads.sessionOtherPrincipal.
9. [integration] A foreign workspace principal receives 404 from the thread.answer route for the POST on another owner’s review.
10. [integration] A request ID from another project produces zero createCommand calls against the current project’s thread.
11. [integration] With the POST held under policy (202 fixture), the createCommand spy records zero calls before policy approval.
12. [integration] Executing the approved held route while still valid forwards the original webTrust to createCommand.
13. [integration] Replaying the held route after resolution produces no createCommand invocation.
14. [integration] The transactional approve audit summary for a grant is exactly `queued until-next-read through 5 for req1 confirmedOmitted=true` for the confirmed req1 fixture.
15. [integration] A failure recording the grant audit rolls back the queued THREAD_ANSWER.

### US-006

1. [review] openapi.json components.schemas.ThreadPendingApprovalDto exposes the optional typed webReview response.
2. [review] openapi.json components.schemas.DecideThreadApprovalDto documents the optional webTrust request including confirmOmitted.

### US-007

1. [unit] Mount ThreadApprovalCard with two seq 5 results. It distinguishes readCount 5 from the two result titles and URLs displayed in order.
2. [unit] HTML and invisible control characters in webReview fields render as inert visible text using revealInvisible.
3. [unit] An eligible complete ThreadApprovalCard in either en or zh explains that trust allows this call through the displayed count and unseen URLs still ask.
4. [unit] For ordinary, legacy, previewOnly, expired, busy, queued or unauthorized cards the primary trust action cannot invoke decide.
5. [unit] Clicking Trust on incomplete webReview displays the localized warning covering all reads through N including omitted entries, before any submission.
6. [unit] Cancelling the omitted-history confirmation produces no decide invocation.
7. [integration] On /{project}/threads/{id} with permission and a complete review, clicking Trust calls the API post spy at /projects/{slug}/threads/{id}/approvals/{encodedRequestId} with {decision: "allow", webTrust: {grant: "until-next-read", throughReadCount: 5}}.
8. [integration] On /threads/{id} as owner with an incomplete review, clicking Trust then Confirm posts to /threads/{id}/approvals/{encodedRequestId} with the exact example body including confirmOmitted true.
9. [integration] Repeating Confirm in ThreadApprovalCard while the first POST is pending produces no second API call.
10. [unit] Changing requestId or any webReview field while confirmation is open prevents submission of that confirmation.
11. [unit] After a 200 submission is shown queued and runner delivery is subsequently rejected, clicking the newly available Retry on an unchanged ThreadApprovalCard resubmits the original grant including count and any confirmOmitted flag.
12. [unit] On a failed grant POST, ThreadApprovalCard surfaces the API refusal through extractApiError.
13. [unit] Allow once, bulk approve through ThreadReview and Deny post only the selected decision through decideApproval.
14. [unit] After a change to requestId or any webReview field, Retry cannot send the previously stored grant.
15. [unit] With a 202 thread.answer ApprovalRequestSummary from either route, ThreadApprovalCard displays the policy-pending state naming that request ID.
