# SPEC: Steer a running thread turn, or run the message next

## Summary

A message sent to a thread while a turn runs is no longer refused. On a native thread whose runner can steer, a
text-only message is handed to the running turn with nax-agent's `session.steer(text)`, and the agent reads it at
its next step. Any message that cannot steer (an ACP thread, a message with images, a runner without the
`threadSteer` capability, a message behind other waiting messages, or a steer the turn did not take before it
ended) is stored as **waiting** and starts the next turn by itself as soon as nothing else is in flight. Every
message ends in exactly one of: steered, started a turn, discarded by the person, or errored with a reason.

## Motivation

Today `sendRefusal` answers `turnRunning` while a turn runs, and the page says "A turn is running. Stop it to send
a new message." A person watching a turn go the wrong way can only wait or stop it and lose its progress. The
approved design (`docs/superpowers/specs/2026-12-05-thread-steer-and-ticket-start-design.md`, approach B, user
approval 2026-12-05) makes a koda thread as steerable as nax chat or a terminal agent, on every backend, without a
nax change: nax-agent 0.95.5 already exposes `AgentSession.steer`, and its ACP backends answer `unsupported`.

## Design

### Wire shapes

- New thread command `THREAD_STEER`, payload `ThreadSteerPayload = { messageId: string; text: string }`.
- New runner line `{ type: 'steer_result'; at: string; messageId: string; applied: boolean }` in `ThreadRunnerLine`.
- New optional runner capability `threadSteer?: true` in `RunnerCapabilities` (absent on older runners). This
  follows the `threadImages` / `threadMcp` / `threadPublishPr` precedent; `FLEET_PROTOCOL_VERSION` stays 4.
- Two new `ChatMessage.status` values: `steering` (handed to the running turn, not yet taken) and `waiting` (will
  start a later turn); two new final values: `steered` (the turn took it) and `discarded` (the person removed it).
- New nullable column `ChatMessage.batchLeadId` (string, no foreign key): set on a waiting message that was joined
  into a turn led by another message; null otherwise.
- New 409 error keys: `threads.inputQueueFull` (a sixth steering-or-waiting message) and `threads.notWaiting`
  (discarding a message that is not waiting).

### Integration

Read-only symbols (verified 2026-12-05 on main `ec12ee5e3`):
- `sendRefusal(state: ThreadSendState): ThreadSendRefusal | null` in `apps/api/src/fleet/threads/thread-send-rules.ts`.
- `PrismaChatThreadRepository.sendRefusalFor(thread, job)` and its `turnInFlight` query of `pending`/`streaming`
  messages (`prisma-chat-thread.repository.ts` about line 754).
- `PrismaChatThreadRepository.assertOwnLiveSession`, `deliverOutcomeNotes`, `createThreadJob`, `attachImages`,
  `allocateThreadSeq` (used by `sendMessage`).
- `AgentSession.steer?(text: string): SteerResult` from `@nathapp/nax-agent` 0.95.5: `accepted` with
  `applied: Promise<boolean>`, `unsupported`, or `no_turn`; throws on a closed session or blank text. The facade
  always provides it; ACP backends answer `unsupported`.
- `ThreadEventWriter.inputConsumed(messageId)` in `apps/runner/src/thread/thread-event-writer.ts` (pattern for the
  new writer method).
- `THREAD_SPEC_PUBLISHED` + `ThreadPrReviewListener` (`@OnEvent`, emitted after the ingest commit) — the pattern for
  the new after-commit event and listener.
- `parseCapabilitiesCore` in `apps/api/src/fleet/common/capabilities-core.ts` — how `threadPublishPr` is validated.

Mutated symbols. The baseline exists only to locate the code; it is never the interface to implement.
- `PrismaChatThreadRepository.sendMessage` — Baseline: refuses `threads.turnRunning` when a turn is in flight.
  Target: when the only refusal is `turnRunning`, stores the message as `steering` (and queues `THREAD_STEER`) or
  `waiting` (no command), per the steer rule below; every other refusal and check still applies first.
- `ThreadJobRun.command` (`apps/runner/src/thread/thread-job-run.ts`) — Baseline: handles `THREAD_INPUT`,
  `THREAD_ANSWER`, `THREAD_STOP_TURN`, `THREAD_CLOSE`, `THREAD_PUBLISH`. Target: also handles `THREAD_STEER`.
- `ThreadJobEffects.onInputAck` — Baseline: a rejected `THREAD_INPUT` errors its message, and every `THREAD_INPUT`
  ack rewrites the command payload to `{ messageId }` so message text does not stay in the command row. Target: a
  `THREAD_STEER` ack, `ok` or `rejected`, also rewrites its payload to `{ messageId }`; a rejected `THREAD_STEER`
  turns its `steering` message `waiting`; a rejected `THREAD_INPUT` also errors the messages whose `batchLeadId` is
  that message.
