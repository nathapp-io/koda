# SPEC: Structured approval previews for Inbox and Threads

Closes: #645

## Summary

Show reviewers the exact scope of a pending ticket operation in the Inbox and in thread assistant actions. One request can contain up to twenty ticket creations. Readers can compare, expand and navigate those items without deciding. The existing request remains the unit of approval. Preserve access to the authorized frozen JSON and show the original values of changed fields for newly captured updates.

## Motivation

A reviewer checking nine proposed tickets currently sees one escaped JSON value under `args` in the Inbox. The thread shows a text preview. Neither makes it easy to spot the high-priority item, compare an edit or distinguish a nine-ticket request from nine independent decisions. PR #650 supplies the review navigation and decision controls. This feature supplies the evidence those controls act on.

## Design

### Approach

One read-only preview serves both surfaces. Preserve the request as the decision boundary. Store a sparse snapshot alongside new updates and use the authorized detail response for comparisons.

### Review layout

```text
Create 9 tickets                         1 decision
Koda · requested by Mei · expires in 12 min
2 High   7 Medium                         Expand all
Previous item           1 of 9             Next item
▸ 1  BUG    High      Save fails on reconnect
▾ 2  TASK   Medium    Document recovery steps
     What
     Restore the unsent draft before retrying.
…
▸ Show raw input
Approve creation of 9 tickets
[Reject]                                  [Approve]
```

The scope line sits beside the existing decision area. The controls belong to the parent. Keep request navigation outside item navigation. All rows stay visible in input order. Previous and Next move focus to the adjacent row, expand it and scroll within the review area. Stop at either end. Opening a disclosure selects its row. Expand all becomes Collapse all. On narrow screens stack metadata, controls and comparison columns. Use existing theme tokens, textual priority labels, native keyboard controls, visible focus and localized English and Chinese plural/count strings.

```text
Update KOD-42                 [Compare] [Original] [Proposed]
Field                Original at request time       Proposed
Priority             Medium                         High
Description          Reconnect fails                Clear description
```

Compare is the initial view with a complete snapshot. Render both descriptions safely. Show only submitted fields, including unchanged values if explicitly submitted. Without original values show Proposed plus “Original values unavailable” and omit comparison controls. A missing key differs from an explicit empty string or REST null, both of which clear the description. Close shows the reference and reason. Link operations pair each reference with its URL and optional link type. Display URLs as wrapping text.

### Integration

**Baseline** at `00d1f0bc1`. The assistant executor gates a wrapper containing projectId, threadId, jobId and args (MCP supplies null threadId and jobId). REST controllers freeze slug plus operation fields. ApprovalRequestDetail exposes permissionKey and input, with optional enrichment through details. It has no reliable tool discriminator. Use both permission and exact payload structure. The following table defines the proposed decoder.

| Permission | Assistant args | REST input | Preview |
| --- | --- | --- | --- |
| ticket.create | tickets array of type, title, optional description and priority | slug, ticket | ordered rows with priority counts, default MEDIUM |
| ticket.update | ref and submitted edits | slug, ref, patch | edit comparison |
| ticket.transition.* | none | slug, ref, patch containing status | edit comparison including status |
| ticket.transition.close | none | slug, ref, body (nonblank reason string) | closure |
| ticket.link.add | links array of ref, url and optional linkType | slug, ref, link | link rows |

**Target · capture**. ApprovalGate.openRequest currently reuses pending requests and creates a new row inside a transaction before recording its event. Extend that transaction after creation for non-redeem assistant and REST edits only. A new Prisma ApprovalTicketSnapshot has requestId String primary key referencing ApprovalRequest.id with cascade delete, projectId String, ticketId String and before Json. Add the inverse optional relation. Keep Prisma work in PrismaApprovalRequestRepository. Assistant references require KEY-number. Match a nondeleted ticket in the request project by scoped ID (REST only) or by that project's key and number as in findTicketScoped. Reject contradictory wrapper identity. Copy only submitted title, description, priority, status and type keys that the operation supports, preserving nulls and masking secrets in text with the existing masking policy. This is a point-in-time read during opening. Preserve the command input, hash, duplicate identity and replay contract. No backfill.

