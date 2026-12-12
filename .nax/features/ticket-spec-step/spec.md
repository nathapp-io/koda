# SPEC: Ticket spec step (spec threads linked to tickets, a state-aware next step on the ticket page)

## Summary

A ticket gets one main "next step" button chosen from what already happened for it: **Write a spec** (opens a read-mode REPO thread pre-filled from the ticket and linked to it), **Open spec thread**, **Implement**, or **Review PR** with **Fix PR** beside it. A thread created from a ticket stores the ticket, and its Plan and Run handoffs link the dispatched jobs to that ticket with the Dispatch form's rules: a Run moves the ticket to IN_PROGRESS, the open-PR rule (#231) asks for the same confirmation, and a CLOSED or REJECTED ticket is left off the job instead of failing the handoff.

This is part A of #611 (R4-8, R4-9). Part B (the Dispatch form: spec picker, repo preselect, ticket suggestions only while typing, profile defaults and descriptions, plain labels) is a separate feature, so this spec does not close #611.

## Motivation

From a ticket, "Dispatch" always pre-fills `nax plan`, which needs a spec path typed by hand. The ticket's description is never used and nothing offers to write the spec. It also pre-fills PLAN for a ticket whose plan and run completed and whose PR is open or merged.

"Start a thread" from a ticket already pre-fills a REPO thread (title, first message from the ticket description, feature slug), and a read-mode REPO thread already drafts `.nax/features/<feature>/spec.md` and hands off to Plan and Run. But the thread forgets the ticket: `ChatThread` has no ticket field, and `ThreadsService.plan()` / `run()` dispatch with no `ticketRefs`. So the jobs never show under the ticket's Fleet runs, a thread Run does not move the ticket to IN_PROGRESS, and the #231 open-PR rule and the D450 closed-ticket rule never apply to thread handoffs.

## Design

### Owner decisions (2026-12-12)