- `CommandAckProcessor` (`apps/api/src/fleet/sync/command-ack.processor.ts`, about line 72) — Baseline: calls
  `onInputAck` for `THREAD_INPUT`, `THREAD_ANSWER`, `THREAD_PUBLISH`. Target: also for `THREAD_STEER`.
- `ThreadJobEffects.onJobEnded` — Baseline: errors `pending`/`streaming` messages. Target: also turns `steering`
  messages `waiting`; leaves `waiting` messages untouched.
- `PrismaThreadIngestRepository.foldInputConsumed` — Baseline: completes the one `pending` message. Target: also
  completes the `pending` messages whose `batchLeadId` is that message.
- `composerState` in `apps/web/lib/thread-view.ts` — Baseline: a running turn sets reason `turnRunning` and blocks
  the send. Target: a running turn no longer blocks the send.

### Steer rule (API, in `sendMessage`)

Evaluated when no earlier refusal applies and either `sendRefusal` would answer `turnRunning` or the thread has a
`steering` or `waiting` message (so a new send never overtakes queued ones, including in the moment between a
`turn_end` and the waiting check). In order:
1. If the thread has 5 messages in `steering` or `waiting`, refuse 409 `threads.inputQueueFull`; nothing is written.
2. The message steers when all hold: a `pending` or `streaming` message exists (a turn is really running); the
   thread backend `kind` is `native`; the send has no images; the current
   thread job is `RUNNING` with a runner and no close requested; that runner's capabilities have `threadSteer: true`;
   the thread has no `waiting` message. It is stored `steering` and a `THREAD_STEER` command `{ messageId, text }` is
   queued for the job's runner at the job's lease epoch.
3. Otherwise it is stored `waiting`; no command is queued.

`assertOwnLiveSession` and `assertServed` keep running before the message is written, as today. A steered or
waiting message does not take outcome notes; notes are delivered by the message that starts a turn.

### Runner (`THREAD_STEER`)

`applySteer(payload)` validates `{ messageId, text }` (same rules as `readInput` without images) and acks `ok`.
Then, without blocking the ack:
- no turn running, or `session.steer` throws, answers `unsupported` or `no_turn`: write
  `steer_result { messageId, applied: false }` at once;
- `accepted`: record the text's URLs with `trackedWeb.recordMessage(text)`, and when `applied` resolves, write
  `steer_result { messageId, applied }`.
An invalid payload acks `rejected` with `invalid payload`. The runner advertises `threadSteer: true`.

### Ingest and the waiting check (API)

- `steer_result` folds only a `user` message of this thread in `steering`: `applied: true` → `steered`,
  `applied: false` → `waiting`. A message in any other status is left as it is (replays are no-ops).
- After commit, the ingest emits `THREAD_WAITING_CHECK` (`{ threadId }`) when the batch folded a `turn_end` or a
  `steer_result` that left a message `waiting`. A `session_closed` / `session_failed` line does not emit it: the job
  is still `RUNNING` then, and the job's own terminal transition emits the check once the job has ended, so a batch is
  never sent to a closing session. A rejected `THREAD_STEER` ack emits it after the ack transaction commits; the job
  terminal transition emits it after that transition commits.
- `ThreadWaitingListener` handles `THREAD_WAITING_CHECK` by calling `ThreadsService.startWaitingTurn(threadId)`.
  Failures are logged and never thrown back into the emitter.

### Starting a waiting turn (API, `startWaitingTurn`)

Under the same locks as `sendMessage` (job, then thread):
1. Nothing to do unless the thread has a `waiting` message and nothing in flight: no `pending`, `streaming` or
   `steering` message, and no thread job in `QUEUED`, `ASSIGNED` or `UPLOADING`, and no close requested on a
   `RUNNING` one.
2. The batch (a pure function `waitingBatch(messages)` in `thread-waiting-batch.ts`, returning the chosen messages
   and the joined text): the oldest `waiting` message (lowest `seq`) leads. Following `waiting` messages join in `seq` order
   while each comes from the same author as the lead, the joined text (texts joined with a blank line, `"\n\n"`)
   stays within `THREAD_LIMITS.messageMaxBytes` UTF-8 bytes, and the joined images stay within
   `THREAD_IMAGE_LIMITS.maxImages`. The first message that fails a rule ends the batch and waits for the next start.
3. The batch runs the send checks as the lead's author: `sendRefusalFor` without `countQueued`,
   `assertOwnLiveSession`, and `assertServed`. A `turnRunning` answer means a turn got in flight meanwhile: nothing
   changes and the next check starts the batch. Any other refusal makes every batch message `errored` with
   `errorReason` set to the refusal's error key (for example `threads.costCap`), and nothing is dispatched.
4. Otherwise the lead becomes `pending`, the joined ones become `pending` with `batchLeadId` = lead id, outcome notes
   are delivered for the lead, and the turn is dispatched exactly as `sendMessage` dispatches a send: a
   `THREAD_INPUT` `{ messageId: lead, text: joined, images }` to a live session, or a new thread job for the lead.
   `images` lists the lead's image refs, then each joined message's, in `seq` order.