**Target · detail**. ApprovalRequestsController.get currently calls ApprovalRequestQueries.getDetail(principalRef, id). Extend with an optional third KodaPrincipal argument supplied from the same authenticated request. ProjectAccessModule is an available provider source for ProjectAccessService in ApprovalEngineModule. Add new authorization calls in getDetail for snapshot enrichment. After existing visibility checks, use the authenticated principal for project membership enforcement and ticket.read in the same project. Require a successful project access check and an allowed permission decision. Preserve command enrichment. For an authorized matching snapshot merge a reserved details.ticketBefore object keyed by submitted fields. Example response fragment for a priority-only edit follows.

```json
{"details":{"ticketBefore":{"priority":"MEDIUM"}}}
```

A missing principal or failed check omits enrichment. Keep this within the open details record of GET /approvals/:id. List rows remain summaries. Preserve invisible-request 404 behavior.

**Target · shared presentation**. ApprovalRequestPanel currently uses inputFields(input) to stringify nested generic values. Use a new pure decoder and ApprovalInputPreview for the generic branch. Keep one closed raw disclosure per authorized detail, including specialized panels. Render an accessible labelled tree for unknown inputs and additional fields, with explicit indices, empty containers, false, zero and null. At depth six show the remaining subtree as wrapped escaped text. Treat headings and values as untrusted. Use existing image-free sanitized Markdown for descriptions and reveal invisible characters in display text. Keep the server-provided frozen input intact in the escaped raw view. Constrain grid children and preformatted blocks to the card and wrap long tokens.

**Target · threads**. ThreadReview keeps inactive ThreadActionCard instances mounted. Offer “Review input” on linked actions, including preview-only cards in bulk confirmation. Add a new detail lookup to ThreadActionCard on explicit expansion with useApprovalInbox().get(action.id). Match the response to the current action and invalidate in-flight results on collapse, selection change, identity change or disposal. Hide inactive content and clear old detail. Keep masked text until successful. The reader never calls decide. Keep eligibility, countdown, confirmation membership and independent request navigation in their existing owners.

### Failure Handling

| Condition | Response |
| --- | --- |
| Missing, deleted, mismatched or unsupported ticket | Open normally without a snapshot |
| Snapshot persistence failure | Abort the opening transaction and use the existing gate error path |
| Missing, partial, malformed or inaccessible history | Show submitted values only, with no live lookup |
| Unknown, ambiguous or invalid payload | Show the labelled tree and escaped raw disclosure |
| Thread detail denied, stale or failed | Retain masked text, ignore late results and allow explicit retry after failure |

## Out of Scope

- Keep approval policies, command registration, hashing and redemption semantics unchanged.
- Exclude historical reconstruction, backfill and live ticket comparisons.
- Exclude per-item decisions, editing frozen inputs and requesting revisions.
- Keep runner command cards, recurring grants and standing permission workflows independent.
- Exclude new assistant tools, global styling changes and new dependencies.

## Stories

1. **US-001: Capture original ticket fields** — `Workdir: apps/api` — No dependencies.
2. **US-002: Authorize historical detail** — `Workdir: apps/api` — Depends on US-001.
3. **US-003: Decode frozen input safely** — `Workdir: apps/web` — No dependencies.
4. **US-004: Review ticket batches and generic input in the Inbox** — `Workdir: apps/web` — Depends on US-003.
5. **US-005: Compare edits and review closures and links** — `Workdir: apps/web` — Depends on US-002, US-004.
6. **US-006: Inspect input in thread review** — `Workdir: apps/web` — Depends on US-005.

### Context Files

**US-001**

- `apps/api/prisma/schema.prisma`
- `apps/api/src/approvals/approval-gate.service.ts`
- `apps/api/src/approvals/prisma-approval-request.repository.ts`
- `apps/api/src/tickets/prisma-tickets.repository.ts`
- `apps/api/test/integration/approvals/approval-gate-pending.integration.spec.ts`

