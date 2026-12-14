# Spec Review — docs/specs/SPEC-approval-previews.md

**Reviewed against** Koda at `00d1f0bc1` on 2026-12-14

**Phases run** 1 of 9 (--phase 9: phases 1-8 skipped by request)

**Verdict** Ready after one sizing correction. No unresolved blockers or majors.

## Summary

Phase 9 traced 76 of 76 criteria to 78 final criteria across six stories with five dependency edges. All six workdirs, five exclusions, 27 declared context entries, six creates and three modification paths with reasons survived. The planner added one valid upstream test read. Five forward references were checked in criteria and interfaces. No cleanup story or static-only criteria were specified.

The native-codex-ds plan initially included 79 criteria. US-004 exceeded the 15-criterion gate. Its added fallback criterion is covered by extending criterion 12 to ambiguous and invalid inputs plus the escaped raw view already required in criterion 13. The correction changed only the US-004 acceptance list. All other authored criteria survive verbatim. Retain this correction on regeneration.

The other additions exercise existing failure handling. US-001 criterion 12 uses ticket.assign as the non-update example. US-005 criterion 14 verifies proposed-only rendering without live lookup. US-005 also reads the component test authored by US-004. This extra context entry is useful and brings the read list to five.

## Contracts and corrections

The interfaces and runtime criteria agree on ApprovalTicketSnapshot, captureTicketBefore, readTicketBefore, decodeApprovalPreview and ApprovalInputPreview. The GET detail controller passes the authenticated principal into the extended query. The project membership and ticket permission checks are new wiring with projectId and the same principal. The existing Inbox selection path reaches ApprovalRequestInbox.vue lines 170 and 259 and useApprovalInbox.ts line 110 with the selected ID. The thread expansion is a new call using action.id. No extra invocation paths were introduced by the planner.

The gate mock and constructor fixtures retain explicit modification permissions. MCP uses a key and number with nullable thread context. REST accepts scoped IDs. Close uses a string body. Other retained corrections cover snapshot project mismatch, the MEDIUM default, precise credential masking, nullable descriptions, manual navigation, and distinct arrival behavior before and during bulk submission.

## Scope preserved

- Keep approval policies, command registration, hashing and redemption semantics unchanged.
- Exclude historical reconstruction, backfill and live ticket comparisons.
- Exclude per-item decisions, editing frozen inputs and requesting revisions.
- Keep runner command cards, recurring grants and standing permission workflows independent.
- Exclude new assistant tools, global styling changes and new dependencies.

## US-001 — Capture original ticket fields

apps/api · 12 final criteria · Independent

| Spec criterion | PRD destination | Fidelity |
| --- | --- | --- |
| 1. [integration] S1. With PrismaApprovalRequestRepository.captureTicketBefore spied on the expanded typed RequestStore fixture, ApprovalGate.gate opening a pending assistant ticket.update calls it once with the created request. | US-001 / 1 | Exact |
| 2. [integration] S1. Repeating the identical pending ApprovalGate.gate call after a ticket edit leaves the capture call count at one. | US-001 / 2 | Exact |
| 3. [integration] A pending MCP assistant edit with null threadId and jobId for KOD-42 through ApprovalGate.gate persists an ApprovalTicketSnapshot with only submitted original fields, including a null description. | US-001 / 3 | Exact |
| 4. [integration] A REST ticket.update through ApprovalGate.gate resolves a CUID to the matching nondeleted ticket within the request project. | US-001 / 4 | Exact |
| 5. [integration] A REST status patch through ApprovalGate.gate captures the original status and submitted companion fields in one snapshot. | US-001 / 5 | Exact |
| 6. [integration] ApprovalGate.gate masks a Bearer credential in a captured title as `Bearer [masked]`. | US-001 / 6 | Exact |
| 7. [integration] ApprovalGate.gate stores the same frozen command input for an edit regardless of original title. | US-001 / 7 | Exact |
| 8. [integration] ApprovalGate.gate leaves a pending request without a snapshot for a missing, deleted, foreign or prefix-mismatched ticket. | US-001 / 8 | Exact |
| 9. [integration] ApprovalGate.gate skips capture for contradictory scope, malformed edits, redeem requests and non-update operations. | US-001 / 9 | Exact |
| 10. [integration] A snapshot write failure in ApprovalGate.gate rolls back the pending request. | US-001 / 10 | Exact |
| 11. [integration] Deleting a captured ApprovalRequest through the repository retention path leaves no associated snapshot. | US-001 / 11 | Exact |

## US-002 — Authorize historical detail

apps/api · 11 final criteria · US-001