5. A joined message is `pending` with its lead, so everything that ends the lead ends it too: `input_consumed`
   completes it, a rejected `THREAD_INPUT` errors it, and `onJobEnded` errors it with the other `pending` messages.
6. A stopped, failed or timed-out turn ends like any other, so its waiting messages start next (approved design
   call: the waiting message is usually the correction).
7. Every message `startWaitingTurn` changes (to `pending` or `errored`) gets a `message` live event, plus one
   `thread` event, published after the transaction commits, the same way `onJobEnded` returns its live events.
   `discardMessage`, the `steer_result` fold and `onJobEnded` (for the `steering` messages it makes `waiting`) do the
   same for the messages they change.
8. `startWaitingTurn` and `discardMessage` may live in a new file next to the repository to keep
   `prisma-chat-thread.repository.ts` from growing; they share its dispatch branch.

### Discard (API)

`POST /projects/:slug/threads/:id/messages/:messageId/discard` and `POST /threads/:id/messages/:messageId/discard`
(workspace) go through the route gate under the same keys as sending (`thread.message.send`,
`thread.workspace.message.send`) with new variants. Only the message author (or an any-row key holder in a project
thread) may discard. A `waiting` message becomes `discarded`; any other status answers 409 `threads.notWaiting`.

### In flight: sends versus other actions

Two status lists, exported from `thread-send-rules.ts`: `THREAD_OPEN_MESSAGE_STATUSES = ['pending', 'streaming']`
and `THREAD_QUEUED_INPUT_STATUSES = ['steering', 'waiting']`.

- `sendRefusalFor(thread, job, options?: { countQueued?: boolean })`. With `countQueued: true`, a message in either
  list counts as a turn in flight; without it (the default) only the open list counts. `sendRefusal` itself is
  unchanged; `inputQueueFull` is never returned by it.
- **Sends** (`sendMessage`, `startWaitingTurn`, the detail DTO) call it without `countQueued`. For them `turnRunning`
  is not a refusal: `sendMessage` applies the steer rule, `startWaitingTurn` leaves its messages waiting, and the
  DTO reports null.
- **Other actions** count queued input as in flight: `changeMode` (its `sendRefusalFor` call and its own fallback
  query, about lines 346-351) and `publish` (its in-flight query, about line 502) use `countQueued: true` or both
  status lists, so neither runs between a turn and its queued follow-up.
- `turnRunning` stays in `ThreadSendRefusal` and in the DTO enum: `changeMode` and `publish` still answer it.
- The detail DTO's `sendRefusal`: the send-mode refusal with `turnRunning` mapped to null; when that is null and the
  thread has 5 messages in the queued list, `inputQueueFull`. A thread whose job is `QUEUED` or `ASSIGNED` therefore
  answers null too (a send there waits).

### Web

- The composer stays enabled during a turn. Its hint reads "Steers the running turn" when the thread is native, the
  draft has no images and no message is waiting; otherwise "Runs after this turn".
- A `steering` message shows "Steering…"; `steered` shows "Steered the turn"; `waiting` shows "Waiting for this turn
  to end" and a Discard button; `discarded` shows "Discarded". English and Chinese strings.
- `IN_FLIGHT` and `isTurnRunning` in `thread-view.ts` keep driving Stop and the page title. A new
  `hasQueuedInput(messages)` is true when a message is `steering` or `waiting`.
- Everything that keeps the page fresh treats queued input as open: `refetchAfterSeq` starts its cursor at the lowest
  `pending`, `streaming`, `steering` or `waiting` message; polling and the `thread`-event refetch in
  `thread-controller.ts` (about lines 251, 269, 300) continue while `isTurnRunning(m) || hasQueuedInput(m)`.
- The handoff and publish busy rules treat `isTurnRunning(m) || hasQueuedInput(m)` as a running turn.
- The steer hint cannot see the runner's `threadSteer` capability; on an older runner it may say "Steers" and the
  message then waits. Accepted (see Out of Scope).

### Failure Handling

| Case | Behaviour |
|:--|:--|
| Runner acks `THREAD_STEER` `rejected` | The message becomes `waiting`; a waiting check runs. |
| `session.steer` answers `unsupported` / `no_turn` or throws | Runner writes `steer_result applied: false`; the message waits. |
| Turn ends before the steer is taken | `applied` resolves false; the message waits; the waiting check starts it. |
| Job ends with a message `steering` | `onJobEnded` makes it `waiting`; the check after the job end starts it on a new job. |
| Waiting batch refused at start (cost cap, budget, runner offline, other principal, no serving runner) | Batch messages become `errored` with the refusal key; nothing dispatched. |
| Rejected `THREAD_INPUT` for a batch | Lead and its joined messages become `errored`. |
| Sixth queued message | 409 `threads.inputQueueFull`; nothing written. |
| Discard of a non-waiting message | 409 `threads.notWaiting`. |
| Waiting listener throws | Logged; the next check (any later event) retries. |

## Out of Scope