**US-002**

- `apps/api/src/approvals/approval-request.queries.ts`
- `apps/api/src/approvals/approval-requests.controller.ts`
- `apps/api/src/approvals/approval-engine.module.ts`
- `apps/api/src/approvals/prisma-approval-request.repository.ts`
- `apps/api/test/integration/approvals/approval-request-details.integration.spec.ts`

**US-003**

- `apps/web/lib/approval-requests.ts`
- `apps/web/tests/lib/approval-requests.spec.ts`
- `apps/web/lib/reveal-invisible.ts`

**US-004**

- `apps/web/lib/approval-preview.ts` — supplied by US-003
- `apps/web/components/approvals/ApprovalRequestPanel.vue`
- `apps/web/components/approvals/ApprovalRequestInbox.vue`
- `apps/web/lib/markdown.ts`
- `apps/web/tests/components/approval-request-panel.spec.ts`

**US-005**

- `apps/web/components/approvals/ApprovalInputPreview.vue` — supplied by US-004
- `apps/web/lib/approval-preview.ts` — supplied by US-003
- `apps/web/tests/components/approval-request-inbox.spec.ts`
- `apps/web/tests/e2e/fleet-approvals.e2e.spec.ts`

**US-006**

- `apps/web/components/approvals/ApprovalInputPreview.vue` — supplied by US-004
- `apps/web/components/fleet/threads/ThreadActionCard.vue`
- `apps/web/components/fleet/threads/ThreadReview.vue`
- `apps/web/composables/useApprovalInbox.ts`
- `apps/web/tests/components/thread-review.spec.ts`

### Creates

**US-001**

- `apps/api/prisma/migrations/20270117090000_approval_ticket_snapshot/migration.sql`
- `apps/api/test/integration/approvals/approval-ticket-snapshot.integration.spec.ts`

**US-003**

- `apps/web/lib/approval-preview.ts`
- `apps/web/tests/lib/approval-preview.spec.ts`

**US-004**

- `apps/web/components/approvals/ApprovalInputPreview.vue`
- `apps/web/tests/components/approval-input-preview.spec.ts`

### Modifies

**US-001**

- `apps/api/src/approvals/approval-gate.service.spec.ts` — extend the typed request mock and initializer with a captureTicketBefore stub for the expanded RequestStore. Preserve the existing gate assertions.

**US-002**

- `apps/api/src/fleet/approvals/commands/fleet-ask-details.spec.ts` — supply the fourth project access collaborator to the three-argument query fixture while preserving all command detail expectations.

**US-004**

- `apps/web/tests/components/approval-request-panel.spec.ts` — R3-40 pins compact JSON for meta. Assert nested meta → a → 1 with the real child registered. Retain scalar labels, existing test IDs and one raw disclosure for that fixture.

### Seams

- S1 · US-001 → US-001. Extend the gate's RequestStore pick with captureTicketBefore(created) on the existing repository.
- S2 · US-001 → US-002. Persisted snapshots feed the new repository readTicketBefore(requestId, projectId) at the detail route.
- S3 · US-003 → US-004. The Inbox passes detail to ApprovalInputPreview, which uses decodeApprovalPreview(detail).
- S4 · US-002 → US-005. The Inbox consumes details.ticketBefore through the existing detail client.
- S5 · US-004 and US-005 → US-006. ThreadReview exposes the same ApprovalInputPreview through ThreadActionCard.

## Acceptance Criteria

### US-001

