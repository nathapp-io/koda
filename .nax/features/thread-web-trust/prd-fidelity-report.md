# PRD fidelity review for thread-web-trust

**Verdict** — PASS WITH NOTES  
**Phases run** — 1 of 9 (--phase 9: phases 1-8 skipped by request). Two independent reviews covered the spec before planning.

## Summary

Phase 9 matched 75 of 75 criteria across seven stories with no behavioral changes or orphan criteria. The planner stripped mechanism tags. Nine entries also changed punctuation or sentence case. US-001 and US-006 retain no-test routing for five review criteria. Their verification uses the package type-check and root generation command respectively. No terminal cleanup applies.

All seven dependency sets match, including the empty first set. All six feature exclusions survive. No story reverses an exclusion. The PRD targets feat/thread-web-trust-666. The spec carries Closes: #666.

## File roles and planning notes

All 29 declared context entries, two new files and 15 modification authorizations with reasons survived. No new file doubles as its own context. The planner added one useful existing reference to US-006, apps/api/src/fleet/threads/dto/thread.dto.ts. Six package directories match exactly. US-006 uses defaulted root commands and the full ruleset. Its spec explicitly selects the repository root for generating openapi.json, so the planner warning requires no change.

## Contracts and review corrections

The forward references ThreadWebReview, ThreadWebTrust, webReview, webTrust, readCount, throughReadCount, incomplete and confirmOmitted agree in the generated interfaces and criteria. The API-local input shape and response DTO use the same fields. Native session.answer takes the request ID and allow reply. WebExposure.grant takes the grant and captured count. The run must supply the grant call after acceptance, including the replay guard. The scoped POST paths already use the route gate and command transaction. Both page callbacks reach the controller and require the new grant argument. The policy hold case precedes runner queueing.

The approved confirmation for omitted history survives. The correction checks cover omitted answerable, sanitized lengths, gap validation at both API boundaries, any-row requester scope, stale retry, rejection and the 202 state. The existing exposure reader already rejects decreasing sequences. Unsafe integer counts still need the runner fallback. The installed nax 0.96.9 linter flags five review tags as nonblocking. Both stories have no-test routing.

## Criterion map

Each row maps a numbered criterion in spec.md to the same one-based position in prd.json. The last column excludes routine removal of the mechanism tag.