- Steering ACP agents: the ACP adapter has no steer, so ACP threads always take the waiting path.
- Editing a waiting message; the person discards it and sends again.
- Discarding a message that is `steering`, because the turn may already have taken it.
- Steering from flows, the koda assistant tools or another thread.
- Starting a thread from a ticket; that is the separate feature `thread-ticket-start`.
- Any nax or nax-agent change, and any change to `FLEET_PROTOCOL_VERSION`.
- Moving a thread to another runner when its runner is gone (D12).
- Per-message cost attribution for steered messages; their tokens count toward the running turn.
- US-007 only: the composer hint does not know the runner's `threadSteer` capability, so on a runner without it the hint may promise steering for a message that then waits.

## Stories

This is one capability across seven stories, split by package and by the size gate; it ships as one PR.

### US-001: Protocol, capability, statuses and steer_result parsing

No dependencies. Workdir: `apps/api`.

Adds `THREAD_STEER`, `ThreadSteerPayload`, the `steer_result` runner line and the `threadSteer` capability to
`packages/fleet-protocol`, mirrors the command in the API's runtime lists, validates the capability in
`parseCapabilitiesCore`, parses `steer_result` in `parseThreadLine`, and adds the `batchLeadId` column with a
migration.

### US-002: Send steers or waits instead of refusing

Depends on US-001. Workdir: `apps/api`.

Applies the steer rule in `sendMessage`, adds the two status lists and the `countQueued` option to
`sendRefusalFor`, maps the detail DTO's `sendRefusal` (including `inputQueueFull`), and adds that key.

### US-003: Steer results, rejected steers and ended jobs

Depends on US-002. Workdir: `apps/api`.

Folds `steer_result`, makes `input_consumed`, a rejected `THREAD_INPUT` and a job end carry a batch lead's joined
messages (by `batchLeadId`), routes `THREAD_STEER` acks to `onInputAck` (payload scrub, rejected → waiting), turns
`steering` into `waiting` when a job ends, and emits `THREAD_WAITING_CHECK` after commit from the ingest, the ack and
the job end.

### US-004: Start the waiting turn

Depends on US-003. Workdir: `apps/api`.

Adds `ThreadWaitingListener`, `ThreadsService.startWaitingTurn` and the repository method that batches, checks and
dispatches waiting messages.

### US-005: Discard a waiting message; queued input blocks other actions

Depends on US-002. Workdir: `apps/api`.

Adds the project and workspace discard routes, their route-gate variants, the `notWaiting` key, the OpenAPI
export and the regenerated CLI client; makes `changeMode` and `publish` count queued input as in flight.

### US-006: Runner steers the running turn

Depends on US-001. Workdir: `apps/runner`.

Handles `THREAD_STEER` in `ThreadJobRun.command`, writes `steer_result`, records the steer text's URLs, and
advertises `threadSteer: true`.

### US-007: Web composer and message states

Depends on US-005. Workdir: `apps/web`.

Keeps the composer open during a turn with the steer or wait hint, shows the four new message states, adds
Discard on a waiting message, and keeps handoff and publish busy while messages steer or wait.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — `THREAD_COMMAND_TYPES`, `ThreadInputPayload`, `ThreadRunnerLine`.
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities`.
- `apps/api/src/fleet/common/capabilities-core.ts` — how `threadPublishPr` is validated and kept.
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — runner line parsing (`input_consumed`, `published`).
- `apps/api/prisma/schema.prisma` — `ChatMessage`.

**US-002**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `sendMessage`, `sendRefusalFor`, `sendRefusalOf`, `refusalException`.
- `apps/api/src/fleet/threads/thread-send-rules.ts` — `sendRefusal`, `ThreadSendRefusal`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — thread detail DTO `sendRefusal`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — send tests to extend.

**US-003**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `fold`, `foldInputConsumed`, the after-commit emit loop.
- `apps/api/src/fleet/threads/ingest/thread-spec-published.event.ts` — event constant and shape pattern.
- `apps/api/src/fleet/threads/thread-job-effects.ts` — `onInputAck`, `onJobEnded`.
- `apps/api/src/fleet/jobs/job-transitions.service.ts` — where `onJobEnded` runs and its live events publish after commit.
- `apps/api/src/fleet/sync/command-ack.processor.ts` — how thread command acks reach `onInputAck`.

**US-004**
- `apps/api/src/fleet/threads/thread-pr-review.listener.ts` — `@OnEvent` listener pattern.
- `apps/api/src/fleet/threads/threads.service.ts` — `sendMessage` and its `assertServed`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `sendMessage` dispatch branch, `createThreadJob`, `deliverOutcomeNotes`.
- `apps/api/src/fleet/threads/thread-job-effects.ts` — `onInputAck`.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldInputConsumed`.

**US-005**
- `apps/api/src/fleet/threads/threads.controller.ts` — `sendMessage` route and route-gate use.
- `apps/api/src/fleet/threads/workspace-threads.controller.ts` — workspace `send` route.
- `apps/api/src/fleet/threads/thread-route.commands.ts` — `THREAD_ROUTE_VARIANTS` and command registration.
- `apps/api/src/fleet/threads/threads.service.ts` — service methods behind the routes.