- [integration] S1. With PrismaApprovalRequestRepository.captureTicketBefore spied on the expanded typed RequestStore fixture, ApprovalGate.gate opening a pending assistant ticket.update calls it once with the created request.
- [integration] S1. Repeating the identical pending ApprovalGate.gate call after a ticket edit leaves the capture call count at one.
- [integration] A pending MCP assistant edit with null threadId and jobId for KOD-42 through ApprovalGate.gate persists an ApprovalTicketSnapshot with only submitted original fields, including a null description.
- [integration] A REST ticket.update through ApprovalGate.gate resolves a CUID to the matching nondeleted ticket within the request project.
- [integration] A REST status patch through ApprovalGate.gate captures the original status and submitted companion fields in one snapshot.
- [integration] ApprovalGate.gate masks a Bearer credential in a captured title as `Bearer [masked]`.
- [integration] ApprovalGate.gate stores the same frozen command input for an edit regardless of original title.
- [integration] ApprovalGate.gate leaves a pending request without a snapshot for a missing, deleted, foreign or prefix-mismatched ticket.
- [integration] ApprovalGate.gate skips capture for contradictory scope, malformed edits, redeem requests and non-update operations.
- [integration] A snapshot write failure in ApprovalGate.gate rolls back the pending request.
- [integration] Deleting a captured ApprovalRequest through the repository retention path leaves no associated snapshot.

### US-002

- [integration] S2. With readTicketBefore spied, GET /approvals/:id by an authorized viewer calls it once with the visible edit's request ID and project ID.
- [integration] GET /approvals/:id after a later ticket change returns the opening values in details.ticketBefore.
- [integration] An invisible request at GET /approvals/:id returns the same 404 as an absent request.
- [integration] GET /approvals/:id skips readTicketBefore for invisible requests.
- [integration] GET /approvals/:id omits ticketBefore if project access fails or ticket.read is denied for the authenticated principal.
- [integration] GET /approvals/:id with access services spied checks ProjectAccessService.assertProjectMembership(projectId, principal) and PermissionService.can(principal, 'ticket.read', { projectId }) for the same authenticated viewer.
- [integration] GET /approvals/:id after revocation omits previously visible ticketBefore.
- [integration] GET /approvals/:id preserves the existing detail for legacy edits, mismatched snapshot projects and snapshot read failures.
- [integration] GET /approvals/:id returns unchanged Bash and budget command detail fixtures.
- [integration] GET /approvals excludes historical ticket values from summaries.
- [unit] ApprovalRequestQueries.getDetail with only PrincipalRef and id returns no ticketBefore.

### US-003

- [unit] decodeApprovalPreview maps one to twenty assistant ticket.create entries in thread and MCP wrappers (including null threadId and jobId) to ordered rows retaining type, title, description and effective priority.
- [unit] decodeApprovalPreview counts two explicit HIGH and seven omitted assistant priorities as two HIGH and seven MEDIUM.
- [unit] decodeApprovalPreview maps a REST ticket.create wrapper to one row counted as MEDIUM for omitted priority.
- [unit] decodeApprovalPreview selects exactly submitted assistant or REST edit fields, preserving empty strings and explicit REST description nulls.
- [unit] decodeApprovalPreview treats a transition patch containing status as an edit on ticket.transition.start.
- [unit] decodeApprovalPreview maps a ticket.transition.close input with a nonblank string body to its reference and reason.
- [unit] decodeApprovalPreview maps assistant and REST ticket.link.add inputs to ordered reference, URL and optional type tuples.
- [unit] decodeApprovalPreview selects generic output for conflicting shapes, mismatched permissions, incomplete items or empty and oversized batches.
- [unit] decodeApprovalPreview retains unrecognized fields in a labelled remainder on recognized operations.
- [unit] decodeApprovalPreview represents nested arrays, empty containers, null, false and zero distinctly in generic output.
- [unit] decodeApprovalPreview preserves the subtree at depth six as escaped display text without further tree expansion.

### US-004

