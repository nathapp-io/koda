# Flow Tickets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A fleet flow carries the tickets it delivers, from the agent's start call to the merge of the PR.

**Architecture:** A join table ties a flow feature to its tickets. The flow hands the open ones to its PLAN and RUN jobs, so the existing job effects (start, PR link, draft rulings, merge transition) apply. Separately, the merge path handles every link of a PR, follows hand-added PR links, and records a ticket event.

**Tech Stack:** NestJS 12, Prisma on PostgreSQL 16, Vitest (api); Nuxt 4, Jest (web); generated OpenAPI client (CLI).

**Spec:** `docs/superpowers/specs/2027-01-02-flow-tickets-design.md`

## Global Constraints

- At most 20 tickets per feature (`MAX_DISPATCH_TICKETS`); refs are `KEY-N` of the flow's own project.
- A ref that is closed, rejected, deleted or foreign is refused at the start, and skipped later in the flow.
- `tickets` absent = the thread's own open ticket; `tickets: []` = none. Older clients keep working.
- A spec that names an unlisted ticket gives a notice, never a gate and never a link.
- No ticket is closed by a merge. No new status or transition.
- `bun run generate` after API contract changes; every new string in `en` and `zh`.
- Tests first. Database behaviour goes in `test/integration`.

## Review Focus

- The same PR linked to one ticket by the fleet and by hand: one link, one transition, one comment (Task 2).
- A duplicate merge delivery after some links are merged: only the remaining links move (Task 1).
- A ticket closed between approval and execution: the start is refused with its ref (Task 3).
- A flow creator who can no longer be loaded when the RUN starts: the RUN goes on, tickets stay as they are (Task 4).
- One ticket in two repositories of a bundle: accepted, moves on the first merge (Task 6).

---

### Task 1: One merge reaches every ticket, and open boards hear it

**Files:** Modify `apps/api/src/vcs/domain/vcs.repository.ts`, `prisma-vcs.repository.ts`, `vcs-webhook.service.ts`, `vcs-pr-sync.service.ts`, `vcs.module.ts`, `fleet/tickets/fleet-pr-state.refresher.ts`; create `apps/api/src/vcs/vcs-ticket-event.recorder.ts`. Test: the specs beside them.

**Interfaces:** Produces
- `IVcsRepository.findTicketLinksForConnectionPr(projectId, repo, prNumber): Promise<TicketLinkData[]>`, oldest first; replaces `findTicketLinkForConnectionPr`.
- `VcsTicketEventRecorder.prStateChanged(input: { projectId: string; ticketId: string; prState: string }): Promise<void>`: one `TICKET_UPDATED` event with its `ticket_event` outbox row.

- [ ] Failing tests: a merged webhook for three links, one already `merged`, calls `applyMergedPr` for the other two and answers `ignored: false`; all merged answers `ALREADY_MERGED`; no links answers ignored. One event per changed link, none for an unchanged one. An event failure rolls the state write back.
- [ ] Implement; every webhook state handler loops over the links.
- [ ] Run `bunx vitest run src/vcs src/fleet/tickets`; commit `fix: move every ticket of a merged PR and refresh open boards`.

### Task 2: Hand-added PR links are followed

**Files:** Modify `apps/api/src/ticket-links/ticket-links.service.ts`, `prisma-ticket-link.repository.ts`; `fleet/tickets/prisma-fleet-tickets.repository.ts`. Test: their specs and `test/integration/fleet/linked-pr-refresh.integration.spec.ts`.

**Interfaces:** Produces `PrismaTicketLinkRepository.findProjectFleetRepos(projectId)`; `createLink` takes `prNumber: number | null` and `prState: string | null`.

- [ ] Failing tests: a PR URL of a connected repository stores its `prNumber` and `prState: 'open'`; another repository stores null for both; `findRefreshableFleetLinks` returns the hand-added link with its repository; a merged PR moves an `IN_PROGRESS` ticket on the next refresh; a fleet link for the same URL adds no second row.
- [ ] Implement with `prNumberFor`.
- [ ] Run the specs; commit `fix: follow pull requests linked to a ticket by hand`.

### Task 3: A flow stores its tickets