**US-006**
- `apps/runner/src/thread/thread-job-run.ts` — `command`, `applyInput`, `readInput`, `runTurn`, `turnRunning`.
- `apps/runner/src/thread/thread-event-writer.ts` — `inputConsumed`.
- `apps/runner/src/supervisor/command-handler.ts` — thread command routing.
- `apps/runner/src/capabilities/nax-probe.ts` — capability flags.

**US-007**
- `apps/web/lib/thread-view.ts` — `composerState`, `isTurnRunning`, `IN_FLIGHT`.
- `apps/web/components/fleet/threads/ThreadComposer.vue` — composer reasons and send button.
- `apps/web/components/fleet/threads/ThreadMessage.vue` — message status rendering.
- `apps/web/lib/thread-controller.ts` — send and message refresh.
- `apps/web/lib/thread-handoff.ts` — busy rules.

### Creates

**US-003**
- `apps/api/src/fleet/threads/thread-waiting-check.event.ts` — `THREAD_WAITING_CHECK` and its payload type.

**US-004**
- `apps/api/src/fleet/threads/thread-waiting.listener.ts` — `ThreadWaitingListener`.
- `apps/api/src/fleet/threads/thread-waiting-batch.ts` — the pure batching rule.

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds THREAD_STEER to THREAD_COMMAND_TYPES, ThreadSteerPayload and the steer_result line.
- `packages/fleet-protocol/src/index.ts` — adds the optional RunnerCapabilities.threadSteer flag and exports ThreadSteerPayload.
- `apps/api/src/fleet/common/thread-jobs.ts` — its runtime THREAD_COMMAND_TYPES mirror gains THREAD_STEER.
- `apps/api/src/common/enums.ts` — FleetCommandType gains THREAD_STEER.
- `apps/api/src/fleet/common/capabilities-core.ts` — validates threadSteer strictly and keeps it on the parsed capabilities.
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — parses the steer_result line.
- `apps/api/prisma/schema.prisma` — adds the nullable ChatMessage.batchLeadId column and documents the four new status values in the status comment.
- `apps/api/src/fleet/common/protocol.spec.ts` — its closed-world `Record<FleetCommandTypeName, true>` commands map (about line 104) and the matching values assertion gain THREAD_STEER; the other command names are unchanged.
- `apps/api/src/fleet/common/thread-jobs.spec.ts` — its closed-world THREAD_COMMAND_TYPES assertion (about line 47) now expects THREAD_STEER appended after THREAD_PUBLISH, in both the package and the API mirror; the order of the existing five is unchanged.

**US-002**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — sendMessage stores steering or waiting instead of refusing turnRunning; sendRefusalFor counts steering and waiting as in flight.
- `apps/api/src/fleet/threads/thread-send-rules.ts` — ThreadSendRefusal gains inputQueueFull (DTO only; sendRefusal never returns it) and the file exports THREAD_OPEN_MESSAGE_STATUSES and THREAD_QUEUED_INPUT_STATUSES.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — the ThreadDetailDto.sendRefusal ApiProperty enum (about line 133) gains inputQueueFull.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — tests asserting a send during a running turn answers threads.turnRunning now assert the message is stored steering or waiting instead; the refusal order of the other keys is unchanged.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — any assertion that a send during a running turn is refused with threads.turnRunning now expects the steering or waiting outcome; other refusals are unchanged.
- `apps/api/src/i18n/en/threads.json` — adds the inputQueueFull message.
- `apps/api/src/i18n/zh/threads.json` — adds the inputQueueFull message.

**US-003**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — folds steer_result, emits THREAD_WAITING_CHECK after commit, and foldInputConsumed also completes pending messages whose batchLeadId is the consumed message.
- `apps/api/src/fleet/threads/thread-job-effects.ts` — onInputAck scrubs THREAD_STEER payloads and turns a rejected one's message waiting, and a rejected THREAD_INPUT also errors the messages whose batchLeadId is its message; onJobEnded turns steering into waiting.
- `apps/api/src/fleet/jobs/job-transitions.service.ts` — emits THREAD_WAITING_CHECK after a THREAD job's terminal transition commits.
- `apps/api/src/fleet/sync/command-ack.processor.ts` — the thread-ack condition (about line 72) also passes THREAD_STEER acks to onInputAck.

**US-004**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — adds startWaitingTurn and shares the dispatch branch of sendMessage with it.
- `apps/api/src/fleet/threads/threads.service.ts` — adds startWaitingTurn, passing assertServed.
- `apps/api/src/fleet/threads/threads.module.ts` — provides ThreadWaitingListener.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — findThreadAssign / initialMessageText carry a waiting batch's joined text (lead first, then the messages whose batchLeadId is the lead, in seq order, joined with a blank line) and their images in the same order; a turn with no joined messages is unchanged.