- [integration] S3. With decodeApprovalPreview spied, opening an ApprovalRequestInbox row invokes it with the loaded generic detail.
- [integration] Opening a nine-ticket ApprovalRequestInbox row renders nine numbered type, priority and title rows in order.
- [integration] ApprovalRequestInbox shows the two HIGH and seven MEDIUM count breakdown for the mixed batch.
- [integration] ApprovalRequestInbox identifies the nine creations as one approval beside the existing controls.
- [integration] ApprovalRequestInbox displays available project, requester and expiry context for a pending batch.
- [unit] ApprovalInputPreview opens an initially collapsed description as formatted Markdown on keyboard activation.
- [unit] ApprovalInputPreview renders a hostile description without executable markup, unsafe links or remote images.
- [unit] ApprovalInputPreview makes invisible control characters visible in displayed ticket text.
- [unit] ApprovalInputPreview toggles every description via Expand all and Collapse all.
- [unit] After opening row four manually in ApprovalInputPreview, Previous item and Next item focus the adjacent expanded row in view within the review area.
- [unit] ApprovalInputPreview disables the outward navigation control at each boundary.
- [integration] ApprovalRequestInbox renders unknown nested fields as labelled values including array indices.
- [integration] ApprovalRequestInbox exposes one initially closed Show raw input disclosure with escaped pretty-printed frozen JSON for generic, Bash and budget requests.
- [integration] ApprovalRequestInbox keeps the existing Bash and budget specialized views available.
- [integration] ApprovalRequestInbox shows localized preview controls in English and Chinese.

### US-005

- [integration] S4. Stub the approval detail client and open an edit in ApprovalRequestInbox. The client receives the selected request ID.
- [integration] ApprovalRequestInbox initially pairs only submitted fields with authorized ticketBefore values in Compare view.
- [integration] ApprovalRequestInbox switches between Original and Proposed for the same frozen edit without another detail request.
- [unit] ApprovalInputPreview displays sanitized Markdown for both sides of a description edit.
- [unit] ApprovalInputPreview labels a proposed empty string or REST null description as a clear operation.
- [unit] ApprovalInputPreview distinguishes an original null description from missing history.
- [integration] ApprovalRequestInbox shows Proposed alone with an unavailable notice for missing, partial or malformed originals.
- [integration] ApprovalRequestInbox shows the reference and verbatim reason for a close request with a string body.
- [integration] ApprovalRequestInbox presents each link's reference, wrapping URL text and supplied type together.
- [integration] Switching ApprovalRequestInbox rows resets comparison and item selection to the new request's initial view.
- [integration] ApprovalRequestInbox stays within the viewport at 390, 768 and 1440 CSS pixels with long URLs, expanded fenced code, comparisons and open raw JSON.
- [integration] ApprovalRequestInbox submits one request decision for a nine-item batch only after explicit approval.
- [integration] ApprovalRequestInbox presents comparison and operation labels in the selected English or Chinese locale.

### US-006

- [integration] S5. With useApprovalInbox().get spied, the ThreadReview call trace from mounting multiple linked cards through expanding Review input consists solely of one lookup for the explicitly expanded action ID after activation.
- [integration] S5. With ApprovalInputPreview spied, expanding a ThreadReview action passes the matching authorized detail to the shared component.
- [integration] ThreadReview skips detail lookup for legacy actions with null approvalId.
- [integration] ThreadReview retains masked text after denial or failed loading.
- [integration] ThreadReview exposes no raw disclosure after denial or failed loading.
- [integration] Retrying a failed ThreadReview detail load fetches the same action on explicit retry.
- [integration] ThreadReview discards mismatched or late results after collapse, navigation, action replacement or unmount.
- [integration] ThreadReview inspection of a batch through item navigation sends no decision.
- [integration] ThreadReview exposes read-only structured detail on demand for each eligible card in bulk confirmation.
- [integration] ThreadReview sends zero decisions when a new eligible action invalidates confirmation before submission.
- [integration] ThreadReview sends only the frozen eligible IDs once each when another request arrives during successful bulk submission.
- [integration] ThreadReview preserves existing decision restrictions for expired and unauthorized actions while detail is open.
- [integration] ThreadReview keeps approval failures retryable through its existing decision controls.
- [integration] ThreadReview stays within 390, 768 and 1440 CSS pixel viewports with expanded long descriptions and raw input.
- [integration] ThreadReview renders accessible Review input and retry controls in both English and Chinese.