| Spec | PRD | Criterion | Drift |
| --- | --- | --- | --- |
| US-001.1 | US-001.1 | packages/fleet-protocol/src/threads.ts defines ThreadWebReview with readCount number, incomplete boolean and ordered reads of numeric seq and string title and url. | None |
| US-001.2 | US-001.2 | packages/fleet-protocol/src/threads.ts defines ThreadWebTrust with literal grant `until-next-read`, numeric throughReadCount and optional literal true confirmOmitted. | None |
| US-001.3 | US-001.3 | packages/fleet-protocol/src/threads.ts restricts optional webTrust in ThreadAnswerPayload to the allow variant while preserving the three legacy forms. | None |
| US-002.1 | US-002.1 | Feed a webExposure true approval_requested with answerable omitted (native human ask) into a native ThreadJobRun with readCount 5 and trustedThrough 4. The emitted webReview lists the two unvouched seq 5 results in order with title and URL, readCount 5 and incomplete false. | Punctuation or case only |
| US-002.2 | US-002.2 | A native approval_requested with answerable false, absent webExposure, absent exposure, unexposed state, zero reads, unsafe counts, decreasing seq values or trustedThrough equal to readCount emits no webReview. | None |
| US-002.3 | US-002.3 | At the 50-entry retained snapshot history cap (before filtering already trusted entries), webReview.incomplete is true even if every visible seq agrees. | None |
| US-002.4 | US-002.4 | When the unvouched result list is empty despite a positive untrusted count, webReview.incomplete is true without iterating up to readCount. | None |
| US-002.5 | US-002.5 | For 50 large multibyte results, the approval_requested JSON including newline fits THREAD_STREAM_LIMITS.lineMaxBytes by dropping oldest result entries first. | None |
| US-002.6 | US-002.6 | A byte-trimmed webReview carries incomplete true even when only part of a sequence was dropped. | None |
| US-002.7 | US-002.7 | When even an empty review would overflow an otherwise fitting approval_requested, emit the original approval_requested unchanged. | None |
| US-002.8 | US-002.8 | The emitted webReview URL for https://user:pass@example.org/docs?token=private#fragment is https://example.org/docs. | None |
| US-002.9 | US-002.9 | For invalid or non-HTTP(S) result URLs, or entries exceeding 200 title or 2000 URL Unicode code points after redaction and URL normalization, a single such result yields exactly {readCount: 1, reads: [], incomplete: true}. | None |
| US-002.10 | US-002.10 | An emitted webReview title containing a known redactSecrets fixture shows its redacted value. | None |
| US-002.11 | US-002.11 | An approval_resolved event releases the matching ThreadJobRun binding. | None |
| US-002.12 | US-002.12 | After session teardown the next native session starts with zero review bindings. | None |
| US-002.13 | US-002.13 | With 20 live bindings the 21st approval_requested emits no webReview. | None |
| US-002.14 | US-002.14 | An expired binding frees capacity before the next approval_requested. | None |
| US-002.15 | US-002.15 | With the retained list below capacity and sanitized entries fitting the event, a sequence gap still sets webReview.incomplete even when another sequence has duplicate results. | None |
| US-003.1 | US-003.1 | With a live native review at 5, send THREAD_ANSWER with decision allow and webTrust {grant: "until-next-read", throughReadCount: 5}. A spy observes grant("until-next-read", 5) synchronously after session.answer(requestId, {decision: "allow"}) returns accepted and before the resumed tool continuation. | Punctuation or case only |
| US-003.2 | US-003.2 | Replaying that THREAD_ANSWER after acceptance produces no second grant call. | None |
| US-003.3 | US-003.3 | An invalid webTrust including null, confirmOmitted other than literal true when present, extra keys, wrong grant, nonpositive or unsafe integer count, text or deny combination, or a count unequal to the bound count is rejected before session.answer. | None |
| US-003.4 | US-003.4 | An incomplete bound review without confirmOmitted true is rejected before session.answer. | None |
| US-003.5 | US-003.5 | An incomplete review with confirmOmitted true grants exactly its captured throughReadCount on acceptance. | None |
| US-003.6 | US-003.6 | A grant with missing (including byte-budget fallback), expired, foreign-session, resolved, unexposed, zero-read or ordinary request binding is rejected before session.answer. | None |
| US-003.7 | US-003.7 | If trustedThrough already exceeds the bound count or live readCount falls below it, THREAD_ANSWER rejects the stale grant. | None |
| US-003.8 | US-003.8 | On expired, cancelled, unknown or thrown session.answer the grant spy receives zero calls. | None |
| US-003.9 | US-003.9 | Ordinary allow and deny, including promise-returning legacy answers, leave trustedThrough unchanged. | None |
| US-003.10 | US-003.10 | With a sixth read arriving before acceptance of the count 5 grant, the resulting trustedThrough is 5. | None |
| US-003.11 | US-003.11 | After a WebExposure grant at live count 5 through 5, a synthetic Bash git push assessment returns no web-exposure ask. | None |
| US-003.12 | US-003.12 | After WebExposure trust through the current count, assessing web__fetch on an unseen HTTPS URL returns the unseen-url row. | None |
| US-003.13 | US-003.13 | Recording one more WebExposure read after trust restores the web-exposure ask on the same synthetic push. | None |
| US-003.14 | US-003.14 | After granting via THREAD_ANSWER and awaiting tracked stop, reopen the same thread from its temporary exposure store. A synthetic push still draws no web-exposure ask. | Punctuation or case only |
| US-003.15 | US-003.15 | Opening another thread with independent WebExposure in the same store after the first grant still draws the push ask. | None |
| US-004.1 | US-004.1 | Ingest an answerable approval_requested with webExposure true and the example webReview through the job stream. Fetching thread detail returns that exact review in pendingApprovals. | Punctuation or case only |
| US-004.2 | US-004.2 | A delivery update on that request preserves its webReview on the next thread detail read. | None |
| US-004.3 | US-004.3 | Ingesting approval_resolved makes its review unavailable in pendingApprovals. | None |
| US-004.4 | US-004.4 | The thread-line parser and readPendingApprovals each discard only webReview on absent webExposure, malformed or extra fields, nonpositive or unsafe readCount, nonboolean incomplete, more than 50 reads, decreasing or out-of-range positive integer sequences, fractional or nonpositive seq values, or non-string titles or URLs. | None |
| US-004.5 | US-004.5 | The thread-line parser discards a supposedly complete webReview with zero entries, a gap between distinct seq values, 50 entries or final seq different from readCount. | None |
| US-004.6 | US-004.6 | The pending entry reader retains an incomplete webReview with zero reads and a positive readCount. | None |
| US-004.7 | US-004.7 | The review decoder rejects entries exceeding 200 title or 2000 URL Unicode code points, or URLs carrying credentials, query, fragment or a non-HTTP(S) scheme. | None |
| US-004.8 | US-004.8 | Fetching a different thread in the same project exposes none of the first thread’s webReview entries. | Punctuation or case only |
| US-004.9 | US-004.9 | Generated ThreadPendingApprovalDto schema advertises webReview as optional alongside the original required fields. | None |
| US-004.10 | US-004.10 | readPendingApprovals discards a supposedly complete webReview with zero entries, a gap between distinct seq values, 50 entries or final seq different from readCount. | None |
| US-005.1 | US-005.1 | POST /api/projects/{slug}/threads/{id}/approvals/{requestId} as the permitted requester with the confirmed example against its incomplete review returns 200 with policy hold disabled. | None |
| US-005.2 | US-005.2 | POST /api/threads/{id}/approvals/{requestId} as the workspace requester with a complete review and matching unconfirmed grant returns 200 with policy hold disabled. | None |
| US-005.3 | US-005.3 | For each successful POST a createCommand spy receives one THREAD_ANSWER for the current job and lease with exactly {requestId, decision: "allow", webTrust: {grant: "until-next-read", throughReadCount: 5}} plus confirmOmitted true inside webTrust only for the confirmed case. | None |
| US-005.4 | US-005.4 | On both routes parse the raw @Allow webTrust before policy hold and on replay. Reject null, extra nested fields, grant other than until-next-read, malformed count including nonpositive or unsafe integers, confirmOmitted other than literal true, or deny with webTrust as 400 using threads.input. | Punctuation or case only |
| US-005.5 | US-005.5 | Both POST routes return 409 threads.noApproval for absent, expired, non-web or snapshotless pending entries or mismatched throughReadCount. | None |
| US-005.6 | US-005.6 | Both POST routes return 409 threads.noApproval when an incomplete review lacks confirmOmitted true. | None |
| US-005.7 | US-005.7 | A project POST without thread.answer permission returns 403. | None |
| US-005.8 | US-005.8 | A project caller with any-row thread.answer other than the live requester receives 409 threads.sessionOtherPrincipal. | None |
| US-005.9 | US-005.9 | A foreign workspace principal receives 404 from the thread.answer route for the POST on another owner’s review. | Punctuation or case only |
| US-005.10 | US-005.10 | A request ID from another project produces zero createCommand calls against the current project’s thread. | Punctuation or case only |
| US-005.11 | US-005.11 | With the POST held under policy (202 fixture), the createCommand spy records zero calls before policy approval. | None |
| US-005.12 | US-005.12 | Executing the approved held route while still valid forwards the original webTrust to createCommand. | None |
| US-005.13 | US-005.13 | Replaying the held route after resolution produces no createCommand invocation. | None |
| US-005.14 | US-005.14 | The transactional approve audit summary for a grant is exactly `queued until-next-read through 5 for req1 confirmedOmitted=true` for the confirmed req1 fixture. | None |
| US-005.15 | US-005.15 | A failure recording the grant audit rolls back the queued THREAD_ANSWER. | None |
| US-006.1 | US-006.1 | openapi.json components.schemas.ThreadPendingApprovalDto exposes the optional typed webReview response. | None |
| US-006.2 | US-006.2 | openapi.json components.schemas.DecideThreadApprovalDto documents the optional webTrust request including confirmOmitted. | None |
| US-007.1 | US-007.1 | Mount ThreadApprovalCard with two seq 5 results. It distinguishes readCount 5 from the two result titles and URLs displayed in order. | Punctuation or case only |
| US-007.2 | US-007.2 | HTML and invisible control characters in webReview fields render as inert visible text using revealInvisible. | None |
| US-007.3 | US-007.3 | An eligible complete ThreadApprovalCard in either en or zh explains that trust allows this call through the displayed count and unseen URLs still ask. | None |
| US-007.4 | US-007.4 | For ordinary, legacy, previewOnly, expired, busy, queued or unauthorized cards the primary trust action cannot invoke decide. | None |
| US-007.5 | US-007.5 | Clicking Trust on incomplete webReview displays the localized warning covering all reads through N including omitted entries, before any submission. | None |
| US-007.6 | US-007.6 | Cancelling the omitted-history confirmation produces no decide invocation. | None |
| US-007.7 | US-007.7 | On /{project}/threads/{id} with permission and a complete review, clicking Trust calls the API post spy at /projects/{slug}/threads/{id}/approvals/{encodedRequestId} with {decision: "allow", webTrust: {grant: "until-next-read", throughReadCount: 5}}. | None |
| US-007.8 | US-007.8 | On /threads/{id} as owner with an incomplete review, clicking Trust then Confirm posts to /threads/{id}/approvals/{encodedRequestId} with the exact example body including confirmOmitted true. | None |
| US-007.9 | US-007.9 | Repeating Confirm in ThreadApprovalCard while the first POST is pending produces no second API call. | None |
| US-007.10 | US-007.10 | Changing requestId or any webReview field while confirmation is open prevents submission of that confirmation. | None |
| US-007.11 | US-007.11 | After a 200 submission is shown queued and runner delivery is subsequently rejected, clicking the newly available Retry on an unchanged ThreadApprovalCard resubmits the original grant including count and any confirmOmitted flag. | None |
| US-007.12 | US-007.12 | On a failed grant POST, ThreadApprovalCard surfaces the API refusal through extractApiError. | None |
| US-007.13 | US-007.13 | Allow once, bulk approve through ThreadReview and Deny post only the selected decision through decideApproval. | None |
| US-007.14 | US-007.14 | After a change to requestId or any webReview field, Retry cannot send the previously stored grant. | None |
| US-007.15 | US-007.15 | With a 202 thread.answer ApprovalRequestSummary from either route, ThreadApprovalCard displays the policy-pending state naming that request ID. | None |