**US-005**
- `apps/api/src/fleet/threads/threads.controller.ts` — adds the discard-message route.
- `apps/api/src/fleet/threads/workspace-threads.controller.ts` — adds the workspace discard-message route.
- `apps/api/src/fleet/threads/thread-route.commands.ts` — adds the discardMessage variant and its command.
- `apps/api/src/fleet/threads/threads.service.ts` — adds discardMessage.
- `apps/api/src/fleet/threads/workspace-threads.service.ts` — adds discardMessage for workspace threads.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — adds discardMessage; changeMode and publish count steering and waiting messages as a turn in flight.
- `apps/api/src/i18n/en/threads.json` — adds the notWaiting message.
- `apps/api/src/i18n/zh/threads.json` — adds the notWaiting message.
- `openapi.json` — regenerated with the two discard routes.
- `apps/cli/src/generated/` — regenerated client for the new routes.

**US-006**
- `apps/runner/src/thread/thread-job-run.ts` — command handles THREAD_STEER through applySteer, and its typed overload (about line 1500) lists THREAD_STEER among the synchronous command types.
- `apps/runner/src/thread/thread-event-writer.ts` — adds steerResult(messageId, applied).
- `apps/runner/src/supervisor/command-handler.ts` — routes THREAD_STEER to the thread run like the other thread commands.
- `apps/runner/src/capabilities/nax-probe.ts` — advertises threadSteer: true.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — its closed-world capability object assertion (about line 254) gains threadSteer: true; the other flags are unchanged.

**US-007**
- `apps/web/lib/thread-view.ts` — composerState no longer blocks on a running turn; adds hasQueuedInput; refetchAfterSeq also starts at steering and waiting messages; IN_FLIGHT is unchanged.
- `apps/web/lib/thread-handoff.ts` — the busy rule also treats hasQueuedInput as a running turn.
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — its closed-world fleet.threads.refusal key list (about line 210) gains inputQueueFull in both locales; the other eight keys are unchanged.
- `apps/web/lib/thread-types.ts` — ComposerReason gains inputQueueFull.
- `apps/web/components/fleet/threads/ThreadComposer.vue` — shows the steer or wait hint during a turn.
- `apps/web/components/fleet/threads/ThreadMessage.vue` — shows the four new states and Discard.
- `apps/web/lib/thread-controller.ts` — adds discardMessage; polling and the thread-event refetch continue while a message is steering or waiting.
- `apps/web/i18n/locales/en.json` — adds the hint, state, discard and inputQueueFull strings.
- `apps/web/i18n/locales/zh.json` — adds the hint, state, discard and inputQueueFull strings.
- `apps/web/tests/lib/thread-view.spec.ts` — assertions that a running turn gives composer reason turnRunning now expect canSend true with no reason.

### Seams

- US-001 → US-006 (wire): `THREAD_STEER` `{ messageId, text }` and the `steer_result` line (US-006 AC-1 to AC-6).
- US-002 → US-003: messages stored `steering` with a queued `THREAD_STEER` (US-003 AC-1 to AC-5).
- US-003 → US-004: `THREAD_WAITING_CHECK` reaches `ThreadWaitingListener` (US-004 AC-1, AC-2).
- US-005 → US-007: the discard route called by the web controller (US-007 AC-8).

## Acceptance Criteria

### US-001

1. [unit] `parseCapabilitiesCore` keeps `threadSteer: true` when the raw report has `threadSteer: true`.
2. [unit] `parseCapabilitiesCore` returns no `threadSteer` key when the raw report has none.
3. [unit] `parseCapabilitiesCore` throws `CapabilityValidationError` when the raw report has `threadSteer: false`.
4. [unit] `parseThreadLine` on `{ "type": "steer_result", "at": "2026-12-05T00:00:00.000Z", "messageId": "m1", "applied": true }` returns that line.
5. [unit] `parseThreadLine` on a `steer_result` line whose `applied` is `"yes"` returns a bad line.
6. [unit] `parseThreadLine` on a `steer_result` line with no `messageId` returns a bad line.
7. [unit] `THREAD_COMMAND_TYPES` imported from `apps/api/src/fleet/common/thread-jobs.ts` equals the package's `THREAD_COMMAND_TYPES`, and both end with `THREAD_STEER`.
8. [integration] A `ChatMessage` created without `batchLeadId` reads back with `batchLeadId` null, and one created with `batchLeadId: "m1"` reads back `"m1"`.

### US-002