1. The spec step reuses REPO threads. There is no new job kind.
2. A thread stores at most one ticket, set at create time. One ticket may have many threads.
3. A thread's Plan and Run pass the thread's ticket as `ticketRefs`, and both pass the ticket actor. So a thread Run moves the ticket to IN_PROGRESS, as a Dispatch-form Run does.
4. A thread Run follows the #231 open-PR rule with the same confirmation as the Dispatch form: the person ticks a confirmation and the request carries `acknowledgeOpenPr: true`. The Run dialog shows the confirmation before submit, driven by `ticketOpenPr` on the thread detail. The web cannot tell the open-PR 409 apart from the other 409s (`ApiError` carries only the envelope `ret`), so it does not try to.
5. If the thread's ticket is CLOSED or REJECTED (or soft-deleted) at handoff time, Plan and Run dispatch **without** the ticket. The dialog shows a one-line note saying the ticket is closed and will not be linked.
6. The ticket page's next step: see the rule list under "Web: next step". The plain **Dispatch** link stays as a secondary action. **Write a spec** replaces the old **Start a thread** button.
7. A new thread from a ticket starts in `read` mode (the existing default). `write_doc` can already write `.nax/features/<feature>/` in read mode.
8. (Drafter's call, recorded) A thread's ticket summary (`ref`, `title`, `status`) is shown to anyone who can read the thread, with no separate `ticket.read` check. Project members who read threads can read the project's tickets.
9. (Drafter's call, recorded) The feature is one capability split into 9 stories for the story-size gate (15 ACs).

### Terms

- **Linked ticket**: `ChatThread.ticketId`, set only at create time from `ticketRef`.
- **Linkable**: ticket status is not CLOSED or REJECTED and `deletedAt` is null. This is the same set as `NOT_LINKABLE` in `fleet-tickets.service.ts`.
- **Ticket summary on a thread**: `ticket: { id: string; ref: string; title: string; status: string } | null`. It is null when the thread has no ticket or the ticket is soft-deleted.

### API: thread ticket link (`apps/api/src/fleet/threads/`)

- Prisma: `ChatThread.ticketId String?` with relation `ticket Ticket? @relation(fields: [ticketId], references: [id], onDelete: SetNull)` and `@@index([ticketId])`. `Ticket` gets the back-relation `chatThreads ChatThread[]`. Migration folder: `apps/api/prisma/migrations/20270114090000_chat_thread_ticket/`.
- `CreateThreadDto` gains `ticketRef?: string` (`@Allow()`, `@ApiPropertyOptional({ maxLength: 16 })`).
- `CreateThreadInput` gains `ticketRef?: string | null`. `validateCreateThread` normalises it:
  - `undefined`, `null`, or a string that is empty after trimming means no ticket.
  - Otherwise the value must be a string that, trimmed and upper-cased, matches `^[A-Z]{2,6}-[1-9]\d{0,8}$`. Else it fails with `fail('ticketRef')` (the existing `threads.input` 400).
  - With `kind: 'PROJECT'`, any present `ticketRef` fails with `fail('ticketRef')`.
  - The REPO variant of `NormalizedCreateThread` carries `ticketRef: string | null` (upper-cased).
- `ThreadsService.create()` (REPO branch): when `resolved.ticketRef` is non-null, it calls `FleetTicketsService.resolveForDispatch(projectId, [resolved.ticketRef])`. That already answers 400 `fleet.dispatchInput` for an unknown, deleted, CLOSED or REJECTED ticket. Then it passes the ticket id to the repository create as `ticketId`. The REPO create input gains `ticketId: string | null`. The PROJECT and WORKSPACE create inputs pass `ticketId: null`.
- `FleetTicketsService` is appended as the **last** `ThreadsService` constructor parameter. `ThreadsModule` adds `FleetTicketsModule` to its `imports` (`FleetJobsModule` does not re-export `FleetTicketsService`). There is no cycle: `FleetTicketsModule` does not import `ThreadsModule`.
- `ChatThreadRecord` gains `ticket: ChatThreadTicket | null`, where `ChatThreadTicket = { id: string; ref: string; title: string; status: string }`.
- The repository defines `const ticketInclude = { ticket: { select: { id: true, number: true, title: true, status: true, deletedAt: true, project: { select: { key: true } } } } }`. `mapThread`'s row type **requires** `ticket: <that select> | null` (not optional), so the type-check flags any call site that forgets the include. Every query whose row reaches `mapThread` merges `ticketInclude` into its `include`, so a thread never loses its ticket in a write response. Those are, in `prisma-chat-thread.repository.ts`: `create` (the `chatThread.create`, return at :285), `list` (:304/:309), `get` (:313/:316), `lockForFlow` (the `findFirst` before :394), `setPreApproval` (the `chatThread.update` before :405), `updateCap` (the `chatThread.update` before :440), `changeMode` (the same-mode `findFirst` returned at :468 and the `chatThread.update` returned at :498), and `moveEligibility` (the `moveCandidate` `findFirst` returned at :608). `mapThread` maps `row.ticket` to `{ id, ref: <project.key>-<number>, title, status }`, or to null when the row has no ticket or its `deletedAt` is set.
- `ThreadDto` documents `ticket` as a nullable object with `id`, `ref`, `title`, `status`. Workspace thread DTOs inherit it, and workspace threads always carry `ticket: null`.

### API: ticket reads (`threads.controller.ts`, `threads.service.ts`, `workspace-threads.service.ts`, `tickets/`)

- `GET /projects/:slug/threads?ticket=<REF>`: `ThreadListFilter` gains `ticketRef?: string`. The controller trims and upper-cases `query.ticket`. A value that is not a string matching `^[A-Z]{2,6}-[1-9]\d{0,8}$` after that answers 400 `threads.input` with `{ reason: 'ticket' }`. The repository adds `ticket: { number: <N>, deletedAt: null, project: { key: <KEY> } }` to the `where`. The scope already limits rows to the route's project, so a ref of another project's key matches nothing.
- `ChatThreadDetail` and `ThreadDetailDto` gain `ticketOpenPr: boolean`. `ThreadsService.get()` sets it to `(await fleetTickets.findOpenVcsPrLinks([ticket.id])).length > 0` when `thread.ticket != null` (undefined counts as no ticket), else `false`. That count includes PR links whose `prState` is null, as #231 does. `WorkspaceThreadsService.get()` sets `ticketOpenPr: false`.
- `TicketFleetJobDto` gains `repoId: string` and `threadId: string | null`. `PrismaFleetTicketsRepository.findJobsForTicket` selects both, and `TicketFleetJobDto.from` copies them.

### API: thread handoffs carry the ticket (`threads.service.ts`, `thread-route.commands.ts`, `dto/thread-handoff.dto.ts`)

Baseline (only to locate the code, never the interface to implement):
`plan(projectId: string, threadId: string, userId: string, input: PlanThreadDto, canOperate = false)` and the same shape for `run`.

Target:
```ts
plan(projectId: string, threadId: string, userId: string, input: PlanThreadDto, canOperate = false, ticketActor?: TicketActor): Promise<DispatchResultDto>
run(projectId: string, threadId: string, userId: string, input: RunThreadDto, canOperate = false, ticketActor?: TicketActor): Promise<DispatchResultDto>
```

- `RunThreadDto` gains `acknowledgeOpenPr?: boolean` (`@ApiPropertyOptional()`, `@IsOptional() @IsBoolean()`).
- A thread's ticket goes on the job when `thread.ticket != null` (existing fixtures leave the key undefined; treat undefined as no ticket) and its status is not CLOSED or REJECTED. Then the dispatch DTO gains `ticketRefs: [thread.ticket.ref]`, and the dispatch options gain `ticketActor` when one was passed. Otherwise neither key is added, so a thread without a usable ticket dispatches exactly as today.
- `run` also adds `acknowledgeOpenPr: true` to the dispatch DTO when `input.acknowledgeOpenPr === true`.
- The `thread.plan` and `thread.run` route commands pass `{ principal, projectSlug: input.slug }` as `ticketActor`.
- With the ticket on the job, `FleetJobsService.dispatch` already links it (`fleetTickets.link`), refuses a RUN without the acknowledgement when the ticket has an open VCS PR (409 `fleet.dispatchOpenPr`), and calls `onRunDispatched` for a RUN.

### Web: next step (`apps/web/lib/ticket-next-step.ts`, new)

```ts
export type TicketNextStep =
  | { kind: 'review'; repoId: string; prNumber: number }
  | { kind: 'implement'; plan: TicketFleetJobDto; threadId: string | null }
  | { kind: 'openThread'; threadId: string }
  | { kind: 'writeSpec' }

export interface TicketNextStepInput {
  runs: readonly TicketFleetJobDto[]
  links: ReadonlyArray<{ url: string; prState?: string | null; prNumber?: number | null }>
  thread: { id: string; status: string } | null
}

export function ticketNextStep(input: TicketNextStepInput): TicketNextStep | null
export function ticketNextStepHref(step: TicketNextStep, slug: string, ticketRef: string): { path: string; query?: Record<string, string> }
export function ticketFixHref(step: Extract<TicketNextStep, { kind: 'review' }>, slug: string): { path: string; query: Record<string, string> }
```

`ticketNextStep` rules, in order (first match wins). "Newest" means the latest `queuedAt`. A RUN's PR link is the link whose `url` equals the job's `resultPrUrl`. A `thread` whose `status` is `ARCHIVED` counts as no thread.

1. Any job whose state `isActiveJobState` (`apps/web/lib/fleet-jobs.ts`) accepts -> `null`.
2. Take the newest COMPLETED RUN job that has a PR link with a non-null `prNumber`:
   - its `prState` is `open`, `draft` or null -> `{ kind: 'review', repoId: <job.repoId>, prNumber }`;
   - its `prState` is `merged` -> `null`;
   - its `prState` is `closed` -> go on to rule 3.
3. The newest COMPLETED PLAN job, when no COMPLETED RUN job has a `queuedAt` after its `queuedAt` -> `{ kind: 'implement', plan, threadId }`. `threadId` is `plan.threadId` when it equals the (non-archived) input `thread.id`, else `null`.
4. A non-archived `thread` -> `{ kind: 'openThread', threadId: thread.id }`.
5. Otherwise -> `{ kind: 'writeSpec' }`.

`ticketNextStepHref`:
- review -> `/${slug}/fleet/dispatch` with `{ command: 'REVIEW', repoId, prNumber: String(prNumber) }`.
- implement with a non-null `threadId` -> `/${slug}/threads/${threadId}`.
- implement with `threadId: null` -> `/${slug}/fleet/dispatch` with `{ command: 'RUN', repoId: plan.repoId, feature: plan.feature, tickets: ticketRef }`, plus `ref: plan.resultBranch` when that is non-null.
- openThread -> `/${slug}/threads/${threadId}`.
- writeSpec -> `ticketThreadStartLink(slug, ticketRef)`.

`ticketFixHref` returns the review href with `command: 'FIX'`.

Web types:
- `TicketFleetJobDto` in `apps/web/lib/fleet-types.ts` gains `repoId: string` and `threadId: string | null`.
- `ThreadDto` in `apps/web/lib/thread-types.ts` gains `ticket?: { id: string; ref: string; title: string; status: string } | null`. It is optional because workspace payloads typed with it may omit it.
- `ThreadDetailDto` gains `ticketOpenPr?: boolean`.

### Web: ticket page (`composables/useTicketNextStep.ts` new, `components/TicketHeader.vue`, `pages/[project]/tickets/[ref].vue`)

- `useTicketNextStep(slug: string, ticketRef: string)` returns `{ step: Ref<TicketNextStep | null>, load(links, can: { runs: boolean; threads: boolean }): Promise<void> }`. Here `links` is the `TicketNextStepInput['links']` array the page holds at call time. `step` stays null until the first `load` settles. Loads are latest-wins: each `load` takes a sequence number, and a load that settles after a newer `load` started publishes nothing.
  - `load` reads `GET /projects/:slug/tickets/:ref/fleet-jobs` only when `can.runs` is true; otherwise `runs` is `[]`.
  - It reads `GET /projects/:slug/threads` with query `{ ticket: ticketRef, size: '20' }` only when `can.threads` is true, and takes the first item whose `status` is not `ARCHIVED`; otherwise `thread` is null.
  - It sets `step` to `ticketNextStep({ runs, links, thread })`.
  - A rejected read, a fleet-jobs answer that is not an array, or a threads answer whose `items` is not an array leaves `step` null and shows no toast.
  - It uses `useApi()` and `apiPath`.
- `TicketHeader` props: US-006 adds `nextStep?: { labelKey: string; href: { path: string; query?: Record<string, string> }; fixHref?: { path: string; query: Record<string, string> } } | null`.
  - It renders the main link `data-testid="ticket-primary-action"` (primary style) with `t(nextStep.labelKey)` and, when `fixHref` is set, `data-testid="ticket-fix-pr"` with `t('fleet.tickets.next.fix')`.
  - Both render before the existing `ticket-fleet-dispatch` link, and neither renders in editing mode.
  - US-006 is additive: `threadHref` and the `ticket-start-thread` link stay. US-007 removes the `threadHref` prop, the `ticket-start-thread` link and the `fleet.tickets.startThread` key once the page passes `nextStep` instead.
- The page imports `useTicketNextStep` explicitly from `~/composables/useTicketNextStep`. The jest harness injects only Nuxt auto-imports.
  - It reads `pending` from `useProjectPermissions(slug)` as `permissionsPending`. In `onMounted` it sets `watch([ticketLinks, canReadRuns, canReadThreads, permissionsPending], () => { if (!permissionsPending.value) load(ticketLinks.value, { runs: canReadRuns.value, threads: canReadThreads.value }) }, { immediate: true })`. No load runs while the permission keys are still loading, so no button is derived from the empty fail-closed key set, where `canReadRuns` is `permissions.has('fleet.ticket-job.read')` and `canReadThreads` is `permissions.has('thread.read')`. So the step is recomputed when the links load (they come from a non-awaited `useAsyncData`), when live events reload them, and when the permission keys resolve after mount.
  - Inside `refetchAll()` it calls `load(ticketLinks.value, ...)` again after the `Promise.all` of reloads resolves, so job state changes that do not touch links are picked up.
- The page builds `nextStep` only when the ticket is linkable and the caller holds the step's key:
  - `writeSpec` needs `thread.create`;
  - `openThread` needs `thread.read`;
  - `implement` with a `threadId` needs `thread.read`;
  - `implement` without one, and `review`, need `fleet.job.dispatch` and a fleet repo (the existing `hasFleetRepo`).
  - The `labelKey` is `fleet.tickets.next.<kind>`. `review` gets `fixHref: ticketFixHref(step, slug)`.
- Label keys (en and zh): `fleet.tickets.next.writeSpec` "Write a spec", `openThread` "Open spec thread", `implement` "Implement", `review` "Review PR", `fix` "Fix PR". The orphaned `fleet.tickets.startThread` key is removed from both locales in US-007.

### Web: thread side

- `TicketForThread` (`lib/ticket-thread-start.ts`) gains `status?: string`.
- `new.vue` keeps the ref of a successful ticket prefill only when `isLinkableTicket(ticket.status ?? '')` is true. It passes that ref to `toCreateThreadBody`.
- `CreateThreadBody` (`lib/thread-create.ts`) gains `ticketRef?: string`. `toCreateThreadBody(values, ticketRef?: string | null)` adds `ticketRef` to a REPO body when `ticketRef` is a non-empty string, and never to a PROJECT body.
- `ThreadHeader` gains an optional prop `projectSlug?: string`, which `[id].vue` passes from the route. When `projectSlug` is set and `thread.ticket` is non-null, it shows `data-testid="thread-ticket-link"`, a link to `/${projectSlug}/tickets/${ticket.ref}` with text `ticket.ref`.
- `ThreadHandoffBody` (`lib/thread-handoff-form.ts:39`) gains `acknowledgeOpenPr?: boolean`. `toThreadHandoffBody(values, command, opts?: { acknowledgeOpenPr?: boolean })` adds `acknowledgeOpenPr: true` only for `RUN` when `opts.acknowledgeOpenPr` is true.
- `ThreadHandoffDialog` gains props `ticket?: { ref: string; status: string } | null` and `ticketOpenPr?: boolean`.
  - With a CLOSED or REJECTED ticket it shows `data-testid="thread-handoff-ticket-closed"` with `fleet.threads.handoff.ticketClosed` ("{ref} is closed, so this job will not be linked to it").
  - For `RUN`, with a linkable ticket and `ticketOpenPr` true, it shows a checkbox `data-testid="thread-handoff-ack-open-pr"` with `fleet.threads.handoff.openPrAck` ("{ref} already has an open PR. Open another one anyway"). Submit without the tick shows `fleet.threads.handoff.openPrAckRequired` in `thread-handoff-error` and emits nothing. With the tick, the emitted body carries `acknowledgeOpenPr: true`.
- `ThreadActionBar` (which mounts the dialog) passes `props.thread.ticket` and `props.thread.ticketOpenPr` to it.

### Integration

Read-only (verified 2026-12-12 on `86a04ce8d`):
- `FleetTicketsService.resolveForDispatch(projectId: string, refs: readonly string[] | undefined): Promise<DispatchTicket[]>`, `fleet-tickets.service.ts:44`.
- `FleetTicketsService.findOpenVcsPrLinks(ticketIds: readonly string[]): Promise<OpenVcsPrLink[]>`, `:63`.
- `TicketActor { principal: KodaPrincipal; projectSlug: string }`, `fleet-tickets.service.ts:15`.
- `FleetJobsService.dispatch(actorId, projectId, dto: DispatchFleetJobDto, opts: { ticketActor?, threadId?, auditKey?, ... })`, `fleet-jobs.service.ts:90`. The #231 refusal is at `:99-106` and `onRunDispatched` at `:182`.
- `DispatchFleetJobDto.ticketRefs?: string[]` and `acknowledgeOpenPr?: boolean`, `dispatch-fleet-job.dto.ts:32,35`.
- `ticketThreadStartLink(slug, ref)`, `apps/web/lib/ticket-thread-start.ts:11`.
- `isLinkableTicket(status)`, `apps/web/lib/fleet-ticket-links.ts`. `isActiveJobState(state)`, `apps/web/lib/fleet-jobs.ts:9`.
- `ThreadActionBar.vue:26` mounts `FleetThreadsThreadHandoffDialog`. `[id].vue:191` mounts `FleetThreadsThreadHeader`.

Changed (Baseline locates; Target is the interface):
- `ThreadsService.plan/run`: see the Target block above. The `ThreadsService` constructor gains `fleetTickets: FleetTicketsService` as its last parameter.
- `CreateThreadInput` (`thread-input.ts:17`): Baseline has no `ticketRef`. Target adds `ticketRef?: string | null`. The REPO variant of `NormalizedCreateThread` carries `ticketRef: string | null`.
- `ChatThreadRecord`: Target adds `ticket: ChatThreadTicket | null`. `ChatThreadDetail` adds `ticketOpenPr: boolean`.
- `mapThread` (`prisma-chat-thread.repository.ts:1644`): Target row type requires `ticket: <the ticketInclude select> | null`.
- `ThreadListFilter` (`chat-thread.domain.ts:288`): Baseline `{ q?, createdBy? }`. Target adds `ticketRef?: string`.
- `TicketFleetJobDto` (`tickets/dto/ticket-fleet-job.dto.ts`): Target adds `repoId: string`, `threadId: string | null`.
- `toCreateThreadBody(values)` -> Target `toCreateThreadBody(values, ticketRef?: string | null)`.
- `toThreadHandoffBody(values, command)` -> Target `toThreadHandoffBody(values, command, opts?: { acknowledgeOpenPr?: boolean })`.
- `TicketHeader` prop `threadHref` -> replaced by `nextStep` (above).
- `ThreadHeader` props `{ thread, runners }` -> Target adds `projectSlug?: string`.

After the API DTO changes, `bun run generate` refreshes `openapi.json` and the generated CLI client under `apps/cli/src/generated/`. These files are generated, never hand-edited. The web types are hand-written.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| `ticketRef` malformed, or present with a PROJECT thread | 400 `threads.input`, `reason: 'ticketRef'`; no thread created |
| `ticketRef` unknown, deleted, CLOSED or REJECTED at create | 400 `fleet.dispatchInput` from `resolveForDispatch`; no thread created |
| New-thread page prefilled from a CLOSED or REJECTED ticket | the create body carries no `ticketRef`; the thread is created unlinked |
| `?ticket=` malformed on the thread list | 400 `threads.input`, `reason: 'ticket'` |
| Thread's ticket CLOSED, REJECTED or deleted at Plan/Run | dispatch without `ticketRefs` and without `ticketActor`; the dialog shows the closed note |
| Thread Run, ticket has an open VCS PR, no acknowledgement | 409 `fleet.dispatchOpenPr` from dispatch (unchanged); the dialog asks for the tick first when `ticketOpenPr` is true |
| A PR opens after the thread detail loaded (`ticketOpenPr` stale false) | the Run answers 409, and the thread page shows it through its existing handoff error toast |
| Next-step reads fail or answer an unexpected shape | no main button, no toast; Dispatch stays |

## Out of Scope

- The Dispatch form changes of #611 (spec picker from the repo tree, repo preselect, ticket suggestions only while typing, profile defaults and descriptions, plain command labels and ticket state display names) are feature B, specced separately.
- Linking a ticket to a thread after it was created, changing it, or unlinking it is not offered.
- REVIEW and FIX jobs are still not linked to tickets (`dispatch-input.ts` refuses `ticketRefs` for them); the ticket page reaches them only through the PR link.
- The #231 open-PR check still counts only `source: 'vcs'` PR links; a fleet-sourced PR link does not trigger the confirmation.
- WORKSPACE threads never take a ticket and always carry `ticket: null` and `ticketOpenPr: false`.
- Live updates of the next-step button between page reloads are not added; it refreshes on mount and on the page's own `refetchAll()`.
- A thread linked to a ticket gets no change to its spec-writing instructions; the first message carries the ticket text as today.
- The PLAN handoff from a thread does not ask about open PRs; #231 applies to RUN only, as on the Dispatch form.
- A stale `ticketOpenPr` is not refreshed before submit; the API's 409 is the backstop.
- US-001 only: a `ticketRef` naming a soft-deleted ticket, another project's key, or a non-string value is refused by the existing `resolveForDispatch` / `fail('ticketRef')` paths; no extra AC pins each class beyond the CLOSED and malformed cases.
- A caller with `thread.create` but not `thread.read` sees Write a spec even when the ticket already has an active thread; creating a second active thread for the same repo and feature then answers the existing 409 `threads.featureTaken`.

## Stories

### US-001: Threads store a ticket at create time

No dependencies. Workdir: `apps/api`.

Adds `ChatThread.ticketId` (schema and migration; run `bun run db:migrate` and `bun run db:generate` before the service work), `ticketRef` on create (DTO, `validateCreateThread`, `ThreadsService.create` through `resolveForDispatch`), `FleetTicketsService` injection, `ticketInclude` on every record read, and `ticket` on `ChatThreadRecord` / `ThreadDto`. Runs `bun run generate`.

### US-002: Ticket reads for the ticket page and thread detail

Depends on US-001. Workdir: `apps/api`.

Adds the `?ticket=` thread list filter, `ticketOpenPr` on the thread detail (`false` for workspace threads), and `repoId` / `threadId` on `TicketFleetJobDto`. Runs `bun run generate`.

### US-003: Thread Plan and Run carry the ticket

Depends on US-001. Workdir: `apps/api`.

`ThreadsService.plan/run` add `ticketRefs` and `ticketActor` for a linkable ticket. The route commands pass the ticket actor.

### US-004: Open-PR acknowledgement on a thread Run

Depends on US-003. Workdir: `apps/api`.

`RunThreadDto` gains `acknowledgeOpenPr`, and `run` forwards it. Endpoint coverage for the linked Run. Runs `bun run generate`.

### US-005: Next-step rules

Depends on US-002. Workdir: `apps/web`.

Adds `lib/ticket-next-step.ts` and the web type fields.

### US-006: Next-step loader and header

Depends on US-005. Workdir: `apps/web`.

Adds `useTicketNextStep`, adds `TicketHeader`'s `nextStep` prop next to the existing `threadHref` (additive), and adds the `fleet.tickets.next.*` labels.

### US-007: Next step on the ticket page

Depends on US-006. Workdir: `apps/web`.

Wires the composable and the per-step permission gates into the ticket page, then removes `TicketHeader`'s `threadHref`, the `ticket-start-thread` link and the `fleet.tickets.startThread` key.

### US-008: New thread carries the ticket and the thread header links it

Depends on US-001, US-005. Workdir: `apps/web`.

`new.vue` sends `ticketRef` for a linkable ticket, and `ThreadHeader` links the ticket.

### US-009: Plan/Run dialog: closed note and open-PR acknowledgement

Depends on US-004, US-005. Workdir: `apps/web`.

`toThreadHandoffBody` options, the dialog's closed note and acknowledgement, and `ThreadActionBar` passing the thread's ticket.

### Context Files

**US-001**
- `apps/api/src/fleet/threads/thread-input.ts` — `validateCreateThread` and its `fail` and `present` helpers.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `create`, `homeProjectInclude` and `mapThread`.
- `apps/api/src/fleet/tickets/fleet-tickets.service.ts` — `resolveForDispatch`.
- `apps/api/test/integration/thread-flow-entry.integration.spec.ts` — the thread integration harness to mirror.

**US-002**
- `apps/api/src/fleet/threads/threads.controller.ts` — the list query parsing (`q`, `mine`) to mirror.
- `apps/api/src/fleet/tickets/prisma-fleet-tickets.repository.ts` — `findJobsForTicket` and `findOpenVcsPrLinks`.
- `apps/api/src/fleet/threads/workspace-threads.service.ts` — the workspace detail builder.

**US-003**
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — dispatch: ticket resolution, #231, `onRunDispatched`.
- `apps/api/src/fleet/jobs/fleet-job-route.commands.ts` — how the Dispatch route builds `ticketActor`.

**US-004**
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — the #231 refusal the endpoint ACs exercise.
- `apps/api/test/integration/fleet/gated-thread-handoff-routes.integration.spec.ts` — seeds plan and run handoffs with `grantKeys`; the harness to mirror.
- `apps/api/src/fleet/tickets/fleet-job-ticket.effects.ts` — `onRunDispatched` runs after commit; the IN_PROGRESS AC awaits it and its principal holds the ticket start permission.

**US-005**
- `apps/web/lib/fleet-ticket-links.ts` — `isLinkableTicket`.
- `apps/web/lib/fleet-jobs.ts` — `isActiveJobState`.
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue` — the PLAN -> RUN dispatch query this mirrors.

**US-006**
- `apps/web/components/TicketFleetRuns.vue` — the fleet-jobs read pattern.
- `apps/web/tests/components/ticket-header-dispatch.spec.ts` — the header mounting harness.

**US-007**
- `apps/web/tests/helpers/mount-sfc.ts` — what the page harness injects.
- `apps/web/composables/useTicketNextStep.ts` — created by US-006, integrated here.

**US-008**
- `apps/web/pages/[project]/threads/[id].vue` — where the header mounts.
- `apps/web/tests/components/thread-header-workspace.spec.ts` — the header mounting harness.

**US-009**
- `apps/web/tests/components/thread-action-bar.spec.ts` — the action bar harness that mounts the real dialog.

### Creates

**US-001**
- `apps/api/prisma/migrations/20270114090000_chat_thread_ticket/migration.sql` — adds `ticketId`, the FK with `ON DELETE SET NULL`, and the index.
- `apps/api/test/integration/thread-ticket-link.integration.spec.ts` — create and soft-delete cases.

**US-002**
- `apps/api/test/integration/thread-ticket-reads.integration.spec.ts` — the `?ticket=` filter and the ticket fleet-jobs fields.

**US-004**
- `apps/api/test/integration/thread-ticket-handoff.integration.spec.ts` — linked Run, IN_PROGRESS, open-PR 409 and acknowledgement.

**US-005**
- `apps/web/lib/ticket-next-step.ts` — `ticketNextStep`, `ticketNextStepHref`, `ticketFixHref`.
- `apps/web/tests/lib/ticket-next-step.spec.ts` — the rule cases.

**US-006**
- `apps/web/composables/useTicketNextStep.ts` — loads runs and the linked thread, computes the step.
- `apps/web/tests/composables/use-ticket-next-step.spec.ts` — load and gating cases.

**US-007**
- `apps/web/tests/pages/ticket-next-step-page.spec.ts` — the page's per-step rendering.

### Modifies

**US-001**
- `apps/api/prisma/schema.prisma` — `ChatThread` gains `ticketId`, the `ticket` relation and `@@index([ticketId])`; `Ticket` gains the `chatThreads` back-relation.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `CreateThreadDto` gains `ticketRef`; `ThreadDto` gains the nullable `ticket` object.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRecord` gains `ticket: ChatThreadTicket | null`; the repository create input gains `ticketId`.
- `apps/api/src/fleet/threads/thread-input.ts` — `CreateThreadInput` gains `ticketRef`; `validateCreateThread` normalises it.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `ticketInclude` on every read that feeds `mapThread`; `create` writes `ticketId`; `mapThread` maps `ticket`.
- `apps/api/src/fleet/threads/threads.service.ts` — `create` resolves `ticketRef`; the constructor gains `fleetTickets` as its last parameter.
- `apps/api/src/fleet/threads/workspace-threads.service.ts` — the WORKSPACE create input passes `ticketId: null`.
- `apps/api/src/fleet/threads/threads.module.ts` — `imports` gains `FleetTicketsModule`.
- `apps/api/src/fleet/threads/thread-input.spec.ts` — closed-world `toEqual` assertions on the normalized REPO input now include `ticketRef: null`; every other normalized field is unchanged.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — closed-world record assertions now include `ticket: null` (or the mapped ticket where the fixture joins one), and asserted `include` objects gain the ticket select; every other field is unchanged.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — the typed `record: ChatThreadRecord` fixture (around line 26) gains `ticket: null`; the service is built with a `fleetTickets` mock as its last constructor argument; exact-equality assertions on the repository `create` call now include `ticketId: null` for threads without a ticket.
- `apps/api/src/fleet/threads/thread-stop.spec.ts` — `ThreadsService` is built with a `fleetTickets` mock as its last constructor argument; assertions are unchanged.
- `apps/api/src/fleet/threads/thread-mode-change.spec.ts` — `ThreadsService` is built with a `fleetTickets` mock as its last constructor argument; assertions are unchanged.
- `apps/api/test/integration/thread-flow-preapproval.integration.spec.ts` — `ThreadsService` is built with a `fleetTickets` stub as its last constructor argument; assertions are unchanged.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the POST /projects/:slug/threads case gains a ticketRef request and the ticket field in the response, as the api-testing rule requires.
- `openapi.json` — regenerated by `bun run generate` for `CreateThreadDto.ticketRef` and `ThreadDto.ticket`.
- `apps/cli/src/generated/types.gen.ts` — regenerated by `bun run generate`; never hand-edited.

**US-002**
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ThreadListFilter` gains `ticketRef`; `ChatThreadDetail` gains `ticketOpenPr`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ThreadDetailDto` gains `ticketOpenPr`.
- `apps/api/src/fleet/threads/threads.controller.ts` — parses the `ticket` query.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `list` applies the `ticketRef` filter.
- `apps/api/src/fleet/threads/threads.service.ts` — `get` computes `ticketOpenPr`.
- `apps/api/src/fleet/threads/workspace-threads.service.ts` — `get` sets `ticketOpenPr: false`.
- `apps/api/src/fleet/threads/workspace-threads.service.spec.ts` — the closed-world `toEqual` on the workspace detail (around line 218) gains `ticketOpenPr: false`; every other field is unchanged.
- `apps/api/src/fleet/tickets/dto/ticket-fleet-job.dto.ts` — `TicketFleetJobDto` gains `repoId` and `threadId`.
- `apps/api/src/fleet/tickets/prisma-fleet-tickets.repository.ts` — the `TicketJobRow` interface gains `repoId` and `threadId`, and `findJobsForTicket` selects both.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — closed-world assertions on the `get()` detail now include `ticketOpenPr: false` for threads without a ticket; every other detail field is unchanged.
- `apps/api/src/fleet/threads/threads.controller.spec.ts` — assertions on the filter passed to `list` are unchanged for `q` and `mine`; new cases cover `ticket`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the thread list case gains `?ticket=`, the thread detail case gains `ticketOpenPr`, and the ticket fleet-jobs case gains `repoId` and `threadId`.
- `openapi.json` — regenerated by `bun run generate` for `ThreadDetailDto.ticketOpenPr` and `TicketFleetJobDto.repoId` / `threadId`.
- `apps/cli/src/generated/types.gen.ts` — regenerated by `bun run generate`; never hand-edited.

**US-003**
- `apps/api/src/fleet/threads/threads.service.ts` — `plan` and `run` take `ticketActor` and add `ticketRefs`.
- `apps/api/src/fleet/threads/thread-route.commands.ts` — `thread.plan` and `thread.run` pass `{ principal, projectSlug: input.slug }` as the sixth argument.
- `apps/api/src/fleet/threads/thread-route.commands.spec.ts` — `toHaveBeenCalledWith` assertions on `threads.plan` / `threads.run` now include the sixth `ticketActor` argument; the first five arguments are unchanged.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — new plan/run cases with a linked ticket; the existing exact-equality dispatch assertions for threads without a ticket are unchanged.

**US-004**
- `apps/api/src/fleet/threads/dto/thread-handoff.dto.ts` — `RunThreadDto` gains `acknowledgeOpenPr`.
- `apps/api/src/fleet/threads/threads.service.ts` — `run` forwards `acknowledgeOpenPr`.
- `apps/api/src/fleet/threads/dto/thread-handoff.dto.spec.ts` — the `RunThreadDto` cases now accept `acknowledgeOpenPr: true` and refuse a non-boolean; the `PlanThreadDto` cases are unchanged.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — new run cases for `acknowledgeOpenPr`; existing assertions are unchanged.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the thread run case gains `acknowledgeOpenPr`.
- `openapi.json` — regenerated by `bun run generate` for `RunThreadDto.acknowledgeOpenPr`.
- `apps/cli/src/generated/types.gen.ts` — regenerated by `bun run generate`; never hand-edited.

**US-005**
- `apps/web/lib/fleet-types.ts` — `TicketFleetJobDto` gains `repoId` and `threadId`.
- `apps/web/lib/thread-types.ts` — `ThreadDto` gains optional `ticket`; `ThreadDetailDto` gains optional `ticketOpenPr`.

**US-006**
- `apps/web/components/TicketHeader.vue` — gains the `nextStep` prop and the `ticket-primary-action` / `ticket-fix-pr` links; `threadHref` and `ticket-start-thread` stay in this story.
- `apps/web/i18n/locales/en.json` — adds `fleet.tickets.next.*`.
- `apps/web/i18n/locales/zh.json` — adds `fleet.tickets.next.*`.

**US-007**
- `apps/web/components/TicketHeader.vue` — removes the `threadHref` prop and the `ticket-start-thread` link, which the page no longer passes.
- `apps/web/i18n/locales/en.json` — removes the orphaned `fleet.tickets.startThread`.
- `apps/web/i18n/locales/zh.json` — removes the orphaned `fleet.tickets.startThread`.
- `apps/web/pages/[project]/tickets/[ref].vue` — `threadHref` is replaced by the next-step action built from `useTicketNextStep`; the existing import line of isLinkableTicket and ticketDispatchQuery from ~/lib/fleet-ticket-links stays exactly as it is, and the now-unused ticketThreadStartLink import is removed so lint stays at zero warnings.
- `apps/web/tests/pages/ticket-start-thread.spec.ts` — its header-mount cases (around lines 84-101) and page-mount cases (around lines 108-136) move from `threadHref` / `ticket-start-thread` to `nextStep` / `ticket-primary-action`, and the page-mount cases stub the fleet-jobs and threads reads; the invariants are the same gating (`thread.create`, linkable ticket, hidden in edit mode) and the same /web/threads/new?ticket=WEB-3 href for the write-spec step.

**US-008**
- `apps/web/lib/ticket-thread-start.ts` — `TicketForThread` gains `status?`.
- `apps/web/lib/thread-create.ts` — `toCreateThreadBody` gains the `ticketRef` parameter.
- `apps/web/pages/[project]/threads/new.vue` — keeps a linkable prefilled ticket ref and passes it to `toCreateThreadBody`.
- `apps/web/components/fleet/threads/ThreadHeader.vue` — gains the `projectSlug` prop and the `thread-ticket-link`.
- `apps/web/pages/[project]/threads/[id].vue` — passes `projectSlug` to the header.
- `apps/web/tests/pages/threads-new-ticket-prefill.spec.ts` — new cases for the `ticketRef` in the create body; existing `toMatchObject` assertions are unchanged.

**US-009**
- `apps/web/lib/thread-handoff-form.ts` — `toThreadHandoffBody` gains the `opts` parameter.
- `apps/web/components/fleet/threads/ThreadHandoffDialog.vue` — gains the `ticket` / `ticketOpenPr` props, the closed note and the acknowledgement checkbox.
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — passes `thread.ticket` and `thread.ticketOpenPr` to the dialog.
- `apps/web/tests/components/thread-action-bar.spec.ts` — new cases with a linked ticket; existing assertions are unchanged.
- `apps/web/i18n/locales/en.json` — adds `fleet.threads.handoff.ticketClosed`, `openPrAck`, `openPrAckRequired`.
- `apps/web/i18n/locales/zh.json` — adds the same three keys.

### Seams

- US-003 consumes US-001's `ChatThreadRecord.ticket`: thread fixtures with `ticket` set drive the `ticketRefs` assertions through the `thread.plan` / `thread.run` route commands.
- US-006 consumes US-005's `ticketNextStep`: the composable test feeds API answers and asserts the step the helper returns.
- US-007 consumes US-006's `useTicketNextStep` and `TicketHeader.nextStep`: the page test mounts the real page and header and asserts the rendered link per step.
- US-009 consumes US-002's `ticketOpenPr` and US-001's `ticket` through the `thread` prop of `ThreadActionBar`, which the thread page already passes.

## Acceptance Criteria

### US-001

1. [unit] `validateCreateThread({ kind: 'REPO', repoId: 'r1', feature: 'web-3-login', title: 'T', backend, ticketRef: 'WEB-3' }, 'main')` returns a REPO value with `ticketRef: 'WEB-3'`.
2. [unit] `validateCreateThread` for a REPO input with `ticketRef: ' web-3 '` returns `ticketRef: 'WEB-3'`.
3. [unit] `validateCreateThread` for a REPO input with `ticketRef: null` returns `ticketRef: null`.
4. [unit] `validateCreateThread` for a REPO input with `ticketRef: 'web 3'` throws the `threads.input` validation error with `reason: 'ticketRef'`.
5. [unit] `validateCreateThread` for a `kind: 'PROJECT'` input with `ticketRef: 'WEB-3'` throws the `threads.input` validation error with `reason: 'ticketRef'`.
6. [unit] `ThreadsService.create` for a REPO input with `ticketRef: 'WEB-3'`, where `resolveForDispatch` returns `[{ id: 't1', ref: 'WEB-3', title: 'Login', status: 'CREATED' }]`, calls `resolveForDispatch` with the project id and `['WEB-3']` and the repository `create` with `ticketId: 't1'`.
7. [unit] `ThreadsService.create` for a REPO input without `ticketRef` calls the repository `create` with `ticketId: null`.
8. [unit] `ThreadsService.create` for a REPO input whose `resolveForDispatch` throws the `fleet.dispatchInput` validation error never calls the repository `create`.
9. [integration] `POST /projects/:slug/threads` with a REPO body and `ticketRef` naming an open ticket of the project answers 201 with `ticket.ref` equal to that ref.
10. [integration] `POST /projects/:slug/threads` with a REPO body and `ticketRef` naming a CLOSED ticket answers 400.
11. [integration] `GET /projects/:slug/threads/:id` for a thread created with a ticket answers `ticket` with that ticket's `ref`, `title` and `status`.
12. [integration] `GET /projects/:slug/threads/:id` for a thread whose ticket was soft-deleted answers `ticket: null`.
13. [integration] `PATCH /projects/:slug/threads/:id` with a new `maxCostUsd` for a thread created with a ticket answers the same `ticket.ref` (the `updateCap` write path).

### US-002

1. [integration] `GET /projects/:slug/threads?ticket=WEB-3` answers only the threads whose linked ticket is `WEB-3`.
2. [integration] `GET /projects/:slug/threads?ticket=web-3` answers the same threads as `?ticket=WEB-3`.
3. [integration] `GET /projects/:slug/threads?ticket=WEB-0` answers 400 with `reason: 'ticket'`.
4. [integration] `GET /projects/web/threads?ticket=OTH-3`, where `OTH` is another project's key and that project has a thread linked to `OTH-3`, answers no threads.
5. [integration] `GET /projects/:slug/threads?ticket=WEB-3` after `WEB-3` was soft-deleted answers no threads.
6. [unit] `ThreadsService.get` for a thread whose `ticket` has id `t1`, with `findOpenVcsPrLinks` returning one link, answers `ticketOpenPr: true` and called `findOpenVcsPrLinks` with `['t1']`.
7. [unit] `ThreadsService.get` for a thread whose `ticket` is non-null, with `findOpenVcsPrLinks` returning `[]`, answers `ticketOpenPr: false`.
8. [unit] `ThreadsService.get` for a thread whose `ticket` is null answers `ticketOpenPr: false` and never calls `findOpenVcsPrLinks`.
9. [unit] `WorkspaceThreadsService.get` answers `ticketOpenPr: false`.
10. [integration] `GET /projects/:slug/tickets/:ref/fleet-jobs` for a ticket linked to a job dispatched from a thread answers that job with `threadId` equal to the thread id and `repoId` equal to the job's repo id.
11. [integration] `GET /projects/:slug/tickets/:ref/fleet-jobs` for a job dispatched from the Dispatch form answers `threadId: null`.

### US-003

1. [unit] `ThreadsService.plan` for a published thread whose `ticket` is `{ ref: 'WEB-3', status: 'CREATED' }`, given a `ticketActor`, calls `fleetJobs.dispatch` with a DTO whose `ticketRefs` is `['WEB-3']`.
2. [unit] `ThreadsService.plan` for that thread passes the given `ticketActor` in the `dispatch` options next to `threadId` and `auditKey: 'thread.plan'`.
3. [unit] `ThreadsService.plan` for a thread whose `ticket` has status `CLOSED` calls `fleetJobs.dispatch` with a DTO that has no `ticketRefs` key.
4. [unit] `ThreadsService.plan` for a thread whose `ticket` has status `CLOSED` calls `fleetJobs.dispatch` with options that have no `ticketActor` key.
5. [unit] `ThreadsService.plan` for a thread whose `ticket` has status `REJECTED` calls `fleetJobs.dispatch` with a DTO that has no `ticketRefs` key.
6. [unit] `ThreadsService.plan` for a thread whose `ticket` is null calls `fleetJobs.dispatch` with a DTO that has no `ticketRefs` key.
7. [unit] `ThreadsService.run` for a planned thread whose `ticket` is `{ ref: 'WEB-3', status: 'VERIFIED' }`, given a `ticketActor`, calls `fleetJobs.dispatch` with a DTO whose `ticketRefs` is `['WEB-3']`.
8. [unit] `ThreadsService.run` for that thread passes the given `ticketActor` in the `dispatch` options.
9. [unit] `ThreadsService.run` for a thread whose `ticket` has status `CLOSED` calls `fleetJobs.dispatch` with a DTO that has no `ticketRefs` key.
10. [unit] Running the `thread.plan` route command with principal `p` and slug `web` calls `ThreadsService.plan` with sixth argument `{ principal: p, projectSlug: 'web' }`.
11. [unit] Running the `thread.run` route command with principal `p` and slug `web` calls `ThreadsService.run` with sixth argument `{ principal: p, projectSlug: 'web' }`.
12. [unit] `ThreadsService.plan` for a published thread `th1` whose `ticket` is null, given a `ticketActor`, passes exactly `{ threadId: 'th1', auditKey: 'thread.plan' }` as the `fleetJobs.dispatch` options.

### US-004

1. [unit] `RunThreadDto` validation accepts `{ acknowledgeOpenPr: true }`.
2. [unit] `RunThreadDto` validation refuses `{ acknowledgeOpenPr: 'yes' }`.
3. [unit] `ThreadsService.run` with `input.acknowledgeOpenPr: true` calls `fleetJobs.dispatch` with `acknowledgeOpenPr: true`.
4. [unit] `ThreadsService.run` without `acknowledgeOpenPr` calls `fleetJobs.dispatch` with a DTO that has no `acknowledgeOpenPr` key.
5. [integration] `POST /projects/:slug/threads/:id/run` for a planned thread linked to a CREATED ticket links the new job to the ticket.
6. [integration] The same request, by a principal who may start the ticket, moves the ticket to `IN_PROGRESS` once the after-commit ticket effect has run.
7. [integration] `POST /projects/:slug/threads/:id/run` for a planned thread whose ticket has an open VCS PR link, without `acknowledgeOpenPr`, answers 409.
8. [integration] That refused request creates no job.
9. [integration] The same request with `acknowledgeOpenPr: true` answers 201 with a job linked to the ticket.
10. [integration] `POST /projects/:slug/threads/:id/plan` for a published thread whose ticket is CLOSED answers 201 with a job linked to no ticket.

### US-005

1. [unit] `ticketNextStep` with a RUN job in state `RUNNING` and a completed PLAN returns `null`.
2. [unit] `ticketNextStep` with a COMPLETED RUN job whose `resultPrUrl` matches a link with `prState: 'open'` and `prNumber: 42` returns `{ kind: 'review', repoId: <the job's repoId>, prNumber: 42 }`.
3. [unit] `ticketNextStep` with that link at `prState: null` returns the `review` step for PR 42.
4. [unit] `ticketNextStep` with that link at `prState: 'merged'` returns `null`.
5. [unit] `ticketNextStep` with an older COMPLETED RUN whose PR is open and a newer COMPLETED RUN whose PR is merged returns `null`.
6. [unit] `ticketNextStep` with a COMPLETED PLAN job and no RUN job returns an `implement` step whose `plan` is that PLAN job.
7. [unit] `ticketNextStep` with a COMPLETED PLAN job and only a FAILED RUN job queued after it returns the `implement` step for that PLAN.
8. [unit] `ticketNextStep` with a COMPLETED PLAN job, a COMPLETED RUN queued after it whose PR link has `prState: 'closed'`, and a thread `{ id: 'th1', status: 'ACTIVE' }`, returns `{ kind: 'openThread', threadId: 'th1' }`.
9. [unit] `ticketNextStep` with a COMPLETED PLAN job whose `threadId` is `th1`, no RUN, and a thread `{ id: 'th1', status: 'ARCHIVED' }` returns an `implement` step with `threadId: null`.
10. [unit] `ticketNextStep` with no jobs and a thread `{ id: 'th1', status: 'ARCHIVED' }` returns `{ kind: 'writeSpec' }`.
11. [unit] `ticketNextStepHref` for `{ kind: 'review', repoId: 'r1', prNumber: 42 }` and slug `web` returns `{ path: '/web/fleet/dispatch', query: { command: 'REVIEW', repoId: 'r1', prNumber: '42' } }`, and `ticketFixHref` for it returns the same with `command: 'FIX'`.
12. [unit] `ticketNextStepHref` for an `implement` step with `threadId: 'th1'` returns `{ path: '/web/threads/th1' }`.
13. [unit] `ticketNextStepHref` for an `implement` step with `threadId: null` whose plan has `repoId: 'r1'`, `feature: 'web-3-login'`, `resultBranch: 'feat/web-3-login'`, with ticket ref `WEB-3`, returns query `{ command: 'RUN', repoId: 'r1', feature: 'web-3-login', ref: 'feat/web-3-login', tickets: 'WEB-3' }`.
14. [unit] `ticketNextStepHref` for `{ kind: 'writeSpec' }` with ticket ref `WEB-3` returns `{ path: '/web/threads/new', query: { ticket: 'WEB-3' } }`.

### US-006

1. [unit] `useTicketNextStep('web', 'WEB-3').load([], { runs: true, threads: false })` calls `GET /projects/web/tickets/WEB-3/fleet-jobs`.
2. [unit] `useTicketNextStep('web', 'WEB-3').load([], { runs: false, threads: true })` calls `GET /projects/web/threads` with query `{ ticket: 'WEB-3', size: '20' }`.
3. [unit] `load([], { runs: false, threads: false })` makes no request and sets `step` to `{ kind: 'writeSpec' }`.
4. [unit] `load([], { runs: false, threads: true })` whose threads answer lists an `ARCHIVED` thread first and an `ACTIVE` thread `th2` second sets `step` to `{ kind: 'openThread', threadId: 'th2' }`.
5. [unit] `load([], { runs: true, threads: false })` whose fleet-jobs request rejects leaves `step` null and shows no toast.
6. [unit] `load([], { runs: true, threads: false })` whose fleet-jobs answer is `{}` leaves `step` null.
7. [unit] Two `load` calls where the first one's fleet-jobs read (answering an open-PR RUN) settles after the second one's (answering no jobs) end with `step` `{ kind: 'writeSpec' }`.
8. [unit] `TicketHeader` with `nextStep` `{ labelKey: 'fleet.tickets.next.writeSpec', href: { path: '/web/threads/new', query: { ticket: 'WEB-3' } } }` renders `ticket-primary-action` with the text "Write a spec".
9. [unit] That `ticket-primary-action` links to `{ path: '/web/threads/new', query: { ticket: 'WEB-3' } }`.
10. [unit] `TicketHeader` with a `nextStep` that has `fixHref` renders `ticket-fix-pr` with the text "Fix PR".
11. [unit] `TicketHeader` with `nextStep: null` renders no `ticket-primary-action`.
12. [unit] `TicketHeader` with `nextStep: null` and a `dispatchHref` still renders `ticket-fleet-dispatch`.
13. [unit] `TicketHeader` in editing mode renders no `ticket-primary-action`.

### US-007

1. [unit] The ticket page for a CREATED ticket with no jobs, no threads and `thread.create` held renders `ticket-primary-action` with the text "Write a spec".
2. [unit] The ticket page for the same ticket without `thread.create` renders no `ticket-primary-action`.
3. [unit] The ticket page for a CLOSED ticket renders no `ticket-primary-action`.
4. [unit] The ticket page whose fleet-jobs answer holds a COMPLETED RUN with an open PR link (PR 42), with `fleet.ticket-job.read` and `fleet.job.dispatch` held and a fleet repo, renders `ticket-primary-action` with the text "Review PR".
5. [unit] On that page, `ticket-fix-pr` links to the dispatch form with `command: 'FIX'` and `prNumber: '42'`.
6. [unit] The same page without `fleet.job.dispatch` renders no `ticket-primary-action`.
7. [unit] The ticket page whose fleet-jobs answer holds a COMPLETED PLAN with `threadId: null`, with `fleet.ticket-job.read` and `fleet.job.dispatch` held and a fleet repo, renders `ticket-primary-action` with the text "Implement" linking to the dispatch form with `command: 'RUN'`.
8. [unit] The ticket page whose threads answer holds an ACTIVE thread `th1` and whose fleet-jobs answer is empty, with `thread.read` held, renders `ticket-primary-action` with the text "Open spec thread" linking to `/web/threads/th1`.
9. [unit] The same page without `thread.read` makes no threads request.
10. [unit] The ticket page, with `fleet.ticket-job.read` held, makes at least one more fleet-jobs read when the `ticket-fleet-runs` stub's `onChanged` handler is called (which runs `refetchAll`).
11. [unit] The ticket page whose links read resolves after mount with an open PR link for a COMPLETED RUN's `resultPrUrl` (PR 42), with `fleet.ticket-job.read` and `fleet.job.dispatch` held and a fleet repo, ends with `ticket-primary-action` showing "Review PR".
12. [unit] The ticket page whose permission keys (`thread.create`, `fleet.ticket-job.read`) resolve only after mount, with `permissionsPending` true at mount, for a CREATED ticket with no jobs and no threads, ends with `ticket-primary-action` showing "Write a spec".

### US-008

1. [unit] `toCreateThreadBody(repoValues, 'WEB-3')` returns a body with `ticketRef: 'WEB-3'`.
2. [unit] `toCreateThreadBody(repoValues, null)` returns a body with no `ticketRef` key.
3. [unit] `toCreateThreadBody(projectValues, 'WEB-3')` returns a PROJECT body with no `ticketRef` key.
4. [unit] The new-thread page opened with `?ticket=WEB-3`, whose ticket read answers status `CREATED`, posts a create body with `ticketRef: 'WEB-3'`.
5. [unit] The new-thread page opened with `?ticket=WEB-3`, whose ticket read answers status `CLOSED`, posts a create body with no `ticketRef` key.
6. [unit] The new-thread page opened with `?ticket=WEB-3`, whose ticket read fails, posts a create body with no `ticketRef` key.
7. [unit] `ThreadHeader` with `projectSlug: 'web'` and a thread whose `ticket.ref` is `WEB-3` renders `thread-ticket-link` with the text `WEB-3`.
8. [unit] That `thread-ticket-link` links to `/web/tickets/WEB-3`.
9. [unit] `ThreadHeader` with `projectSlug: 'web'` and a thread with `ticket: null` renders no `thread-ticket-link`.
10. [unit] `ThreadHeader` without `projectSlug` and a thread with a ticket renders no `thread-ticket-link`.

### US-009

1. [unit] `toThreadHandoffBody(values, 'RUN', { acknowledgeOpenPr: true })` returns a body with `acknowledgeOpenPr: true`.
2. [unit] `toThreadHandoffBody(values, 'PLAN', { acknowledgeOpenPr: true })` returns a body with no `acknowledgeOpenPr` key.
3. [unit] `ThreadHandoffDialog` open for `PLAN` with `ticket: { ref: 'WEB-3', status: 'CLOSED' }` renders `thread-handoff-ticket-closed` with text naming `WEB-3`.
4. [unit] `ThreadHandoffDialog` open for `PLAN` with `ticket: { ref: 'WEB-3', status: 'CREATED' }` renders no `thread-handoff-ticket-closed`.
5. [unit] `ThreadHandoffDialog` open for `RUN` with `ticket: { ref: 'WEB-3', status: 'CREATED' }` and `ticketOpenPr: true` renders `thread-handoff-ack-open-pr`.
6. [unit] That dialog, submitted with the acknowledgement unticked, renders the `openPrAckRequired` message in `thread-handoff-error`.
7. [unit] That dialog, submitted with the acknowledgement unticked, emits no `submit` event.
8. [unit] That dialog, submitted with the acknowledgement ticked, emits `submit` with a body whose `acknowledgeOpenPr` is true.
9. [unit] `ThreadHandoffDialog` open for `RUN` with `ticketOpenPr: false` renders no `thread-handoff-ack-open-pr`.
10. [unit] `ThreadHandoffDialog` open for `RUN` with `ticketOpenPr: true` and a CLOSED ticket renders no `thread-handoff-ack-open-pr`.
11. [unit] `ThreadActionBar` mounted with a thread whose `ticket` is `{ ref: 'WEB-3', status: 'CREATED', ... }` and `ticketOpenPr: true`, after its Run button is clicked, renders `thread-handoff-ack-open-pr`.
12. [unit] `ThreadActionBar` mounted with a thread whose `ticket` has status `CLOSED`, after its Plan button is clicked, renders `thread-handoff-ticket-closed`.