| Spec criterion | PRD destination | Fidelity |
| --- | --- | --- |
| 1. [integration] S2. With readTicketBefore spied, GET /approvals/:id by an authorized viewer calls it once with the visible edit's request ID and project ID. | US-002 / 1 | Exact |
| 2. [integration] GET /approvals/:id after a later ticket change returns the opening values in details.ticketBefore. | US-002 / 2 | Exact |
| 3. [integration] An invisible request at GET /approvals/:id returns the same 404 as an absent request. | US-002 / 3 | Exact |
| 4. [integration] GET /approvals/:id skips readTicketBefore for invisible requests. | US-002 / 4 | Exact |
| 5. [integration] GET /approvals/:id omits ticketBefore if project access fails or ticket.read is denied for the authenticated principal. | US-002 / 5 | Exact |
| 6. [integration] GET /approvals/:id with access services spied checks ProjectAccessService.assertProjectMembership(projectId, principal) and PermissionService.can(principal, 'ticket.read', { projectId }) for the same authenticated viewer. | US-002 / 6 | Exact |
| 7. [integration] GET /approvals/:id after revocation omits previously visible ticketBefore. | US-002 / 7 | Exact |
| 8. [integration] GET /approvals/:id preserves the existing detail for legacy edits, mismatched snapshot projects and snapshot read failures. | US-002 / 8 | Exact |
| 9. [integration] GET /approvals/:id returns unchanged Bash and budget command detail fixtures. | US-002 / 9 | Exact |
| 10. [integration] GET /approvals excludes historical ticket values from summaries. | US-002 / 10 | Exact |
| 11. [unit] ApprovalRequestQueries.getDetail with only PrincipalRef and id returns no ticketBefore. | US-002 / 11 | Exact |

## US-003 — Decode frozen input safely

apps/web · 11 final criteria · Independent

| Spec criterion | PRD destination | Fidelity |
| --- | --- | --- |
| 1. [unit] decodeApprovalPreview maps one to twenty assistant ticket.create entries in thread and MCP wrappers (including null threadId and jobId) to ordered rows retaining type, title, description and effective priority. | US-003 / 1 | Exact |
| 2. [unit] decodeApprovalPreview counts two explicit HIGH and seven omitted assistant priorities as two HIGH and seven MEDIUM. | US-003 / 2 | Exact |
| 3. [unit] decodeApprovalPreview maps a REST ticket.create wrapper to one row counted as MEDIUM for omitted priority. | US-003 / 3 | Exact |
| 4. [unit] decodeApprovalPreview selects exactly submitted assistant or REST edit fields, preserving empty strings and explicit REST description nulls. | US-003 / 4 | Exact |
| 5. [unit] decodeApprovalPreview treats a transition patch containing status as an edit on ticket.transition.start. | US-003 / 5 | Exact |
| 6. [unit] decodeApprovalPreview maps a ticket.transition.close input with a nonblank string body to its reference and reason. | US-003 / 6 | Exact |
| 7. [unit] decodeApprovalPreview maps assistant and REST ticket.link.add inputs to ordered reference, URL and optional type tuples. | US-003 / 7 | Exact |
| 8. [unit] decodeApprovalPreview selects generic output for conflicting shapes, mismatched permissions, incomplete items or empty and oversized batches. | US-003 / 8 | Exact |
| 9. [unit] decodeApprovalPreview retains unrecognized fields in a labelled remainder on recognized operations. | US-003 / 9 | Exact |
| 10. [unit] decodeApprovalPreview represents nested arrays, empty containers, null, false and zero distinctly in generic output. | US-003 / 10 | Exact |
| 11. [unit] decodeApprovalPreview preserves the subtree at depth six as escaped display text without further tree expansion. | US-003 / 11 | Exact |

## US-004 — Review ticket batches and generic input in the Inbox

apps/web · 15 final criteria · US-003

| Spec criterion | PRD destination | Fidelity |
| --- | --- | --- |
| 1. [integration] S3. With decodeApprovalPreview spied, opening an ApprovalRequestInbox row invokes it with the loaded generic detail. | US-004 / 1 | Exact |
| 2. [integration] Opening a nine-ticket ApprovalRequestInbox row renders nine numbered type, priority and title rows in order. | US-004 / 2 | Exact |
| 3. [integration] ApprovalRequestInbox shows the two HIGH and seven MEDIUM count breakdown for the mixed batch. | US-004 / 3 | Exact |
| 4. [integration] ApprovalRequestInbox identifies the nine creations as one approval beside the existing controls. | US-004 / 4 | Exact |
| 5. [integration] ApprovalRequestInbox displays available project, requester and expiry context for a pending batch. | US-004 / 5 | Exact |
| 6. [unit] ApprovalInputPreview opens an initially collapsed description as formatted Markdown on keyboard activation. | US-004 / 6 | Exact |
| 7. [unit] ApprovalInputPreview renders a hostile description without executable markup, unsafe links or remote images. | US-004 / 7 | Exact |
| 8. [unit] ApprovalInputPreview makes invisible control characters visible in displayed ticket text. | US-004 / 8 | Exact |
| 9. [unit] ApprovalInputPreview toggles every description via Expand all and Collapse all. | US-004 / 9 | Exact |
| 10. [unit] After opening row four manually in ApprovalInputPreview, Previous item and Next item focus the adjacent expanded row in view within the review area. | US-004 / 10 | Exact |
| 11. [unit] ApprovalInputPreview disables the outward navigation control at each boundary. | US-004 / 11 | Exact |
| 12. [integration] ApprovalRequestInbox renders unknown nested fields as labelled values including array indices. | US-004 / 12 | Expanded fallback inputs |
| 13. [integration] ApprovalRequestInbox exposes one initially closed Show raw input disclosure with escaped pretty-printed frozen JSON for generic, Bash and budget requests. | US-004 / 13 | Exact |
| 14. [integration] ApprovalRequestInbox keeps the existing Bash and budget specialized views available. | US-004 / 14 | Exact |
| 15. [integration] ApprovalRequestInbox shows localized preview controls in English and Chinese. | US-004 / 15 | Exact |