1. [integration] `sendMessage` text-only to a native thread whose `RUNNING` job's runner has `threadSteer: true` and whose turn is streaming stores the message with status `steering` and queues one `THREAD_STEER` command with payload `{ messageId, text }` at the job's lease epoch.
2. [integration] `sendMessage` to an ACP thread (`backend.kind` `acp`) while its turn streams stores the message `waiting` and queues no command.
3. [integration] `sendMessage` with one image to a native steer-capable thread while its turn streams stores the message `waiting` and queues no command.
4. [integration] `sendMessage` to a native thread whose runner's capabilities lack `threadSteer` while its turn streams stores the message `waiting`.
5. [integration] `sendMessage` text-only to a native steer-capable thread that already has a `waiting` message stores the new message `waiting`.
6. [integration] `sendMessage` to a thread whose job is `QUEUED` stores the message `waiting`.
7. [integration] `sendMessage` to a thread with 5 messages in `steering` or `waiting` answers 409 `threads.inputQueueFull` and creates no message.
8. [integration] `sendMessage` to an archived thread while its turn streams answers 409 `threads.archived` and creates no message.
9. [integration] `sendMessage` to a thread at its cost cap while its turn streams answers 409 `threads.costCap` and creates no message.
10. [integration] `sendMessage` by a different principal than the live session's requester while its turn streams answers 409 `threads.sessionOtherPrincipal` and creates no message.
11. [integration] `GET /projects/:slug/threads/:id` for a thread whose turn streams answers `sendRefusal` null.
12. [integration] `GET /projects/:slug/threads/:id` for a thread whose job is `QUEUED` answers `sendRefusal` null.
13. [integration] `GET /projects/:slug/threads/:id` for a thread with 5 messages `waiting` answers `sendRefusal` `inputQueueFull`.
14. [integration] `sendMessage` text-only to a native steer-capable thread with a `RUNNING` job, one `steering` message and no `pending` or `streaming` message stores the new message `waiting` and queues no command.
15. [integration] `sendMessage` that stores a message `steering` leaves the thread's undelivered outcome notes undelivered.

### US-003

1. [integration] Ingesting `steer_result` `applied: true` for a `steering` message of the thread sets its status `steered`.
2. [integration] Ingesting `steer_result` `applied: false` for a `steering` message sets its status `waiting`.
3. [integration] Ingesting `steer_result` `applied: true` for a message already `waiting` leaves it `waiting`.
4. [integration] Ingesting a `steer_result` whose `messageId` belongs to another thread changes no message.
5. [integration] `onInputAck` for a `THREAD_STEER` command acked `rejected` sets its `steering` message `waiting`.
6. [integration] `onJobEnded` for a THREAD job whose thread has one `steering` and one `waiting` message sets both `waiting` and errors the `pending` ones as today.
7. [integration] After ingesting a batch with a `turn_end` line commits, an emitter spy receives `THREAD_WAITING_CHECK` with `{ threadId }` once.
8. [integration] After ingesting a batch with a `steer_result` `applied: false` commits, an emitter spy receives `THREAD_WAITING_CHECK` with `{ threadId }`.
9. [integration] After ingesting a batch with only `text_delta` lines commits, an emitter spy receives no `THREAD_WAITING_CHECK`.
10. [integration] After a THREAD job's terminal transition through `JobTransitionsService` commits, an emitter spy receives `THREAD_WAITING_CHECK` with that job's `threadId`.
11. [integration] After `onInputAck` handles a rejected `THREAD_STEER`, an emitter spy receives `THREAD_WAITING_CHECK` with the thread id.
12. [integration] After `CommandAckProcessor` handles an `ok` ack of a `THREAD_STEER` command, the command row's payload is `{ messageId }` with no `text`.
13. [integration] Ingesting `input_consumed` for a lead message completes the lead and every `pending` message whose `batchLeadId` is the lead.
14. [integration] `onInputAck` for a rejected `THREAD_INPUT` whose message leads a batch sets the lead and its joined messages `errored`.
15. [integration] `onJobEnded` for a THREAD job whose batch lead and joined message are both `pending` sets both `errored`.

### US-004