**Files:** Modify `apps/api/prisma/schema.prisma` (model `FleetFlowFeatureTicket`: `featureId`, `ticketId`, `createdAt`, id on both, index on `ticketId`, cascade both) plus a migration; `fleet/flows/flow-input.ts`, `flow-handoff-input.ts`, `domain/fleet-flow.domain.ts`, `prisma-fleet-flow.repository.ts`, `fleet-flows.service.ts`, `flow-route.commands.ts`, `dto/fleet-flow.dto.ts`, `fleet-flow-start.command.ts`.

**Interfaces:** Produces
- `NormalizedFlowFeature.tickets?: string[]`; `CreateFleetFlow.features[].ticketIds: string[]`.
- `FleetFlowFeatureRecord.tickets: Array<{ id: string; ref: string; title: string; status: string; deleted: boolean }>`.

- [ ] Failing tests: parse keeps, defaults and bounds `tickets`; create stores them; absent uses the thread's open ticket; `[]` stores none; a closed ref is refused by name; the approval card lists refs and titles.
- [ ] Implement; `bunx prisma migrate diff` shows no drift.
- [ ] Run the specs; commit `feat: store the tickets a flow delivers`.

### Task 4: PLAN and RUN carry the tickets

**Files:** Modify `fleet/flows/flow-step-dispatch.ts`, `fleet-flow-advance.service.ts`, `fleet/tickets/fleet-job-ticket.effects.ts`. Test: their specs and `test/integration/fleet/flow-tickets.integration.spec.ts`.

- [ ] Failing tests: PLAN and RUN bodies carry the open refs, the other steps carry none; a closed ticket is left out; the RUN passes `ticketActor` for the flow's creator, and none when that creator is gone; a failed flow job writes no failure comment; a draft ruling reuses the delivered ticket.
- [ ] Implement; run the specs; commit `feat: link a flow's jobs and pull request to its tickets`.

### Task 5: Stops comment on the delivered tickets

**Files:** Modify `fleet/flows/fleet-flow-stop-ticket.subscriber.ts`, `prisma-fleet-flow-step.repository.ts`, `fleet-flows.service.ts`.

**Interfaces:** Produces `IFleetFlowStepRepository.findOpenStopTicket(repoId: string, feature: string): Promise<string | null>` (newest flow first).

- [ ] Failing tests: a stop or a question comments on each open delivered ticket and creates none; without tickets the first stop creates one; a second flow for the same repository and feature takes it as its ticket; when the RUN exists, the new ticket is linked to that job and its PR and started.
- [ ] Implement; run the specs; commit `fix: keep one ticket for the stops of a feature`.

### Task 6: The agent and the bundle name the tickets

**Files:** Modify `fleet/assistant/koda-tool-descriptors.ts`, `tools/start-flow-tool.ts`, `fleet/flows/fleet-flow-bundle.command.ts`, `fleet-flow-bundle.service.ts`, `fleet-flow-bundle-details.ts`.

**Interfaces:** `FlowBundlePin.tickets?: string[]`; `StartFlowInput.tickets?: string[]` (only when one repository is covered); proposal pins carry the resolved refs.

- [ ] Failing tests: the card has `tickets KEY-1, KEY-2` or `no tickets`; a spec that names KEY-3 adds the notice; top-level `tickets` with two repositories is refused; execution starts exactly the approved refs; a pending request without `tickets` still executes.
- [ ] Implement; run the specs; commit `feat: let the thread agent start a flow with tickets`.

### Task 7: Web and generated clients

**Files:** Modify `apps/web/components/fleet/threads/ThreadStartFlowDialog.vue`, `lib/fleet-flow-start-form.ts`, `lib/fleet-flow-start-body.ts`, `lib/approval-flow-bundle.ts` and its card, `i18n/locales/{en,zh}.json`; `openapi.json`, `apps/cli/src/generated`.

- [ ] Failing tests: the picker starts with the thread's open ticket; the body carries `tickets`; typed but not added text blocks the submit; the bundle card lists the tickets.
- [ ] Implement; `bun run generate`; run web lint, type-check and tests; commit `feat: pick a flow's tickets in the start dialog`.

### Task 8: Prove it end to end

- [ ] Integration test of the spec's section 6: two tickets, one flow, one merge, both in `VERIFY_FIX` with one comment each.
- [ ] Full lint, type-check, unit, integration and web suites. Self-review of the whole diff. PR only after the owner agrees.