## US-005 — Compare edits and review closures and links

apps/web · 14 final criteria · US-002, US-004

| Spec criterion | PRD destination | Fidelity |
| --- | --- | --- |
| 1. [integration] S4. Stub the approval detail client and open an edit in ApprovalRequestInbox. The client receives the selected request ID. | US-005 / 1 | Exact |
| 2. [integration] ApprovalRequestInbox initially pairs only submitted fields with authorized ticketBefore values in Compare view. | US-005 / 2 | Exact |
| 3. [integration] ApprovalRequestInbox switches between Original and Proposed for the same frozen edit without another detail request. | US-005 / 3 | Exact |
| 4. [unit] ApprovalInputPreview displays sanitized Markdown for both sides of a description edit. | US-005 / 4 | Exact |
| 5. [unit] ApprovalInputPreview labels a proposed empty string or REST null description as a clear operation. | US-005 / 5 | Exact |
| 6. [unit] ApprovalInputPreview distinguishes an original null description from missing history. | US-005 / 6 | Exact |
| 7. [integration] ApprovalRequestInbox shows Proposed alone with an unavailable notice for missing, partial or malformed originals. | US-005 / 7 | Exact |
| 8. [integration] ApprovalRequestInbox shows the reference and verbatim reason for a close request with a string body. | US-005 / 8 | Exact |
| 9. [integration] ApprovalRequestInbox presents each link's reference, wrapping URL text and supplied type together. | US-005 / 9 | Exact |
| 10. [integration] Switching ApprovalRequestInbox rows resets comparison and item selection to the new request's initial view. | US-005 / 10 | Exact |
| 11. [integration] ApprovalRequestInbox stays within the viewport at 390, 768 and 1440 CSS pixels with long URLs, expanded fenced code, comparisons and open raw JSON. | US-005 / 11 | Exact |
| 12. [integration] ApprovalRequestInbox submits one request decision for a nine-item batch only after explicit approval. | US-005 / 12 | Exact |
| 13. [integration] ApprovalRequestInbox presents comparison and operation labels in the selected English or Chinese locale. | US-005 / 13 | Exact |

## US-006 — Inspect input in thread review

apps/web · 15 final criteria · US-005

| Spec criterion | PRD destination | Fidelity |
| --- | --- | --- |
| 1. [integration] S5. With useApprovalInbox().get spied, the ThreadReview call trace from mounting multiple linked cards through expanding Review input consists solely of one lookup for the explicitly expanded action ID after activation. | US-006 / 1 | Exact |
| 2. [integration] S5. With ApprovalInputPreview spied, expanding a ThreadReview action passes the matching authorized detail to the shared component. | US-006 / 2 | Exact |
| 3. [integration] ThreadReview skips detail lookup for legacy actions with null approvalId. | US-006 / 3 | Exact |
| 4. [integration] ThreadReview retains masked text after denial or failed loading. | US-006 / 4 | Exact |
| 5. [integration] ThreadReview exposes no raw disclosure after denial or failed loading. | US-006 / 5 | Exact |
| 6. [integration] Retrying a failed ThreadReview detail load fetches the same action on explicit retry. | US-006 / 6 | Exact |
| 7. [integration] ThreadReview discards mismatched or late results after collapse, navigation, action replacement or unmount. | US-006 / 7 | Exact |
| 8. [integration] ThreadReview inspection of a batch through item navigation sends no decision. | US-006 / 8 | Exact |
| 9. [integration] ThreadReview exposes read-only structured detail on demand for each eligible card in bulk confirmation. | US-006 / 9 | Exact |
| 10. [integration] ThreadReview sends zero decisions when a new eligible action invalidates confirmation before submission. | US-006 / 10 | Exact |
| 11. [integration] ThreadReview sends only the frozen eligible IDs once each when another request arrives during successful bulk submission. | US-006 / 11 | Exact |
| 12. [integration] ThreadReview preserves existing decision restrictions for expired and unauthorized actions while detail is open. | US-006 / 12 | Exact |
| 13. [integration] ThreadReview keeps approval failures retryable through its existing decision controls. | US-006 / 13 | Exact |
| 14. [integration] ThreadReview stays within 390, 768 and 1440 CSS pixel viewports with expanded long descriptions and raw input. | US-006 / 14 | Exact |
| 15. [integration] ThreadReview renders accessible Review input and retry controls in both English and Chinese. | US-006 / 15 | Exact |

Reviewed PRD SHA-256 `c0ce2db8147ca6da42b1e10e32f3afcea7804db4a5367b04c2e8c204c0f86bb7`