1. [integration] Emitting `THREAD_WAITING_CHECK` `{ threadId }` reaches `ThreadsService.startWaitingTurn` with that thread id (spy on the service, emit through the application's event emitter).
2. [unit] `ThreadWaitingListener` logs and does not rethrow when `startWaitingTurn` rejects.
3. [unit] `waitingBatch` on three waiting messages from one author with texts "a", "b", "c" and no images returns all three with joined text `"a\n\nb\n\nc"`.
4. [unit] `waitingBatch` on messages from authors U1, U1, U2 returns the first two.
5. [unit] `waitingBatch` on two messages whose joined text would exceed `THREAD_LIMITS.messageMaxBytes` UTF-8 bytes returns only the first.
6. [unit] `waitingBatch` on two messages with 6 images each returns only the first.
7. [integration] `startWaitingTurn` on a thread with a live `RUNNING` session, no turn in flight and two waiting messages from one author queues one `THREAD_INPUT` whose `messageId` is the lower-`seq` message and whose `text` is both texts joined with a blank line.
8. [integration] After that start, the lead message is `pending` and the second is `pending` with `batchLeadId` equal to the lead's id.
9. [integration] `startWaitingTurn` on a thread with no active job and one waiting message creates a new THREAD job whose turn message is that message.
10. [integration] `startWaitingTurn` on a thread with a `streaming` assistant message leaves its waiting message `waiting` and queues nothing.
11. [integration] `startWaitingTurn` on a thread with a `steering` message leaves its waiting messages `waiting` and queues nothing.
12. [integration] `startWaitingTurn` on a thread at its cost cap sets every batch message `errored` with `errorReason` `threads.costCap` and queues nothing.
13. [integration] `startWaitingTurn` on two waiting messages from one author, the lead with image I1 and the second with image I2, queues a `THREAD_INPUT` whose `images` are the refs of I1 then I2.
14. [integration] `startWaitingTurn` that dispatches a waiting message publishes a `message` live event for that message after commit.
15. [integration] `startWaitingTurn` on a thread with no active job and two waiting messages from one author, the lead with image I1 and the second with image I2, creates one new THREAD job whose ASSIGN from `findThreadAssign` carries `initialMessage.messageId` = the lead, `initialMessage.text` = both texts joined with a blank line, and images I1 then I2.

### US-005

1. [integration] `POST /projects/:slug/threads/:id/messages/:messageId/discard` by the author on a `waiting` message answers 200 and the message reads back `discarded`.
2. [integration] The same route on a `steering` message answers 409 `threads.notWaiting` and leaves it `steering`.
3. [integration] The same route on a `complete` message answers 409 `threads.notWaiting`.
4. [integration] The same route by a member who is not the author and holds only the own-row send key answers 403.
5. [integration] The same route with a `messageId` from another thread answers 404.
6. [integration] `POST /threads/:id/messages/:messageId/discard` by the workspace thread's owner on a `waiting` message answers 200 and the message reads back `discarded`.
7. [integration] A thread whose only queued message was discarded and whose turn has ended answers `sendRefusal` null and has no `waiting` message.
8. [integration] `changeMode` on a thread with one `waiting` message and no streaming turn answers 409 `threads.turnRunning`.
9. [integration] `publish` on a REPO thread with a live session, one `waiting` message and no streaming turn answers 409 `threads.turnRunning`.
10. [integration] `GET /projects/:slug/threads/:id` for an archived thread with 5 messages `waiting` answers `sendRefusal` `archived`.
11. [integration] Discarding a waiting message through the project route publishes a `message` live event for it after commit.

### US-006

1. [unit] `ThreadJobRun.command('THREAD_STEER', { messageId: "m1", text: "use X" })` during a running turn acks `ok` and calls the session's `steer` with `"use X"`.
2. [unit] When the session's `steer` answers `accepted` and its `applied` resolves `true`, the thread stream gets `steer_result` `{ messageId: "m1", applied: true }`.
3. [unit] When `applied` resolves `false`, the thread stream gets `steer_result` `{ messageId: "m1", applied: false }`.
4. [unit] `THREAD_STEER` with no turn running acks `ok`, does not call `steer`, and writes `steer_result` `applied: false`.
5. [unit] When the session's `steer` answers `unsupported`, the thread stream gets `steer_result` `applied: false`.
6. [unit] When the session's `steer` throws, the ack is `ok` and the thread stream gets `steer_result` `applied: false`.
7. [unit] `THREAD_STEER` with a payload missing `text` acks `rejected` with detail `invalid payload` and does not call `steer`.
8. [unit] An accepted steer whose text names `https://example.com/a` passes that text to the tracked-web recorder.
9. [integration] `CommandHandler.handle` with a `THREAD_STEER` command routes it to the thread run holding that job and epoch and records the ack.
10. [unit] The runner capability report from `nax-probe` includes `threadSteer: true`.

### US-007

1. [unit] `composerState` for a thread with a streaming assistant message, `sendRefusal` null and a sender who can send returns `canSend: true` and `reason: null`.
2. [unit] `composerState` for a thread whose `sendRefusal` is `inputQueueFull` returns `canSend: false` and `reason: 'inputQueueFull'`.
3. [unit] `ThreadComposer` during a running turn on a native thread with a text-only draft and no waiting message shows the "Steers the running turn" hint.
4. [unit] `ThreadComposer` during a running turn on an ACP thread shows the "Runs after this turn" hint.
5. [unit] `ThreadComposer` during a running turn on a native thread with an image in the draft shows the "Runs after this turn" hint.
6. [unit] `ThreadMessage` for a `waiting` user message shows "Waiting for this turn to end" and a Discard button.
7. [unit] `ThreadMessage` for a `steered` user message shows "Steered the turn" and no Discard button.
8. [unit] Clicking Discard on a waiting message posts to `/projects/<slug>/threads/<id>/messages/<messageId>/discard` through the thread controller and refreshes the messages.
9. [unit] `hasQueuedInput` returns true for a message list whose only open message is `waiting`, and `isTurnRunning` returns false for that list.
10. [unit] The handoff state for a thread whose only open message is `steering` is blocked with `turnRunning`.
11. [unit] `refetchAfterSeq` for a message list whose only open message is `waiting` with `seq` 7 returns 6.
12. [unit] The thread controller keeps polling while the only open message is `steering`.
