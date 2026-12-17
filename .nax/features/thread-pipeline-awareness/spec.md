<!-- spec-writing: completed-through-phase-5 -->
# SPEC: Thread pipeline awareness and outcome notes

## Summary

A thread's agent learns the fleet pipeline and hears back from the work it starts. `koda_dispatch_job` tells the
model that PLAN needs a committed spec and RUN needs a committed PRD, and its proposal is refused before an approval
card exists when that file is not at the ref. Every job a thread started (through `koda_dispatch_job`,
`koda_requeue_job`, or the REPO thread's Plan and Run buttons) posts a system note to that thread when it ends, and
every flow a thread started posts a note at each step and state change. Each note is also handed to the agent once,
at the start of its next turn. A job that failed, crashed, escalated or was cancelled, and a flow that is waiting for
an answer, stopped or completed, also starts an agent turn by itself, so the agent reports the outcome without being
asked. Separately, numbered lists in rendered markdown get enough left room for three-digit markers.

This is feature 2 of the approved design `docs/superpowers/specs/2026-12-17-thread-grow-in-place-design.md`
(sections 6.3 and 6.4, with the owner's option C for wake-ups), plus the list-marker fix found in feature 1's live
check.

## Motivation

On 2026-12-16 the owner asked a PROJECT thread on koda-prod to "bundle tickets into one nax run". The agent proposed
a RUN through `koda_dispatch_job`; nothing told it that RUN needs `.nax/features/<f>/prd.json` committed at the ref,
so the approved job failed at checkout (`checkout: no prd.json at ref`, $0). The thread never heard: the only note a
thread receives is the approval outcome ("Action ... was approved and done: dispatched ... QUEUED",
`request-outcome-note.ts`). The owner had to ask before the agent looked the job up. A job started from a thread is
deliberately not bound to it (2b2-R1, `dispatch-job-tool.ts`), so no path links a job's end back to the thread.
Flows started from a REPO thread record `FleetFlow.threadId`, but their progress reaches only notifications and the
flow page.

In feature 1's live check (2026-12-17), a 120-item numbered reply showed its markers clipped on the left: the
transcript scroller clips overflow, and `.markdown-body ol` has `pl-5` (20px), narrower than a marker such as `120.`.

## Design

### Approach

**Pre-check (6.3).** A new `DispatchPreCheckService` with
`check(input: { repoId: string; command: 'RUN' | 'PLAN' | 'REVIEW' | 'FIX'; feature?: string; ref?: string; planFrom?: string }): Promise<DispatchPreCheck>`
looks the repository up with `IFleetJobRepository.findRepo(repoId)` and reads one file through the existing
`FleetRepoFilesReader.read(repo, path, ref)` (GitHub and GitLab contents API, the App or project token it already
uses). For RUN the path is `.nax/features/<feature>/prd.json`; for PLAN it is `planFrom`; REVIEW and FIX are not
checked. The ref is the input's `ref`, or the repository's default branch when absent. The service answers
`{ kind: 'ok' }` when the file is read (or exists but is unreadable as text: `NaxFileUnreadableException`),
`{ kind: 'missing', path, ref }` on `NotFoundAppException`, and `{ kind: 'unchecked' }` on any other error (forge down,
token refused, repository row gone), logging the error class only. `dispatchJobTool`'s `preview` calls it after
`assertDispatchable`: `missing` throws `ToolInputError` (no approval request is created, because preview runs before
one exists), `unchecked` appends the line `pre-check: not run (repository host unavailable)` to the preview text,
`ok` adds nothing. `execute` does not re-check; the runner's checkout check stays the backstop. The refusal texts
stay short, because `ToolInputError` cuts its detail at 200 characters: `prd_missing` with detail `<path> at <ref>`,
and `spec_missing` with detail `<planFrom> at <ref>`; the guidance on what to do lives in the descriptor.

**Module.** The reader providers (`GithubFleetRepoFilesReader`, `GitlabFleetRepoFilesReader`, `FleetRepoFilesRouter`,
`FakeFleetRepoFilesReader` and the `FLEET_REPO_FILES_READER` factory) move out of `RepoConfigModule` into a new
controller-free `RepoFilesModule` (`apps/api/src/fleet/repo-config/repo-files.module.ts`), which imports
`GitBrokerModule` and `FleetJobsModule`, also provides `DispatchPreCheckService`, and exports
`FLEET_REPO_FILES_READER` and `DispatchPreCheckService`. `RepoConfigModule` imports `RepoFilesModule` in place of the
moved providers, so `ConfigJobsService` resolves the same reader; `AssistantModule` imports `RepoFilesModule`, never
`RepoConfigModule`.

**Job-to-thread link.** `FleetJob` gains `originThreadId String?` (no foreign key, like `requestedById`): the thread
whose turn or buttons started the job. It never binds the job to the thread (no idle-thread lock, unlike
`opts.threadId`). `FleetJobsService.dispatch` takes `opts.originThreadId` and stores it; `FleetJobsService.requeue`
takes an optional `opts.originThreadId` and, when given, overwrites the job's value in the requeue transition
(`FleetJobPatch`'s `Mutable` gains `'originThreadId'`). A requeue without it (the job page, a budget override) keeps
the job's existing origin thread, which therefore hears about the new attempt too. The
dispatch and requeue tools pass `ctx.threadId` when it is non-null; `ThreadsService.plan` and `ThreadsService.run`
pass their `threadId`.

**One outbox event, one subscriber.** A new outbox event type `fleet_thread_outcome` (constant
`FLEET_THREAD_OUTCOME` in `apps/api/src/fleet/common/thread-outcome-events.ts`, a file with no Nest imports) carries
`{ eventId, threadId, projectId, note, wake, requester: { type: 'USER' | 'AGENT', id } }`. The note text is built at
enqueue time by pure functions in the same file, so the subscriber only stores it. Producers record it inside the
transaction that makes the change:

- `FleetJobOutcomeRecorder.onTerminal(job)` records one event when `job.originThreadId` is non-null, `job.flowId` is
  null (a flow step job is reported by its flow) and the job is not a THREAD job, before the existing
  agent-requester early return (an agent-requested job still reports to its thread). Event id
  `<jobId>:<leaseEpoch>:thread`. `wake` is true for `FAILED`, `CRASHED`, `ESCALATED` and `CANCELLED`, false for
  `COMPLETED`. Requester is the job's `requestedByType` / `requestedById`.
- `FleetFlowAdvanceService` records one event per flow activity it writes (`flow.started`, `flow.step`,
  `flow.feature_ready`, `flow.waiting_merge`, `flow.completed`, `flow.stopped`) and in the `wait_answer` branch, when
  the flow's `threadId` is non-null. `wake` is true for waiting-answer, stopped and completed. Requester is the flow's
  `createdByType` / `createdById`. Event ids: `<flowId>:started`, `<flowId>:step:<jobId>`,
  `<flowId>:ready:<featureId>`, `<flowId>:waiting_merge:<n>` where `<n>` is the count of READY features,
  `<flowId>:questions:<jobId>`, `<flowId>:stopped`, `<flowId>:completed`.

`ThreadOutcomeSubscriber` (assistant module, `@SystemWriter('system.thread.ingest')`, registered on the
`FanOutPublisher` like `AssistantActionOutcomeSubscriber`) handles the event in one transaction: lock the thread row
(skip if gone), skip if a `ThreadOutcome` row with that `eventId` exists (redelivery), insert the `role: 'system'`
note message, insert the `ThreadOutcome` ledger row, and, when the event wakes and the thread may be woken, insert
the wake message. After commit it publishes the thread bus `message` events (note, then wake message) and one
`thread` event, and, when a wake message was inserted, emits `THREAD_WAITING_CHECK` for the thread.

**Note text (English, agent-facing, like `requestOutcomeNote`).**

- Job: `Job <id> (<command> <feature> in <owner>/<name>) ended <STATE>[: <stateReason>]. Cost $<costSpentUsd>.[ PR: <resultPrUrl>]`
  — the cost is this attempt's `costSpentUsd`; the reason is cut to 300 characters with `…`; `<owner>/<name>` falls back to the repo id when the repo row is
  gone.
- Flow started: `Flow <flowId> (<feature>) started.`
- Flow step: `Flow <flowId> (<feature>): step <STEP> started, job <jobId>.`
- Flow feature ready: `Flow <flowId>: feature <feature> is ready[ (PR #<n>)].`
- Flow waiting merge: `Flow <flowId> is waiting for its pull requests to be merged.`
- Flow questions: `Flow <flowId> (<feature>) is waiting for an answer at <STEP>: <count> question(s). Answer them on the flow page.`
- Flow stopped: `Flow <flowId> (<feature>) stopped: <stopReason>[ — <detail>]` — detail cut to 300 characters.
- Flow completed: `Flow <flowId> (<feature>) completed.[ PR #<n>.]` — a flow completes at two sites with one event id
  `<flowId>:completed`: in `writeDecision` (the last feature turned READY; `<feature>` and `<n>` are that feature's
  name and `prNumber`) and in `decide()` when no feature is active and `nextFlowFeature` answers `complete`
  (`<feature>` is the flow's first feature by `position`, and the PR clause is omitted).

The flow note builders live in a US-003 file, `apps/api/src/fleet/flows/flow-thread-notes.ts`; the job note builder
and the payload contract live in US-002's `thread-outcome-events.ts`.

**Ledger and delivery.** A new table `ThreadOutcome` (`id`, `threadId` FK to `ChatThread` on delete cascade,
`eventId` unique, `content` text, `wake` boolean, `noteMessageId`, `deliveredAt`, `deliveredMessageId`, `createdAt`,
index `[threadId, deliveredAt]`) mirrors the delivery columns of `AssistantActionRequest`. The repository's
`deliverOutcomeNotes` appends the thread's undelivered `ThreadOutcome` contents (oldest first) after the undelivered
action notes, both under the existing header and the shared `MAX_DELIVERED_NOTES` (20) bound and the byte bound of
`deliveryText`, and marks the delivered rows with `deliveredAt` and `deliveredMessageId`.
`PrismaFleetJobRepository.initialMessageText` rebuilds the same text from both tables by `deliveredMessageId`.

**Wake (option C).** A wake message is a `ChatMessage` with `role: 'user'`, `status: 'waiting'`, `origin: 'wake'`
(new nullable column), `authorUserId` / `authorType` set to the event's requester, `clientMessageId`
`wake-<ledgerId>`, and the fixed content `THREAD_WAKE_TEXT`:
`Koda: work you started has an update. Read the updates above, tell the person what happened and suggest the next step. Do not propose a new job, requeue or flow unless the person asks for it.`
The existing waiting path (`ThreadWaitingListener` -> `ThreadsService.startWaitingTurn`, and the
`ThreadWaitingSweeper` for a lost event) starts the turn as that author, applying the send checks (cost cap, budget,
runner, session ownership). A refused start errors the wake message with the refusal key, as for any waiting
message; the note itself stays. The subscriber inserts no wake message when the thread's status is not `ACTIVE`, when
the thread already holds a `waiting` message with `origin: 'wake'`, or when the thread already holds
`THREAD_QUEUED_INPUT_LIMIT` queued messages (`waiting` or `steering`); the note and ledger row are still written.

**Web.** `ChatMessageDto` (API and web) gains `origin: string | null`. `ThreadMessage.vue` shows the author of a user
message whose `origin` is `wake` as `fleet.threads.message.wake` ("Koda (automatic)") instead of "You". In
`globals.css`, `.markdown-body ol` keeps `list-decimal` and its left padding becomes `2.5em` (`ps-[2.5em]`), wide
enough for a four-character marker such as `120.` at any font size.

**Descriptor (6.3).** `KODA_DISPATCH_JOB.description` and the MCP description of `koda_dispatch_job` add the order:
a PLAN needs its spec committed at `ref` and named by `planFrom`; a RUN needs `.nax/features/<feature>/prd.json`
committed at `ref`, which a completed PLAN commits to its branch (usually `feat/<feature>`), so the RUN's `ref` is
that branch; several tickets are worked as one by writing and committing one spec for them, then PLAN and RUN of that
one feature; a proposal whose file is missing is refused (the MCP wording says "a call whose file is missing is
refused", because an MCP call runs at once).

### Integration

Read-only symbols (verified on main 959d8d29c):

- `FleetRepoFilesReader.read(repo: FleetRepoRef, path: string, ref: string): Promise<NaxFileContent>` and the
  `FLEET_REPO_FILES_READER` token (`apps/api/src/fleet/repo-config/fleet-repo-files.reader.ts`); throws
  `NotFoundAppException` (`fileNotFound()`) when the file is absent, `NaxFileUnreadableException` when it is not text
  or too large, `ForgeErrorException` / `RepoUnreachableException` through `forgeCall`.
- `IFleetJobRepository.findRepo(repoId): Promise<FleetRepoRef | null>` (exported `FLEET_JOB_REPOSITORY`, used the same
  way by `ConfigJobsService`).
- `allocateThreadSeq(client, threadId)` (`apps/api/src/fleet/threads/domain/chat-thread.domain.ts:48`).
- `THREAD_WAITING_CHECK` / `ThreadWaitingCheckEvent` (`apps/api/src/fleet/threads/thread-waiting-check.event.ts`),
  `THREAD_QUEUED_INPUT_LIMIT = 5` (`apps/api/src/fleet/threads/thread-send-rules.ts`).
- `FanOutPublisher.register(type, handler)`, `ThreadEventBus.publish(event)`, and the subscriber pattern of
  `AssistantActionOutcomeSubscriber` (`apps/api/src/fleet/assistant/requests/assistant-action-outcome.subscriber.ts`).
- `deliveryText(notes, userText, maxBytes)`, `DELIVERY_HEADER`, `MAX_DELIVERED_NOTES`
  (`apps/api/src/fleet/assistant/actions/outcome-delivery.ts`).
- `FleetFlowRecord.threadId: string | null`, `createdByType`, `createdById`
  (`apps/api/src/fleet/flows/domain/fleet-flow.domain.ts`).

Changed symbols. The baseline only locates the code; the target is what to build.

- `dispatchJobTool` (`apps/api/src/fleet/assistant/tools/dispatch-job-tool.ts`).
  Baseline: `dispatchJobTool(fleetJobs, knowledge)`. Target: `dispatchJobTool(fleetJobs, knowledge, preCheck: DispatchPreCheckService)`;
  `preview` runs the pre-check; `execute` passes `{ originThreadId: ctx.threadId }` to `FleetJobsService.dispatch`
  when `ctx.threadId` is non-null.
- `requeueJobTool` (`apps/api/src/fleet/assistant/tools/requeue-job-tool.ts`). Target: `execute` calls
  `fleetJobs.requeue(ctx.actor.id, ctx.projectId, input.jobId, { originThreadId: ctx.threadId })` when
  `ctx.threadId` is non-null, and with no options otherwise.
- `FleetJobsService.dispatch` opts (`apps/api/src/fleet/jobs/fleet-jobs.service.ts:90`). Target: gains
  `originThreadId?: string`, stored on the new job. `FleetJobsService.requeue(actorId, projectId, jobId, opts?: { originThreadId?: string })`
  sets `originThreadId` in the requeue transition's `extra` when given.
- `FleetJobRecord` / `NewFleetJob` (`apps/api/src/fleet/jobs/domain/fleet-job.domain.ts`). Target: gain optional
  `originThreadId?: string | null`.
- `FleetJobOutcomeRecorder.onTerminal` (`apps/api/src/fleet/jobs/job-outcome.recorder.ts`). Target: also records
  `FLEET_THREAD_OUTCOME` as described above.
- `FleetFlowAdvanceService.record` and `writeDecision` (`apps/api/src/fleet/flows/fleet-flow-advance.service.ts`).
  Target: also record `FLEET_THREAD_OUTCOME` for flows with a thread.
- `PrismaChatThreadRepository.deliverOutcomeNotes` (`apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`).
  Target: delivery covers `ThreadOutcome` rows.
- `PrismaFleetJobRepository.initialMessageText` (`apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts`).
  Target: rebuilds from both tables.
- `ChatMessageRecord` / `ChatMessageDto` (API) and `ChatMessageDto` (web). Target: gain `origin`.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Pre-check file missing at the ref | `preview` throws `ToolInputError`; no approval request exists; the agent reads `invalid_input: prd_missing: …` or `invalid_input: spec_missing: …` (US-001) |
| Pre-check cannot run (forge error, token refused, repo row gone) | The proposal proceeds; its preview carries `pre-check: not run (repository host unavailable)` (US-001) |
| Outcome event delivered twice | The second delivery writes nothing: the `ThreadOutcome.eventId` row already exists (US-002) |
| Outcome event for a thread that was deleted | Nothing is written (US-002) |
| Malformed outcome payload | Logged as `fleet_thread_outcome: malformed payload skipped`, nothing written (US-002) |
| Thread archived or closed when a wake-worthy event arrives | Note and ledger row written, no wake message (US-004) |
| A wake message is already waiting, or the queued input is full | Note and ledger row written, no new wake message (US-004) |
| Wake turn refused (cap spent, budget paused, runner offline, another principal's live session) | The wake message is errored with the refusal key by the existing waiting path; the note stays and is delivered with the next turn (US-004) |

## Out of Scope

- Starting a flow from a thread with an assistant tool (`koda_start_flow`) and letting PROJECT threads edit or open worktrees: features 3 and 4 of the design.
- A pre-check for `koda_requeue_job`: a requeue re-runs a job whose inputs were already accepted once.
- Re-checking the file in `execute` after approval: the runner's checkout check (`checkout: no prd.json at ref`) stays the backstop.
- Validating the PRD's content (JSON shape, `branchName`) in the pre-check: only presence is checked.
- A second note when an ingest correction later marks a finished job escalated or fills its PR link (`FleetJobOutcomeRecorder.onIngestCorrection`).
- Thread notes for a flow a person stopped from the flow page (`human_stop`) or whose approval was rejected (`approval_rejected`): the person acted there.
- Thread notes for jobs dispatched from the dispatch page, schedules, PR commands or auto-review: they have no origin thread.
- Delivery of outcome notes to WORKSPACE-thread turns is covered by the shared repository code; no workspace-specific behaviour is added.
- The delivery header text `Updates on actions you proposed:` is unchanged.
- Wake turns for a COMPLETED dispatched job, a started or passed flow step, a ready feature or a merge wait: those are plain notes (owner's option C).
- Changing how the waiting path refuses or starts a turn: the wake message uses it as it is.
- `THREAD_WAKE_TEXT` and the outcome notes are English agent-facing text stored in the transcript, like `requestOutcomeNote`; only the wake message's author label is localised.
- Unordered list (`ul`) padding and every other `.markdown-body` rule are unchanged.

## Stories

### US-001: Dispatch knows the pipeline and pre-checks its file

No dependencies. Workdir: `apps/api`.

Add `DispatchPreCheckService` to the repo-config module and export it, import the repo-config module into the
assistant module, pass the service to `dispatchJobTool` from `FleetWriteTools`, run the pre-check in `preview`, and
extend the dispatch descriptions (assistant catalog and MCP catalog) with the pipeline order.

### US-002: Jobs report their end to the thread that started them

Depends on US-001. Workdir: `apps/api`.

Add the migration (`FleetJob.originThreadId`, `ChatMessage.origin`, table `ThreadOutcome`), the
`fleet_thread_outcome` event file with its note builders and payload parser, the job half of the recorder, the
origin-thread plumbing in dispatch, requeue, the two tools and the thread Plan/Run routes, the
`ThreadOutcomeSubscriber` with its repository (note, ledger, idempotency), delivery of ledger notes into the next
turn and its rebuild, `origin` on the message record and DTO, and regenerate `openapi.json` and the CLI client.

### US-003: Flows report their progress to the thread that started them

Depends on US-002. Workdir: `apps/api`.

Record `fleet_thread_outcome` events from `FleetFlowAdvanceService` for flows with a thread, with the flow note
builders in a new `flow-thread-notes.ts`.

### US-004: Failures, questions and completion wake the agent

Depends on US-002. Workdir: `apps/api`.

Give `ThreadOutcomeSubscriber` the wake branch: insert the `origin: 'wake'` waiting message under the stated
conditions and emit `THREAD_WAITING_CHECK` after commit.

### US-005: Show wake messages as Koda and give numbered lists room

Depends on US-002. Workdir: `apps/web`.

Add `origin` to the web `ChatMessageDto`, label wake messages in `ThreadMessage.vue` with en and zh strings, widen
`.markdown-body ol` padding, and add a Playwright check on a long numbered list.

### Context Files

**US-001**
- `apps/api/src/fleet/assistant/tools/dispatch-job-tool.ts` — `preview`, `execute`, `assertDispatchable`
- `apps/api/src/fleet/repo-config/fleet-repo-files.reader.ts` — reader interface and its exceptions
- `apps/api/src/fleet/repo-config/repo-config.module.ts` — where the reader is provided
- `apps/api/src/fleet/assistant/koda-tool-descriptors.ts` — `KODA_DISPATCH_JOB`
- `apps/api/src/fleet/assistant/mcp/mcp-tool-catalog.ts` — `MCP_DESCRIPTIONS.koda_dispatch_job`

**US-002**
- `apps/api/src/fleet/jobs/job-outcome.recorder.ts` — `onTerminal`
- `apps/api/src/fleet/assistant/requests/assistant-action-outcome.subscriber.ts` — the subscriber pattern to mirror
- `apps/api/src/fleet/assistant/requests/prisma-assistant-action-request.repository.ts` — `insertSystemNote`, lock helpers
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `deliverOutcomeNotes`, `mapMessage`
- `apps/api/test/integration/fleet/assistant-action-outcome.integration.spec.ts` — DB fan-out test harness to mirror

**US-003**
- `apps/api/src/fleet/flows/fleet-flow-advance.service.ts` — `record`, `writeDecision`, `recordStep`
- `apps/api/src/fleet/flows/fleet-flow-advance.service.spec.ts` — existing advance doubles
- `apps/api/src/fleet/common/thread-outcome-events.ts` — created by US-002, the payload contract the flow events follow

**US-004**
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.subscriber.ts` — created by US-002, wake branch added here
- `apps/api/src/fleet/assistant/outcomes/prisma-thread-outcome.repository.ts` — created by US-002, wake queries and `insertWakeMessage` added here
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.subscriber.spec.ts` — created by US-002; the wake unit tests go here and its fake repository gains the wake methods
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `startWaitingTurn`, `waitingBatchOf`, queued-input statuses
- `apps/api/src/fleet/threads/thread-waiting.listener.ts` — the listener the emitted check reaches
- `apps/api/src/fleet/threads/thread-send-rules.ts` — `THREAD_QUEUED_INPUT_LIMIT`, queued-input statuses

**US-005**
- `apps/web/components/fleet/threads/ThreadMessage.vue` — author label
- `apps/web/lib/thread-types.ts` — `ChatMessageDto`
- `apps/web/tests/components/thread-message.spec.ts` — existing mount harness
- `apps/web/tests/e2e/fixtures/api-client.ts` — `createProject`, `createTicket`, `createComment`
- `apps/web/components/CommentThread.vue` — renders comment bodies in `.markdown-body`

### Creates

**US-001**
- `apps/api/src/fleet/repo-config/dispatch-pre-check.service.ts` — `DispatchPreCheckService` and the `DispatchPreCheck` result type
- `apps/api/src/fleet/repo-config/dispatch-pre-check.service.spec.ts` — unit tests with a fake reader and repository
- `apps/api/src/fleet/repo-config/repo-files.module.ts` — `RepoFilesModule`: the reader providers and `DispatchPreCheckService`
- `apps/api/src/fleet/repo-config/repo-files.module.spec.ts` — module compile test with `GlobalStubsModule`

**US-002**
- `apps/api/prisma/migrations/20270119090000_thread_outcomes/migration.sql` — the two columns and the table
- `apps/api/src/fleet/common/thread-outcome-events.ts` — `FLEET_THREAD_OUTCOME`, payload type, `parseThreadOutcomePayload`, `jobThreadNote`, `THREAD_WAKE_TEXT`
- `apps/api/src/fleet/common/thread-outcome-events.spec.ts` — note builder and parser tests
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.subscriber.ts` — `ThreadOutcomeSubscriber`
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.subscriber.spec.ts` — unit tests with a fake repository
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.domain.ts` — `ThreadOutcomeRepository` interface and `THREAD_OUTCOME_REPOSITORY` token
- `apps/api/src/fleet/assistant/outcomes/prisma-thread-outcome.repository.ts` — Prisma implementation extending `AbstractPrismaRepository` behind `THREAD_OUTCOME_REPOSITORY`, like `PrismaAssistantActionRequestRepository`
- `apps/api/test/integration/fleet/thread-job-outcome.integration.spec.ts` — DB-backed note, idempotency and delivery tests

**US-003**
- `apps/api/src/fleet/flows/flow-thread-notes.ts` — the flow note builders
- `apps/api/src/fleet/flows/flow-thread-notes.spec.ts` — note builder tests

**US-004**
- `apps/api/test/integration/fleet/thread-outcome-wake.integration.spec.ts` — DB-backed wake insertion and skip tests

**US-005**
- `apps/web/tests/e2e/markdown-ordered-list.e2e.spec.ts` — Playwright (the web acceptance runner has no layout engine, so the CSS change is checked here): a ticket comment whose body is a numbered markdown list from `1. item` to `120. item` is created through `createComment`; on the ticket page the `.markdown-body ol` of that comment has a computed `padding-inline-start` of at least 2.5 times its computed `font-size`

### Modifies

**US-001**
- `apps/api/src/fleet/assistant/tools/fleet-write-tools.ts` — `FleetWriteTools` injects `DispatchPreCheckService` and passes it as `dispatchJobTool`'s third argument.
- `apps/api/src/fleet/assistant/assistant.module.ts` — imports `RepoFilesModule` so `DispatchPreCheckService` resolves.
- `apps/api/src/fleet/repo-config/repo-config.module.ts` — imports `RepoFilesModule` and drops the reader providers and the `FLEET_REPO_FILES_READER` factory that moved there; controllers and `ConfigJobsService` are unchanged.
- `apps/api/src/fleet/assistant/tools/dispatch-job-tool.spec.ts` — Every `dispatchJobTool(...)` construction passes a third argument, a fake pre-check whose `check` answers `{ kind: 'ok' }`, so the existing preview and execute expectations keep their exact text.
- `apps/api/src/fleet/assistant/tools/dispatch-job-tool.pr.spec.ts` — Its `setup()` passes the same third argument, a fake pre-check answering `{ kind: 'ok' }`; the REVIEW and FIX expectations are unchanged.
- `apps/api/src/fleet/assistant/tools/dispatch-job-tool.pr-parse.spec.ts` — The module-level `dispatchJobTool({} as FleetJobsService, {} as KnowledgeIndexService)` gains a third `{} as DispatchPreCheckService` argument; parse tests never reach preview.
- `apps/api/src/fleet/assistant/koda-tool-descriptors.ts` — `KODA_DISPATCH_JOB.description` gains the pipeline sentences; the input schema is unchanged.
- `apps/api/src/fleet/assistant/mcp/mcp-tool-catalog.ts` — `MCP_DESCRIPTIONS.koda_dispatch_job` gains the same pipeline sentences before its run-at-once sentence and still ends with `MCP_PROJECT_SENTENCE`.

**US-002**
- `apps/api/prisma/schema.prisma` — `FleetJob` gains `originThreadId String?`; `ChatMessage` gains `origin String?`; new model `ThreadOutcome` with a back-relation list on `ChatThread`.
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — `FleetJobRecord` and `NewFleetJob` gain optional `originThreadId?: string | null`, and the `Mutable` union behind `FleetJobPatch` gains `'originThreadId'` so the requeue transition may set it.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `createJob` persists `originThreadId`, the record mapping reads it, and `initialMessageText` rebuilds `ThreadOutcome` notes delivered on the message after the action notes.
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `dispatch` opts gain `originThreadId`; `requeue` gains optional `opts` and sets `originThreadId` in the transition's `extra` when given.
- `apps/api/src/fleet/jobs/job-outcome.recorder.ts` — `onTerminal` records `FLEET_THREAD_OUTCOME` for a job with an origin thread, before the agent-requester return.
- `apps/api/src/fleet/assistant/tools/dispatch-job-tool.ts` — `execute` passes `originThreadId: ctx.threadId` when non-null.
- `apps/api/src/fleet/assistant/tools/requeue-job-tool.ts` — `execute` passes `{ originThreadId: ctx.threadId }` when non-null.
- `apps/api/src/fleet/assistant/tools/requeue-job-tool.spec.ts` — The `requeue` call expectations made with a non-null `threadId` in the tool context expect a fourth argument `{ originThreadId: <that id> }`; with `threadId: null` the call keeps three arguments.
- `apps/api/src/fleet/assistant/tools/dispatch-job-tool.spec.ts` — The `execute` expectation on the `dispatch` options for a context with a non-null `threadId` expects `originThreadId: <that id>` beside `ticketActor`; with `threadId: null` the options stay as today.
- `apps/api/src/fleet/threads/threads.service.ts` — `plan` and `run` pass `originThreadId: threadId` in the dispatch options.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — The `plan` and `run` dispatch-option expectations add `originThreadId: <thread id>` beside the existing `threadId` and `auditKey`.
- `apps/api/src/fleet/assistant/assistant.module.ts` — provides `ThreadOutcomeSubscriber`, `PrismaThreadOutcomeRepository` and `THREAD_OUTCOME_REPOSITORY` (module-internal).
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `deliverOutcomeNotes` appends undelivered `ThreadOutcome` notes and marks them (`mapMessage` already spreads the row, so `origin` reaches the record without a change there).
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — Every in-memory Prisma double that already stubs `assistantActionRequest` for a send also stubs `threadOutcome` with `findMany` answering `[]` and `updateMany` answering `{ count: 0 }`, so existing delivery expectations are unchanged.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.find-thread-assign.spec.ts` — The `PrismaFleetJobRepository` client double gains `threadOutcome: { findMany }` answering `[]` by default, so existing initial-message expectations are unchanged.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatMessageRecord` gains optional `origin?: string | null`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ChatMessageDto` gains nullable `origin`, documented with enum `['wake']`.
- `openapi.json` — regenerated by `bun run generate` for the `ChatMessageDto.origin` property.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

**US-003**
- `apps/api/src/fleet/flows/fleet-flow-advance.service.ts` — `record` and the `wait_answer` branch of `writeDecision` record `FLEET_THREAD_OUTCOME` for a flow whose `threadId` is non-null.
- `apps/api/src/fleet/flows/fleet-flow-advance.service.spec.ts` — Expectations that count or list every `outbox.record` call for a flow fixture with a non-null `threadId` include the new `FLEET_THREAD_OUTCOME` calls; fixtures with `threadId: null` keep their exact call lists.

**US-004**
None. US-004 changes only files US-002 creates (`thread-outcome.subscriber.ts`, `prisma-thread-outcome.repository.ts`, `thread-outcome.domain.ts` and the subscriber spec under `apps/api/src/fleet/assistant/outcomes/`); no existing file's assertion breaks.

**US-005**
- `apps/web/lib/thread-types.ts` — `ChatMessageDto` gains optional `origin?: string | null`.
- `apps/web/components/fleet/threads/ThreadMessage.vue` — the author label of a user message with `origin === 'wake'` is `fleet.threads.message.wake`.
- `apps/web/i18n/locales/en.json` — adds `fleet.threads.message.wake` ("Koda (automatic)").
- `apps/web/i18n/locales/zh.json` — adds `fleet.threads.message.wake` ("Koda（自动）").
- `apps/web/assets/css/globals.css` — `.markdown-body ol` becomes `list-decimal ps-[2.5em]` instead of `list-decimal pl-5`.

### Seams

- US-002 -> US-003 (event contract): US-003 records `FLEET_THREAD_OUTCOME` payloads that `parseThreadOutcomePayload` (US-002) accepts; US-003 AC-1 runs its recorded payload through that parser.
- US-002 -> US-004 (subscriber): US-004 extends the subscriber US-002 creates; US-004's ACs drive it through its registered `FanOutPublisher` handler.
- US-002 -> US-005 (data contract): the web reads `origin` from `GET :id/messages`; US-002 AC-14 pins that the listing returns it.

## Acceptance Criteria

### US-001

1. [unit] `DispatchPreCheckService.check` for a RUN of feature `f` at ref `feat/f`, whose fake reader resolves for `.nax/features/f/prd.json` at `feat/f`, returns `{ kind: 'ok' }` and calls the reader's `read` once with that path and ref.
2. [unit] `DispatchPreCheckService.check` for a RUN whose fake reader throws `NotFoundAppException` returns `{ kind: 'missing', path: '.nax/features/f/prd.json', ref: 'feat/f' }`.
3. [unit] `DispatchPreCheckService.check` for a PLAN with `planFrom` `docs/spec.md` and no `ref` reads `docs/spec.md` at the repository's default branch.
4. [unit] `DispatchPreCheckService.check` returns `{ kind: 'ok' }` when the reader throws `NaxFileUnreadableException` (the file exists but is not text or too large).
5. [unit] `DispatchPreCheckService.check` returns `{ kind: 'unchecked' }` when the reader throws `ForgeErrorException`, and also when it throws `RepoUnreachableException`.
6. [unit] `DispatchPreCheckService.check` returns `{ kind: 'unchecked' }` without calling the reader when the repository lookup answers `null`.
7. [unit] `DispatchPreCheckService.check` for a REVIEW and for a FIX returns `{ kind: 'ok' }` without calling the reader.
8. [unit] `dispatchJobTool(...).preview` for a RUN whose pre-check answers `missing` rejects with a `ToolInputError` whose `refusalText` is `invalid_input: prd_missing: .nax/features/f/prd.json at feat/f`.
9. [unit] `dispatchJobTool(...).preview` for a PLAN whose pre-check answers `missing` rejects with a `ToolInputError` whose `refusalText` is `invalid_input: spec_missing: docs/spec.md at main` for `planFrom` `docs/spec.md` and ref `main`.
10. [unit] `dispatchJobTool(...).preview` whose pre-check answers `unchecked` resolves to the usual preview text with the last line `pre-check: not run (repository host unavailable)`.
11. [unit] `dispatchJobTool(...).preview` whose pre-check answers `ok` resolves to exactly the text it returned before this feature for the same input.
12. [unit] `KODA_DISPATCH_JOB.description` contains `.nax/features/<feature>/prd.json`, contains `planFrom`, still contains `The job is started only after the user approves it`, and is at most 2000 characters long including the workspace sentence `kodaToolDescriptorsFor('WORKSPACE')` appends.
13. [unit] `MCP_DESCRIPTIONS.koda_dispatch_job` contains `.nax/features/<feature>/prd.json`, still contains `The call runs at once as the calling agent`, and still ends with `MCP_PROJECT_SENTENCE`.
14. [unit] `RepoFilesModule` compiled with `GlobalStubsModule` resolves `DispatchPreCheckService` and `FLEET_REPO_FILES_READER`, and `AssistantModule` compiled with `GlobalStubsModule` still resolves `FleetWriteTools`.
15. [unit] `FleetWriteTools.onModuleInit` (constructed directly with a fake registry, a `KnowledgeIndexService` whose `resolveProjectRepo` answers a repository with id `r1`, and a spied `DispatchPreCheckService`) registers a `koda_dispatch_job` tool whose `preview` for a RUN calls `check` once with `repoId: 'r1'`.

### US-002

1. [unit] `jobThreadNote` for a FAILED RUN job `j1` of feature `f` in `acme/app` with `stateReason` `checkout: no prd.json at ref` and `costSpentUsd` `0` returns `Job j1 (RUN f in acme/app) ended FAILED: checkout: no prd.json at ref. Cost $0.`
2. [unit] `jobThreadNote` for a COMPLETED job with `resultPrUrl` `https://github.com/acme/app/pull/7` and no `stateReason` returns a text ending `Cost $<cost>. PR: https://github.com/acme/app/pull/7`, and a `stateReason` longer than 300 characters is cut to 300 followed by `…`.
3. [unit] `parseThreadOutcomePayload` returns the payload for a valid object and `null` for an object missing any of `eventId`, `threadId`, `projectId` or `note`, for one whose `requester.type` is neither `USER` nor `AGENT`, and for one whose `wake` is not a boolean.
4. [unit] `FleetJobOutcomeRecorder.onTerminal` for a FAILED RUN job with `originThreadId` `t1`, `flowId` null and `requestedByType` `AGENT` records one outbox event of type `FLEET_THREAD_OUTCOME` with `threadId: 't1'`, `wake: true`, `requester: { type: 'AGENT', id: <requestedById> }` and metadata `eventId` `<jobId>:<leaseEpoch>:thread`; the recorded payload passes `parseThreadOutcomePayload`, its `eventId` equals the metadata `eventId`, and its `note` equals `jobThreadNote` for that job.
5. [unit] `FleetJobOutcomeRecorder.onTerminal` records `FLEET_THREAD_OUTCOME` with `wake: true` for `CRASHED`, `ESCALATED` and `CANCELLED`, and with `wake: false` for `COMPLETED`.
6. [unit] `FleetJobOutcomeRecorder.onTerminal` records no `FLEET_THREAD_OUTCOME` for a job whose `originThreadId` is null, for a job whose `flowId` is set, and for a THREAD job.
7. [unit] `dispatchJobTool(...).execute` with `ctx.threadId` `t1` calls `FleetJobsService.dispatch` with options containing `originThreadId: 't1'`; with `ctx.threadId` null the options carry no `originThreadId`.
8. [unit] `requeueJobTool(...).execute` with `ctx.threadId` `t1` calls `FleetJobsService.requeue` with a fourth argument `{ originThreadId: 't1' }`.
9. [unit] `ThreadsService.plan` and `ThreadsService.run` each call `FleetJobsService.dispatch` with options containing `originThreadId` equal to the thread id.
10. [integration] With the test database, `FleetJobsService.dispatch` with `opts.originThreadId` `t1` creates a job row whose `originThreadId` is `t1` and whose `threadId` is null; `FleetJobsService.requeue` of a FAILED job with `{ originThreadId: 't2' }` leaves the row's `originThreadId` as `t2`.
11. [integration] With the test database, publishing a valid `fleet_thread_outcome` record with `wake: false` through `FanOutPublisher.publish` writes one `ChatMessage` with `role: 'system'`, `status: 'complete'` and the payload's `note` as content to the thread, and one `ThreadOutcome` row with that `eventId`, `wake: false` and `noteMessageId` equal to the message id; publishing the same record again writes nothing more.
12. [integration] With the test database, publishing a valid `fleet_thread_outcome` record whose `threadId` names no thread writes no `ChatMessage` and no `ThreadOutcome` row.
13. [integration] With the test database, after one `ThreadOutcome` note is written to thread T, a message sent to T through `ThreadsService.sendMessage` creates a THREAD job whose assign text (`findThreadAssign`'s `initialMessage.text`) starts with `Updates on actions you proposed:` and contains the note, and the `ThreadOutcome` row has `deliveredMessageId` equal to the sent message's id; a second send carries no note.
14. [integration] With the test database, `GET /projects/:slug/threads/:id/messages` returns `origin: null` for a message without an origin and `origin: 'wake'` for a message whose `origin` column is `wake`.

### US-003

1. [unit] `FleetFlowAdvanceService` writing the `flow.stopped` decision for a flow with `threadId` `t1`, created by `USER` `u1`, records an outbox event of type `FLEET_THREAD_OUTCOME` whose payload `parseThreadOutcomePayload` accepts, with `threadId: 't1'`, `wake: true`, `requester: { type: 'USER', id: 'u1' }` and metadata `eventId` `<flowId>:stopped`.
2. [unit] The stopped note for stop reason `step_failed` with detail `PLAN failed` reads `Flow <flowId> (<feature>) stopped: step_failed — PLAN failed`, and a detail longer than 300 characters is cut to 300 followed by `…`.
3. [unit] Writing the `wait_answer` decision with two questions at `PRD_REVIEW` for a flow with a thread records `FLEET_THREAD_OUTCOME` with `wake: true`, eventId `<flowId>:questions:<jobId>` and note `Flow <flowId> (<feature>) is waiting for an answer at PRD_REVIEW: 2 question(s). Answer them on the flow page.`
4. [unit] Completing the flow's last feature for a flow with a thread records `FLEET_THREAD_OUTCOME` with `wake: true`, eventId `<flowId>:completed`, and a note that ends `completed. PR #<n>.` when that feature's `prNumber` is set.
5. [unit] `FleetFlowAdvanceService.advance` for a flow with a thread, no active feature and every feature READY (the `decide()` completion site) records `FLEET_THREAD_OUTCOME` with `wake: true`, eventId `<flowId>:completed` and note `Flow <flowId> (<first feature>) completed.` with no PR clause.
6. [unit] Recording a step (`flow.step` for step `PLAN`, job `j9`) for a flow with a thread records `FLEET_THREAD_OUTCOME` with `wake: false`, eventId `<flowId>:step:j9` and note `Flow <flowId> (<feature>): step PLAN started, job j9.`
7. [unit] Recording `flow.started`, `flow.feature_ready` and `flow.waiting_merge` for a flow with a thread each records `FLEET_THREAD_OUTCOME` with `wake: false` and eventIds `<flowId>:started`, `<flowId>:ready:<featureId>` and `<flowId>:waiting_merge:<n>`.
8. [unit] The same flow decisions for a flow whose `threadId` is null record no `FLEET_THREAD_OUTCOME` event, and the existing `FLEET_FLOW_STOPPED` and `FLEET_FLOW_QUESTIONS` events are still recorded.
9. [integration] With the test database, `FleetFlowAdvanceService.stopFailedFlow(flowId, 'boom', now)` for a RUNNING flow with a thread leaves one outbox row of type `fleet_thread_outcome` for that flow, committed in the same transaction as the flow's `STOPPED` state.

### US-004

1. [unit] The subscriber handling a `wake: true` payload for an `ACTIVE` thread with no queued input inserts one wake message with `role: 'user'`, `status: 'waiting'`, `origin: 'wake'`, the payload's requester as `authorUserId` / `authorType`, content `THREAD_WAKE_TEXT` and `clientMessageId` `wake-<ledgerId>`.
2. [unit] After that transaction commits, the subscriber emits `THREAD_WAITING_CHECK` once with `{ threadId }`, after publishing the note's and the wake message's `message` bus events.
3. [unit] A `wake: false` payload inserts no wake message and emits no `THREAD_WAITING_CHECK`.
4. [unit] A `wake: true` payload for a thread whose status is `ARCHIVED`, and one for a thread whose status is `CLOSED`, writes the note and ledger row and inserts no wake message.
5. [unit] A `wake: true` payload for a thread that already holds a `waiting` message with `origin: 'wake'` writes the note and ledger row and inserts no second wake message.
6. [unit] A `wake: true` payload for a thread holding `THREAD_QUEUED_INPUT_LIMIT` queued messages writes the note and ledger row and inserts no wake message.
7. [unit] A redelivered `wake: true` payload (its `eventId` already in the ledger) inserts no wake message and emits no `THREAD_WAITING_CHECK`.
8. [integration] With the test database, publishing a `wake: true` `fleet_thread_outcome` record for an `ACTIVE` thread with no live job through `FanOutPublisher.publish` leaves the wake message `waiting` until `ThreadsService.startWaitingTurn(threadId)` runs, after which the wake message is `pending` and a THREAD job exists whose `requestedById` is the payload's requester and whose assign text contains the note and `THREAD_WAKE_TEXT`.
9. [integration] With the test database, publishing a `wake: true` record for a thread whose `maxCostUsd` is already spent, then running `ThreadsService.startWaitingTurn(threadId)`, leaves the wake message `errored` with a non-null `errorReason`, the system note `complete`, and no new THREAD job.

### US-005

1. [unit] `ThreadMessage` mounted with a `user` message whose `origin` is `wake` renders `thread-message-author` with the text of `fleet.threads.message.wake` ("Koda (automatic)").
2. [unit] `ThreadMessage` mounted with a `user` message whose `origin` is null, and one whose `origin` is absent, renders `thread-message-author` with the text of `fleet.threads.message.you`.
3. [unit] The `en` and `zh` locale files both define `fleet.threads.message.wake`, and the zh value is `Koda（自动）`.
