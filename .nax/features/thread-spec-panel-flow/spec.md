# SPEC: Thread spec panel and one-approval flow start

## Summary

A thread's draft spec becomes visible next to the chat, and one approval starts the work on every repository the
thread touched. At the end of every turn the runner uploads each worktree's `.nax/features/<feature>/spec.md` when
its content changed; the API keeps numbered versions (`ThreadSpecVersion`). The thread page shows a read-only Spec
panel (tabs Spec, Source, Changes, Flow; Ask on each heading and acceptance-criterion line quotes it into the
composer; the spec's `## Open Questions` pinned in amber). Its approval bar lists each worktree with its own cost cap
(default 10) and the total, and works in two visible steps: "Publish specs" while any spec is unpublished, then
"Approve & start flow". Approving creates one bundle request on the new route variant
`rest:fleet-thread-flow.bundle` (key `fleet.flow.start`, critical, human floor) whose execution creates one flow per
repository, already approved (`approvalMode` `BUNDLE`), pinned to each worktree's published commit. The agent's new
`koda_start_flow` tool proposes the same bundle. PROJECT threads become eligible for flows, and the one-live-flow rule
moves from per thread to per thread and repository.

This is feature 4 of the redesign `docs/superpowers/specs/2026-12-17-thread-grow-in-place-design.md`, specified in
`docs/superpowers/specs/2026-12-18-thread-spec-panel-flow-design.md` (approved by the owner on 2026-12-18).

## Motivation

Feature 3 (#674, fix #676) lets a PROJECT thread open worktrees and draft a spec in them, but the owner cannot read
the draft until it is published (a `write_doc` line carries only a path and a byte count), and a flow can start only
from a REPO thread, one repository and two approvals at a time: the gated create, then each flow's own
`fleet.flow.start` ask (`FleetFlowsService.create` -> `askStart`, `fleet-flows.service.ts:259-297`). The redesign's
goal G2 is "talk first, approve once": the owner reads the draft beside the conversation and approves the spec and
the spend in one step.

## Design

### Approach

**Spec versions (US-002, US-004).** A new table holds the drafts:

```prisma
model ThreadSpecVersion {
  id         String   @id @default(cuid())
  worktreeId String
  version    Int
  content    String   @db.Text
  sha256     String
  bytes      Int
  jobId      String?
  createdAt  DateTime @default(now())

  worktree ThreadWorktree @relation(fields: [worktreeId], references: [id], onDelete: Cascade)

  @@unique([worktreeId, version])
}
```

`ThreadWorktree` gains `specVersions ThreadSpecVersion[]`, `latestSpecVersion Int?`, `latestSpecSha256 String?` and
`publishedSpecSha256 String?` (migration `20270122090000_thread_spec_versions`). A new runner route
`POST /fleet/runner/jobs/:jobId/thread-spec-versions?leaseEpoch=<n>` (controller `RunnerThreadSpecVersionController`,
service `RunnerThreadSpecVersionService`, both shaped like `RunnerThreadWorktreeController` /
`RunnerThreadWorktreeService`) takes `{ repoId?: string, sha256: string, content: string }`. It fences like the
open-worktree route (threads disabled, stale lease, job not a RUNNING THREAD job, a pending `THREAD_CLOSE`, a turn
whose action is not `SESSION`: each 409), then answers data: `{ ok: false, reason: 'too_large' }` when `content` is
over 262144 UTF-8 bytes; `{ ok: false, reason: 'hash_mismatch' }` when `sha256` is not the lowercase hex SHA-256 of
`content`; `{ ok: false, reason: 'no_worktree' }` when `repoId` names no worktree of the job's thread (without
`repoId`, the thread's only worktree; none or two-plus is `no_worktree`); `{ ok: true, version, created: false }` when
`sha256` equals the worktree's `latestSpecSha256`; otherwise it inserts version `latestSpecVersion + 1` (1 for the
first), sets `latestSpecVersion` and `latestSpecSha256` on the worktree in the same transaction under the worktree row
lock, and answers `{ ok: true, version, created: true }`.

The runner (US-004) uploads at the end of every turn. `ThreadJobRun.releaseTurn` (`thread-job-run.ts:1712`) starts,
without awaiting it, one upload pass that is serialized behind the previous pass of the same job. One pass also runs
once the session has started (after its worktrees are prepared), and before a session closes the run awaits the
pending pass and runs one last pass, bounded by `THREAD_SPEC_UPLOAD_CLOSE_MS` (5000 ms) so a hung upload never holds
the close. A pass reads, for a
REPO session, `<threads/<id>/wt>/.nax/features/<thread.feature>/spec.md`, and for a PROJECT session each
`ProjectWorktreeSet.entries()` entry's `<dir>/.nax/features/<entry.feature>/spec.md` (with `repoId`). For each file
that exists, is at most 262144 bytes and whose SHA-256 differs from the last hash the API acknowledged for that
worktree in this job, it calls the new `ServerClient.uploadThreadSpecVersion` and records the hash on `ok: true`. A
missing file, an oversized file, an HTTP failure or an `ok: false` answer is logged with `log.warn` and retried at
the next turn end; a pass never fails or delays the turn. The upload function reaches `ThreadJobRun` as the optional
`ThreadHostDeps.uploadThreadSpecVersion` (wired in `daemon.ts` like `openThreadWorktree`); absent, no pass runs. The
runner advertises `threadSpecVersions: true`.

**Published spec hash (US-003, US-004).** When the runner publishes and the committed spec exists (`specPresent`),
it adds `specSha256` (lowercase hex SHA-256 of `git show <sha>:<specPath>`) to the `published` line.
`publishedLineFits` reserves the worst case for it (`specPresent: true` and a 64-character `specSha256`), so a publish
that fits before the commit still fits after it. When hashing the committed spec fails, the line omits `specSha256`
and the publish still succeeds; `ThreadPublishResult` (`thread-job-run.ts:68`) gains an optional `specSha256`. The API parser accepts an optional 64-hex `specSha256`; the write
fold sets the worktree's `publishedSpecSha256` to it, or to null when the line has none. A thread publish never
pushes (`fleet-flows.service.ts:312`), so the forge cannot serve a published spec: the panel's published version is
the stored version whose `sha256` equals `publishedSpecSha256`.

**Reading versions (US-003).** Under `projects/:slug/threads/:id/worktrees/:repoId/spec-versions`, with the thread
read rule of `GET /projects/:slug/threads/:id`:
- `GET` answers `[{ version, sha256, bytes, createdAt }]`, newest first;
- `GET :version` answers `{ version, sha256, bytes, createdAt, content }`, 404 `threads.specVersionNotFound` when absent.
The versions live behind a new `ThreadSpecVersionRepository` (`domain/thread-spec-version.domain.ts`, Prisma
implementation `prisma-thread-spec-version.repository.ts`). `ThreadWorktreeDto` gains `latestSpecVersion`,
`latestSpecSha256` and `publishedSpecSha256`.

**One live flow per thread and repository (US-005).** `IFleetFlowRepository.findLiveForThread(threadId, repoId?)`
filters by `repoId` when given. `FleetFlowsService.respec` passes `event.repoId`; the bundle (US-006) passes each
pin's `repoId`. `lockThreadEntry` (the REPO-thread route) keeps both of its calls exactly as they are:
`lockForFlow(projectId, input.threadId)` and `findLiveForThread(thread.id)`. `ThreadsService.lockForFlow(projectId, threadId,
repoId?)`: without `repoId` it keeps today's rule (a thread whose kind is not REPO is refused `threads.notRepoThread`);
with `repoId` it accepts REPO and PROJECT threads (WORKSPACE stays `threads.notRepoThread`) and resolves that
repository's worktree with `resolveThreadWorktree(thread.worktrees, repoId)`. The REPO-thread route
`POST /projects/:slug/threads/:id/flows` is unchanged.

**The bundle (US-006, US-007).** `POST /projects/:slug/threads/:id/flow-bundles` (a new `ThreadFlowBundlesController`,
`@Controller('projects/:slug/threads/:id/flow-bundles')`, `@Requires('fleet.flow.create')`; the gate's key
`fleet.flow.start` is the second key checked) takes
`{ repos: [{ repoId, specSha, costCapUsd }], roles: { reviewer, supervisor } }` (1 to 10 repos, distinct `repoId`s,
`specSha` 40-hex, `costCapUsd` as `parseFlowInput` accepts it) and runs `ApprovalRouteGate.run` with key
`fleet.flow.start`, `alsoKeys: ['fleet.flow.create']`, variant `rest:fleet-thread-flow.bundle`. The variant is a
hand-built `ApprovalCommand` class `FleetFlowBundleCommand` (shaped like `FleetFlowStartCommand`, because
`routeCommand` has no `details` hook), registered in `FlowRouteCommands.onModuleInit`. Its `execute` reads the
creator from `currentContext()` (the actor, or `onBehalfOf` for the assistant) and the approval from
`currentContext().approval` (`approverId`; `requestId`, absent for a direct human, becomes null). A direct human call
executes at once (the gate treats a direct human as the approval); an agent call answers 202 with the pending
request. Its `details()` resolves each repository through `FleetReposService` and answers
`{ kind: 'flowBundle', threadId, totalCostCapUsd, repos: [{ repo: 'owner/name', feature, specSha, costCapUsd }] }`.
Cost caps are validated as `parseFlowCommonInput` validates `costCapUsd` (`flow-input.ts:42`).

Execution, in one transaction, through a new `FleetFlowBundleService.start(input, creator, approval)`: for each pin, in
`repoId` order, `ThreadsService.lockForFlow(projectId, threadId, pin.repoId)`; refuse the whole bundle with 409
`fleet.flows.bundleStale` `{ repoId }` when the worktree's `publishedSha` differs from `pin.specSha`, and with 409
`fleet.flows.threadBusy` `{ flowId }` when `findLiveForThread(threadId, pin.repoId)` answers a flow; then create each
flow through a new `FleetFlowsService.createApproved(target, input, creator, approval)` that inserts the flow exactly
as `create` does and approves it with `approve(id, { mode: 'BUNDLE', approverId, approvedAt, approvalRequestId })`
instead of calling `askStart` or `consumeTick`. `features` is the worktree's single `{ feature, specPath }`;
`pinnedRunnerId` is the thread's `runnerId`; `branch` is `feat/<feature>`. `FleetFlowApprovalMode` becomes
`'REQUEST' | 'PRE_APPROVED' | 'BUNDLE'`, as are the DTO enum (`fleet-flow.dto.ts:49`) and the web type
(`apps/web/lib/fleet-flows.ts:15`). Nothing is created when any pin is refused. `FlowsModule` exports
`FleetFlowBundleService`, which also offers `findLive(threadId, repoId)` (the live flow of that thread on that
repository, or null) for readers outside the flows module.

**`koda_start_flow` (US-008).** A write tool (`kind: 'write'`, key `fleet.flow.start`) in a new
`FleetFlowWriteTools` group (`AssistantModule` imports `FlowsModule` and `ThreadsModule`; neither imports
`AssistantModule`). It reads the thread through `ThreadsService.get(projectId, threadId)` (worktrees, backend, `runnerId`) and the
live flows through `FleetFlowBundleService.findLive`. It is offered to REPO and PROJECT threads only: `kodaToolDescriptorsFor` appends `KODA_START_FLOW`
for those kinds, and the WORKSPACE list, which is also what MCP projects, does not carry it. Input `{ repos?: [{ repo: 'owner/name', costCapUsd?: number }], roles?: { reviewer,
supervisor } }`. Without `repos` it covers every worktree of the thread whose `publishedSha` is set or whose
`latestSpecVersion` is set. `preview` refuses with `ToolInputError`: `no_worktree` (a `repo` that is not a worktree of
the thread, or a thread with none), `unpublished` naming `owner/name` (a worktree with non-empty `writtenPaths`, a
null `publishedSha`, `specPublished` false, or a `latestSpecSha256` that differs from `publishedSpecSha256`), `roles` (no `roles` on a
thread whose backend is not native), `busy` (a live flow on the repository), `forbidden` (the caller lacks
`fleet.flow.create`, read with `ctx.can`); otherwise it answers the card text: one
line per repository (`owner/name feat/<feature> @ <publishedSha first 12> cap $<cap>`) and `total $<sum>`. Default
cap 10; default roles: the thread's native model for both. `execute` runs inside the approval: it reads `currentContext().approval`
(`requestId`, `approverId`), loads the request's `createdAt` with `ApprovalRequestQueries.findById`, re-reads the
worktrees, refuses `stale` when any covered worktree's `lastWrite` is a `published` write whose `at` is later than
that `createdAt`, and calls `FleetFlowBundleService.start` with each worktree's current `publishedSha` as its pin and
approval `{ approverId, requestId }`. The descriptor says: use this,
not `koda_dispatch_job`, to start work on a drafted spec; the owner must publish first.

**Web (US-009 to US-011).** `lib/thread-spec-panel.ts` holds the pure panel logic; `useThreadSpecVersions` loads
versions; `ThreadSpecPanel.vue` renders the tabs; the page places it as a right-hand column on wide screens and as a
full-screen sheet opened from a "Spec" button on narrow ones; `ThreadSpecApprovalBar.vue` runs the two steps.

### Integration

Read only (verified):
- `ApprovalRouteGate.run(call)` — `apps/api/src/approvals/route/approval-route-gate.ts`; `alsoKeys` supported; a direct
  USER satisfies every mode unless `askEvenForHumans` (`approval-gate.service.ts:152`).
- `routeCommand`, `parseRouteInput`, `ApprovalCommandRegistry` — as used in `flow-route.commands.ts`.
- `ApprovalRequestQueries.findById(id)` — `approvals/approval-request.queries.ts:101`, exported by `ApprovalEngineModule`.
- `ApprovalCommand` (`details?`, `variant`) — `approvals/approval-command.registry.ts:48`.
- `lineDiff(before, after)` — `apps/web/lib/nax-config-diff.ts:34`.
- `renderThreadMarkdown(content, slug)` — `apps/web/lib/thread-markdown.ts:340`.
- `defaultFlowRoles(thread)` — `apps/web/lib/fleet-flow-start-defaults.ts:6`.
- `ProjectWorktreeSet.entries()` with `{ repo, repoId, dir, feature }` — `apps/runner/src/thread/project-worktrees.ts`.

Changed (the baseline only locates the code; implement the target):
- `IFleetFlowRepository.findLiveForThread` — Baseline `(threadId: string)`. Target `(threadId: string, repoId?: string)`.
- `ThreadsService.lockForFlow` — Baseline `(projectId, threadId)`, refuses every non-REPO thread. Target
  `(projectId, threadId, repoId?: string)` as described above.
- `FleetFlowApprovalMode` — Baseline `'REQUEST' | 'PRE_APPROVED'`. Target adds `'BUNDLE'`.
- `ThreadWorktreeRecord` / `ThreadWorktreeDto` (API) — Target adds `latestSpecVersion: number | null`,
  `latestSpecSha256: string | null`, `publishedSpecSha256: string | null`. The web `ThreadWorktreeDto` declares them
  optional (`?: ... | null`), so existing typed web fixtures stay valid.
- `published` thread line (protocol and API parser) — Target adds optional `specSha256`.
- `RunnerCapabilities` — Target adds `threadSpecVersions?: true`.
- `ThreadComposer.vue` — Target exposes `insertQuote(text: string): void` through `defineExpose`.
- `ThreadHeader.vue` — Target adds prop `specAvailable: boolean` and emit `open-spec`.
- `kodaToolDescriptorsFor(kind)` — Baseline answers `KODA_TOOL_DESCRIPTORS` for REPO and PROJECT. Target answers
  `[...KODA_TOOL_DESCRIPTORS, KODA_START_FLOW]` for REPO and PROJECT; WORKSPACE is unchanged.
- `publishedLineFits` — Target's worst case adds `specPresent: true` and `specSha256: 'f'.repeat(64)`.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Upload body over 262144 UTF-8 bytes | `{ ok: false, reason: 'too_large' }`, nothing stored (US-002) |
| Upload `sha256` not the SHA-256 of `content` | `{ ok: false, reason: 'hash_mismatch' }` (US-002) |
| Upload `repoId` names no worktree of the thread | `{ ok: false, reason: 'no_worktree' }` (US-002) |
| Upload fences: threads disabled, stale lease, not a RUNNING THREAD job, pending close, turn not SESSION | 409 (US-002) |
| Runner: spec missing, too large, HTTP failure or `ok: false` | `log.warn`, retried next turn end, the turn is unaffected (US-004) |
| `GET .../spec-versions/:version` for an absent version | 404 `threads.specVersionNotFound` (US-003) |
| Hashing the committed spec fails at publish | `specSha256` omitted, the publish succeeds (US-004) |
| Session closes while an upload is pending | awaited, then one last pass, bounded by 5000 ms (US-004) |
| Bundle pin whose worktree was published again | 409 `fleet.flows.bundleStale`, nothing created (US-006) |
| Bundle repository with a live flow of this thread | 409 `fleet.flows.threadBusy`, nothing created (US-006) |
| Bundle `repoId` that is not a worktree of the thread | 409 `threads.noWorktree`, nothing created (US-006) |
| `koda_start_flow` on an unpublished worktree | tool error `unpublished: owner/name` (US-008) |
| Approval bar start answered 409 | the bar shows the API message and keeps the caps (US-011) |

## Out of Scope

- Editing the spec in the panel: owner ruling 2026-12-18, the panel is read-only plus Ask; no route or command writes a spec version into a runner worktree.
- A cost cap shared across the flows of a bundle: owner ruling 2026-12-18, each flow keeps its own `costCapUsd`; the card shows each cap and the total.
- Publishing from the start action or from `koda_start_flow`: owner ruling 2026-12-18, publishing stays the owner's separate first step; no background step waits for a publish and then creates a card.
- A dedicated approval-card component for the bundle: the inbox renders it through the existing generic preview of the command's `details()`.
- Uploading any file other than `.nax/features/<feature>/spec.md` of each worktree, and pruning or limiting the number of stored versions (a later cleanup feature).
- WORKSPACE threads: they have no worktree, no panel and no bundle.
- Showing a spec for a worktree with no stored version (a thread on a runner without `threadSpecVersions`, or a spec published before this feature): the panel lists only worktrees with stored versions.
- `koda_start_flow` over MCP or in WORKSPACE threads: it is offered to REPO and PROJECT threads only.
- US-008 only: detecting a re-publish that is followed, before approval, by a discard or a failed publish — `lastWrite` keeps only the latest write, so that sequence is not seen as `stale`; the bundle service still pins the current `publishedSha`, so the flow runs the spec that is published at approval time.
- Changing the REPO-thread route `POST /projects/:slug/threads/:id/flows`, its approvals or the thread pre-approval tick.
- Dependencies between the flows of one bundle: each repository's flow runs on its own.
- US-002 only: rate limiting of the spec-version upload route — it is runner-key authenticated and lease-fenced, and is `@SkipThrottle()` like the open-worktree and koda tool routes.
- US-007 only: re-executing an approved bundle request — the approval engine executes a decided request once; a second execution path is not added.

## Stories

Eleven stories, one capability (draft visibility plus one-approval start); the owner approved the design as one feature
on 2026-12-18. Each story is one workspace package.

### US-001: Protocol types for spec versions

No dependencies. Workdir: `packages/fleet-protocol`.

**No-test:** type declarations only; the package has a `type-check` script and no tests.

Add `ThreadSpecVersionUpload` (`repoId?`, `sha256`, `content`), `ThreadSpecVersionRefusal`
(`'too_large' | 'hash_mismatch' | 'no_worktree'`), `ThreadSpecVersionUploadResponse`, the optional `specSha256` on the
`published` thread line, and the `threadSpecVersions` runner capability.

### US-002: Spec version table and the runner upload route

Depends on US-001. Workdir: `apps/api`.

Add the `ThreadSpecVersion` model and the three `ThreadWorktree` columns in migration
`20270122090000_thread_spec_versions`, the repository methods, and the runner route with its fences and refusals.

### US-003: Reading spec versions and the published hash

Depends on US-002. Workdir: `apps/api`.

Parse and fold `specSha256` from the `published` line, add the two read routes and the three DTO fields, and
regenerate `openapi.json` and the CLI client.

### US-004: The runner uploads changed specs at turn end

Depends on US-001. Workdir: `apps/runner`.

Add `ServerClient.uploadThreadSpecVersion`, the upload pass (turn end, session start, bounded final pass at close) in
`ThreadJobRun`, its daemon wiring, the `threadSpecVersions` capability, and `specSha256` on the runner's `published`
line with its reservation in `publishedLineFits`.

### US-005: One live flow per thread and repository; PROJECT threads may start flows

No dependencies. Workdir: `apps/api`.

`findLiveForThread` takes an optional `repoId` and `respec` passes the event's; `lockForFlow` takes an optional
`repoId` that admits PROJECT threads. The REPO-thread route keeps its calls and behaviour.

### US-006: The bundle service creates approved flows

Depends on US-005. Workdir: `apps/api`.

Add `FleetFlowBundleService.start`, `FleetFlowsService.createApproved` and the `BUNDLE` approval mode (domain type,
DTO enum, regenerated `openapi.json` and CLI client), with the whole-bundle refusals (`fleet.flows.bundleStale`, `fleet.flows.threadBusy`, `threads.noWorktree`) and the new en/zh
key `fleet.flows.bundleStale`.

### US-007: The flow bundle route and its approval request

Depends on US-006. Workdir: `apps/api`.

Add `ThreadFlowBundlesController` (`POST /projects/:slug/threads/:id/flow-bundles`) and `FleetFlowBundleCommand` (variant
`rest:fleet-thread-flow.bundle`, key `fleet.flow.start`, `alsoKeys` `fleet.flow.create`) with its body validation and
`details()`.

### US-008: The koda_start_flow tool

Depends on US-007. Workdir: `apps/api`.

Add the `koda_start_flow` descriptor (REPO and PROJECT threads only), the tool and its `FleetFlowWriteTools` group,
and the module imports it needs.

### US-009: Spec panel logic and tabs

Depends on US-003. Workdir: `apps/web`.

Add the web types for the new DTO fields, routes and the `BUNDLE` approval mode, `lib/thread-spec-panel.ts`, `useThreadSpecVersions` and
`ThreadSpecPanel.vue` with the worktree switcher, the four tabs, the open-questions block, the Ask buttons and an
empty named slot `bar` under the tabs.

### US-010: Panel placement and Ask into the composer

Depends on US-009. Workdir: `apps/web`.

Place the panel on the project thread page (column on wide screens, sheet on narrow ones with a header "Spec"
button), expose `insertQuote` on the composer, and wire Ask to it. While the panel is shown, the page-level
`ThreadFlowsPanel` is not rendered (the Flow tab shows it); `ThreadStartFlow` and `ThreadPreApprovalCard` stay.

### US-011: The approval bar

Depends on US-010, US-007. Workdir: `apps/web`.

Add `lib/thread-flow-bundle.ts` and `ThreadSpecApprovalBar.vue`: per-worktree caps, the total, the two steps, the
bundle POST and its 409 messages, with en/zh strings; the page passes the bar into the panel's `bar` slot; record
the panel in `docs/ux/redesign/MASTER-PLAN.md`.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — `ThreadRunnerLine` (`published` member, line 356), `ThreadOpenWorktreeResponse`
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities` (line 113) and the re-exports

**US-002**
- `apps/api/prisma/schema.prisma` — `ThreadWorktree`
- `apps/api/src/fleet/threads/runner-thread-worktree.controller.ts` — the runner route shape to mirror
- `apps/api/src/fleet/threads/runner-thread-worktree.service.ts` — fences, `leaseEpoch` parsing, transaction
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` — `ThreadWorktreeRecord`, `mapThreadWorktree`
- `apps/api/src/fleet/threads/threads.module.ts` — controller and provider registration

**US-003**
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the `published` parser (791-795)
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — the `published` patch (58-70)
- `apps/api/src/fleet/threads/threads.controller.ts` — `GET :id` and its read rule
- `apps/api/src/fleet/threads/domain/thread-spec-version.domain.ts` — created by US-002; `ThreadSpecVersionRepository`
- `apps/api/src/fleet/threads/dto/thread-worktree.dto.ts` — `ThreadWorktreeDto`

**US-004**
- `apps/runner/src/thread/thread-job-run.ts` — `releaseTurn` (1712), `ThreadHostDeps.openThreadWorktree` (176-178), the worktree set (731)
- `apps/runner/src/sync/http.ts` — `openThreadWorktree` (162) as the client method shape
- `apps/runner/src/daemon/daemon.ts` — the `openThreadWorktree` wiring (441)
- `apps/runner/src/thread/thread-publish.ts` — the publish result and `specPresent`
- `apps/runner/src/thread/thread-published-line.ts` — `publishedLineFits` worst case

**US-005**
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — `respec` (178-190), `lockThreadEntry` (315-335)
- `apps/api/src/fleet/flows/prisma-fleet-flow.repository.ts` — `findLiveForThread` (71)
- `apps/api/src/fleet/threads/threads.service.ts` — `lockForFlow` (164-174)
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `resolveThreadWorktree`

**US-006**
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — `create` (223-271), `askStart`, `consumeTick`
- `apps/api/src/fleet/flows/prisma-fleet-flow.repository.ts` — `create`, `approve` (112)
- `apps/api/src/fleet/flows/fleet-flow-start.command.ts` — `approvalFromContext` and the approval context
- `apps/api/src/fleet/threads/threads.service.ts` — `lockForFlow` with `repoId` (from US-005)

**US-007**
- `apps/api/src/fleet/flows/flow-route.commands.ts` — variant registration pattern
- `apps/api/src/fleet/flows/thread-flows.controller.ts` — the thread flow route
- `apps/api/src/fleet/flows/fleet-flow-start.command.ts` — `details()` shape
- `apps/api/src/fleet/flows/flow-input.ts` — `parseFlowCommonInput` (42), cost and role validation
- `apps/api/src/fleet/flows/fleet-flow-bundle.service.ts` — created by US-006, called here

**US-008**
- `apps/api/src/fleet/assistant/tools/dispatch-job-tool.ts` — write-tool shape, `preview`, `ToolInputError`
- `apps/api/src/fleet/assistant/tools/fleet-write-tools.ts` — tool group registration
- `apps/api/src/fleet/assistant/koda-tool-descriptors.ts` — `KODA_DISPATCH_JOB` (606), `kodaToolDescriptorsFor` (801)
- `apps/api/src/fleet/assistant/commands/assistant-tool.command.ts` — how an approved write tool executes
- `apps/api/src/approvals/approval-request.queries.ts` — `ApprovalRequestQueries.findById`

**US-009**
- `apps/web/lib/thread-types.ts` — `ThreadWorktreeDto` (220)
- `apps/web/lib/thread-markdown.ts` — `renderThreadMarkdown`
- `apps/web/lib/nax-config-diff.ts` — `lineDiff`
- `apps/web/components/fleet/threads/ThreadFlowsPanel.vue` — the Flow tab content
- `apps/web/composables/useThreadFlows.ts` — composable shape

**US-010**
- `apps/web/pages/[project]/threads/[id].vue` — page layout
- `apps/web/components/fleet/threads/ThreadComposer.vue` — the draft field (`useField`)
- `apps/web/components/fleet/threads/ThreadHeader.vue` — header actions
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — created by US-009, placed here

**US-011**
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — created by US-009; its `bar` slot holds the bar
- `apps/web/lib/thread-controller.ts` — `publish(repoId, openPr)` and `postAction`
- `apps/web/lib/fleet-flow-start-defaults.ts` — `defaultFlowRoles`
- `apps/web/composables/useApi.ts` — `extractApiError`

### Creates

**US-002**
- `apps/api/prisma/migrations/20270122090000_thread_spec_versions/migration.sql` — the table and the three worktree columns
- `apps/api/src/fleet/threads/domain/thread-spec-version.domain.ts` — `ThreadSpecVersionRecord`, `ThreadSpecVersionRepository`, its token
- `apps/api/src/fleet/threads/prisma-thread-spec-version.repository.ts` — the Prisma implementation
- `apps/api/src/fleet/threads/runner-thread-spec-version.controller.ts` — the runner route
- `apps/api/src/fleet/threads/runner-thread-spec-version.service.ts` — fences, refusals, version insert
- `apps/api/test/integration/fleet/thread-spec-versions.integration.spec.ts` — DB-backed route tests

**US-003**
- `apps/api/src/fleet/threads/thread-spec-versions.controller.ts` — the two read routes
- `apps/api/test/integration/fleet/thread-spec-version-reads.integration.spec.ts` — DB-backed read and fold tests

**US-004**
- `apps/runner/src/thread/thread-spec-upload.ts` — the upload pass
- `apps/runner/src/thread/thread-spec-upload.spec.ts` — unit tests over real files

**US-005**
- `apps/api/test/integration/fleet/thread-flow-per-repo.integration.spec.ts` — DB-backed live-flow and eligibility tests

**US-006**
- `apps/api/src/fleet/flows/fleet-flow-bundle.service.ts` — `FleetFlowBundleService`
- `apps/api/test/integration/fleet/thread-flow-bundle-service.integration.spec.ts` — DB-backed service tests

**US-007**
- `apps/api/src/fleet/flows/fleet-flow-bundle.command.ts` — `FleetFlowBundleCommand`
- `apps/api/src/fleet/flows/thread-flow-bundles.controller.ts` — `ThreadFlowBundlesController` (`projects/:slug/threads/:id/flow-bundles`)
- `apps/api/test/integration/fleet/thread-flow-bundle.integration.spec.ts` — DB-backed bundle route tests

**US-008**
- `apps/api/src/fleet/assistant/tools/start-flow-tool.ts` — `startFlowTool`
- `apps/api/src/fleet/assistant/tools/fleet-flow-write-tools.ts` — `FleetFlowWriteTools`
- `apps/api/src/fleet/assistant/tools/start-flow-tool.spec.ts` — tool unit tests

**US-009**
- `apps/web/lib/thread-spec-panel.ts` — pure panel logic
- `apps/web/composables/useThreadSpecVersions.ts` — version loading
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — the panel
- `apps/web/tests/lib/thread-spec-panel.spec.ts` — logic tests
- `apps/web/tests/components/thread-spec-panel.spec.ts` — panel tests

**US-010**
- `apps/web/tests/pages/thread-spec-panel-placement.spec.ts` — page placement and Ask tests

**US-011**
- `apps/web/lib/thread-flow-bundle.ts` — bar state and the request body
- `apps/web/components/fleet/threads/ThreadSpecApprovalBar.vue` — the bar
- `apps/web/tests/lib/thread-flow-bundle.spec.ts` — bar logic tests
- `apps/web/tests/components/thread-spec-approval-bar.spec.ts` — bar tests

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds `ThreadSpecVersionUpload`, `ThreadSpecVersionRefusal`, `ThreadSpecVersionUploadResponse` and the optional `specSha256` on the `published` member of `ThreadRunnerLine`.
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities` gains `threadSpecVersions?: true` and the new types are re-exported.

**US-002**
- `apps/api/prisma/schema.prisma` — new model `ThreadSpecVersion`; `ThreadWorktree` gains `specVersions`, `latestSpecVersion Int?`, `latestSpecSha256 String?` and `publishedSpecSha256 String?`.
- `apps/api/src/fleet/threads/threads.module.ts` — registers `RunnerThreadSpecVersionController` and `RunnerThreadSpecVersionService`.
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` — `ThreadWorktreeRecord` gains the three fields and `mapThreadWorktree` maps them.
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.spec.ts` — its `row()` builder (8-17) gains `latestSpecVersion: null`, `latestSpecSha256: null` and `publishedSpecSha256: null`, and the expected `mapThreadWorktree(row())` record (19) gains the same three fields; every other field is unchanged.
- `apps/api/src/fleet/common/capabilities-core.ts` — the capability parser keeps `threadSpecVersions: true`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.spec.ts` — its typed `ThreadWorktreeRecord` fixture (6) gains the three fields as null; expectations are unchanged.
- `apps/api/src/fleet/threads/runner-thread-worktree.service.spec.ts` — its typed `ThreadWorktreeRecord` fixtures gain the three fields as null; expectations are unchanged.
- `apps/api/src/fleet/threads/thread-estimate-map.spec.ts` — its typed worktree fixture gains the three fields as null; expectations are unchanged.

**US-003**
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the `published` parser accepts an optional 64-hex `specSha256` and refuses any other value.
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — the `published` patch sets `publishedSpecSha256` to the line's `specSha256`, or null.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — the worktree write of a `published` line carries `publishedSpecSha256`.
- `apps/api/src/fleet/threads/ingest/thread-write-fold.spec.ts` — the expected `published` patch (43-46) gains `publishedSpecSha256: null` for a line without `specSha256`; every other key is unchanged.
- `apps/api/src/fleet/threads/dto/thread-worktree.dto.ts` — `ThreadWorktreeDto` gains the three fields.
- `apps/api/src/fleet/threads/threads.module.ts` — registers `ThreadSpecVersionsController`.
- `apps/api/src/i18n/en/threads.json` — adds `specVersionNotFound`.
- `apps/api/src/i18n/zh/threads.json` — adds `specVersionNotFound`.
- `openapi.json` — regenerated by `bun run generate` for the three routes and the DTO fields.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

**US-004**
- `apps/runner/src/thread/thread-job-run.ts` — `ThreadHostDeps` gains the optional `uploadThreadSpecVersion`; `releaseTurn` starts the upload pass.
- `apps/runner/src/sync/http.ts` — adds `uploadThreadSpecVersion`.
- `apps/runner/src/daemon/daemon.ts` — wires `uploadThreadSpecVersion` to the client.
- `apps/runner/src/thread/thread-publish.ts` — the publish result carries `specSha256` when the committed spec exists.
- `apps/runner/src/thread/thread-event-writer.ts` — the `published` line carries `specSha256` when the result has one.
- `apps/runner/src/thread/thread-published-line.ts` — `publishedLineFits` reserves `specPresent: true` and a 64-character `specSha256` in its worst case.
- `apps/runner/src/thread/thread-publish.spec.ts` — the exact-fit fixture line (20) gains `specPresent: true` and `specSha256: 'f'.repeat(64)`, so its fill still lands on 65536 bytes; the expectations are unchanged.
- `apps/runner/src/capabilities/nax-probe.ts` — advertises `threadSpecVersions: true`.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — both expected capability objects (387 and 685) gain `threadSpecVersions: true`; nothing else changes.

**US-005**
- `apps/api/src/fleet/flows/domain/fleet-flow.domain.ts` — `findLiveForThread(threadId, repoId?)`.
- `apps/api/src/fleet/flows/prisma-fleet-flow.repository.ts` — `findLiveForThread` filters by `repoId` when given.
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — `respec` passes `event.repoId`; `lockThreadEntry` is unchanged.
- `apps/api/src/fleet/threads/threads.service.ts` — `lockForFlow(projectId, threadId, repoId?)`.

**US-006**
- `apps/api/src/fleet/flows/domain/fleet-flow.domain.ts` — `FleetFlowApprovalMode` adds `'BUNDLE'`.
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — adds `createApproved`.
- `apps/api/src/fleet/flows/flows.module.ts` — provides and exports `FleetFlowBundleService`.
- `apps/api/src/fleet/flows/dto/fleet-flow.dto.ts` — the `approvalMode` enum (49) adds `BUNDLE`.
- `openapi.json` — regenerated by `bun run generate` for the `approvalMode` enum and the bundle route.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.
- `apps/api/src/i18n/en/fleet.json` — adds `flows.bundleStale`.
- `apps/api/src/i18n/zh/fleet.json` — adds `flows.bundleStale`.

**US-007**
- `apps/api/src/fleet/flows/flow-route.commands.ts` — takes `FleetFlowBundleCommand` as a fifth constructor argument and registers it in `onModuleInit`.
- `apps/api/src/fleet/flows/flow-route.commands.spec.ts` — the construction (27) passes a fifth argument, a `FleetFlowBundleCommand` stub with `key` `fleet.flow.start` and `variant` `rest:fleet-thread-flow.bundle`; existing expectations on the other variants are unchanged.
- `apps/api/src/fleet/flows/fleet-flow-read-stop.spec.ts` — the construction (136) passes the same fifth-argument stub; expectations are unchanged.
- `apps/api/src/fleet/flows/flows.module.ts` — provides `FleetFlowBundleCommand` and lists `ThreadFlowBundlesController` in `controllers`.

**US-008**
- `apps/api/src/fleet/assistant/koda-tool-descriptors.ts` — adds `KODA_START_FLOW`; `kodaToolDescriptorsFor` appends it for REPO and PROJECT.
- `apps/api/src/fleet/assistant/koda-tool-descriptors.spec.ts` — `KODA_START_FLOW` is the last REPO and PROJECT entry, so: the REPO and PROJECT counts (196-197, 238) become 26; every end-anchored REPO/PROJECT slice moves its end by one entry — AC-15 (168-175), AC-22 (177-182), the write-group adjacency tests (218-224, 226-231) and the fleet-write tail tests (372-376, 378-384) — and the tail test expects `[...FLEET_WRITE_TOOL_DESCRIPTORS, KODA_START_FLOW]`; the WORKSPACE count (198, 242) stays 26 and its last tool (199) stays `koda_rule_pr_item`; `FLEET_WRITE_TOOL_DESCRIPTORS` (369) is unchanged.
- `apps/api/src/fleet/assistant/assistant.module.ts` — imports `FlowsModule` and `ThreadsModule`; provides `FleetFlowWriteTools`.
- `apps/api/src/fleet/assistant/assistant.module.spec.ts` — the expected registered tool names (69) gain `koda_start_flow`; the other assertions are unchanged.

**US-009**
- `apps/web/lib/thread-types.ts` — `ThreadWorktreeDto` gains the three fields; adds `ThreadSpecVersionSummary` and `ThreadSpecVersionDto`.
- `apps/web/lib/fleet-flows.ts` — the `approvalMode` type (15) adds `'BUNDLE'`.
- `apps/web/i18n/locales/en.json` — panel strings under `fleet.threads.specPanel`, and `fleet.flows.detail.approvalModeValue.BUNDLE`.
- `apps/web/i18n/locales/zh.json` — panel strings under `fleet.threads.specPanel`, and `fleet.flows.detail.approvalModeValue.BUNDLE`.

**US-010**
- `apps/web/pages/[project]/threads/[id].vue` — places the panel and wires Ask to the composer.
- `apps/web/components/fleet/threads/ThreadComposer.vue` — `defineExpose({ insertQuote })`.
- `apps/web/components/fleet/threads/ThreadHeader.vue` — prop `specAvailable` and emit `open-spec` for the narrow-screen "Spec" button.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the page mount registers a `FleetThreadsThreadSpecPanel` stub; every existing expectation is unchanged.
- `apps/web/tests/pages/thread-move-actions.spec.ts` — its page mount's stub list (203-216) gains a `FleetThreadsThreadSpecPanel` stub; expectations are unchanged.
- `apps/web/tests/pages/threads-detail-actions-page.spec.ts` — its page mount's stub list (160-180) gains a `FleetThreadsThreadSpecPanel` stub; expectations are unchanged.

**US-011**
- `apps/web/pages/[project]/threads/[id].vue` — passes `ThreadSpecApprovalBar` into the panel's `bar` slot.
- `apps/web/i18n/locales/en.json` — bar strings under `fleet.threads.specPanel.bar`.
- `apps/web/i18n/locales/zh.json` — bar strings under `fleet.threads.specPanel.bar`.
- `docs/ux/redesign/MASTER-PLAN.md` — Status row and Decisions entry for the spec panel.

### Seams

- US-001 -> US-002, US-003, US-004: the upload request, response and `specSha256` types both sides compile against.
- US-002 -> US-004 (upload route): US-002 AC-1 pins the body and `{ ok, version, created }`; US-004 AC-8 drives the real `ServerClient.uploadThreadSpecVersion` against a stub HTTP server answering that shape.
- US-004 -> US-003 (published line): US-004 AC-11 pins `specSha256` on a `published` line; US-003 AC-2 folds a line of that shape.
- US-005 -> US-006: `lockForFlow(projectId, threadId, repoId)` and `findLiveForThread(threadId, repoId)` are what the bundle locks and checks; US-006's integration tests run them against real rows.
- US-006 -> US-007: the route command's execution calls `FleetFlowBundleService.start`; US-007 AC-1 and AC-3 observe its flows through the route.
- US-006 -> US-008: the tool's `execute` calls `FleetFlowBundleService.start`; US-008 AC-10 asserts the call and its pins.
- US-003 -> US-009: the web reads the three DTO fields and the three routes.
- US-007 -> US-011: the bar posts the body the route accepts; US-011 AC-7 pins it.

## Acceptance Criteria

### US-001

1. [review] `packages/fleet-protocol/src/threads.ts` defines `ThreadSpecVersionUpload` with an optional string `repoId` and string fields `sha256` and `content`.
2. [review] `packages/fleet-protocol/src/threads.ts` defines `ThreadSpecVersionRefusal` as the literal union `too_large`, `hash_mismatch`, `no_worktree`, and `ThreadSpecVersionUploadResponse` as `{ ok: true; version: number; created: boolean } | { ok: false; reason: ThreadSpecVersionRefusal }`.
3. [review] `packages/fleet-protocol/src/threads.ts` gives the `published` member of `ThreadRunnerLine` an optional string `specSha256`.
4. [review] `packages/fleet-protocol/src/index.ts` gives `RunnerCapabilities` an optional `threadSpecVersions: true` and re-exports the three new types.

### US-002

1. [integration] `POST /api/fleet/runner/jobs/:jobId/thread-spec-versions?leaseEpoch=1` for the RUNNING SESSION job of a PROJECT thread with a worktree on repository `r1`, body `{ repoId: 'r1', sha256: <SHA-256 of 'abc'>, content: 'abc' }`, answers 200 `{ ok: true, version: 1, created: true }`.
2. [integration] After that call the worktree's `latestSpecVersion` is 1 and its one `ThreadSpecVersion` row holds `content` `abc`.
3. [integration] Repeating the same body answers `{ ok: true, version: 1, created: false }` and leaves one row.
4. [integration] A second call with content `abcd` and its SHA-256 answers `{ ok: true, version: 2, created: true }`.
5. [integration] A body whose `sha256` is not the SHA-256 of its `content` answers `{ ok: false, reason: 'hash_mismatch' }` and stores nothing.
6. [integration] A body whose `content` is 262145 UTF-8 bytes answers `{ ok: false, reason: 'too_large' }` and stores nothing.
7. [integration] A body whose `repoId` is a repository of the project with no worktree on the thread answers `{ ok: false, reason: 'no_worktree' }`.
8. [integration] A body without `repoId` for the RUNNING SESSION job of a REPO thread stores the version on that thread's one worktree.
9. [integration] A body without `repoId` for a PROJECT thread with two worktrees answers `{ ok: false, reason: 'no_worktree' }`.
10. [integration] The route answers 409 for a `leaseEpoch` that is not the job's current lease.
11. [integration] The route answers 409 for a THREAD job whose turn action is `PUBLISH`.
12. [integration] The route answers 409 when threads are disabled.
13. [integration] Deleting a thread's worktree row deletes its `ThreadSpecVersion` rows.
14. [unit] `parseCapabilitiesCore` keeps `threadSpecVersions: true` from a runner's report and drops any other value of that key.

### US-003

1. [unit] The `published` line parser accepts a line with `specSha256` set to 64 lowercase hex characters and keeps it on the parsed line.
2. [integration] Ingesting a `published` line for a PROJECT worktree with `repoId` `r1` and `specSha256` `h1` sets that worktree's `publishedSpecSha256` to `h1`.
3. [integration] Ingesting a `published` line without `specSha256` sets the worktree's `publishedSpecSha256` to null.
4. [unit] The `published` line parser refuses a line whose `specSha256` is `xyz` as bad.
5. [integration] `GET /api/projects/:slug/threads/:id/worktrees/r1/spec-versions` for a worktree with versions 1 and 2 answers two entries, version 2 first, each with `version`, `sha256`, `bytes` and `createdAt` and no `content`.
6. [integration] `GET .../spec-versions/2` answers that version's `content`.
7. [integration] `GET .../spec-versions/9` answers 404 `threads.specVersionNotFound`.
8. [integration] `GET .../spec-versions` by a user who cannot read the thread answers the same status `GET /api/projects/:slug/threads/:id` answers that user.
9. [integration] `GET /api/projects/:slug/threads/:id` answers each worktree with `latestSpecVersion`, `latestSpecSha256` and `publishedSpecSha256`.

### US-004

1. [unit] With a REPO session whose worktree holds `.nax/features/f/spec.md` = `abc`, ending a turn calls `uploadThreadSpecVersion` once with no `repoId`, `content` `abc` and the SHA-256 of `abc`.
2. [unit] With a PROJECT session whose worktree set holds `acme/app` (repoId `r1`, feature `f`) and `acme/lib` (repoId `r2`, feature `g`), each with a spec, ending a turn calls `uploadThreadSpecVersion` once with `repoId` `r1` and once with `repoId` `r2`.
3. [unit] Ending a second turn with unchanged specs, after both uploads answered `{ ok: true }`, makes no call.
4. [unit] Ending a turn after one spec changed calls `uploadThreadSpecVersion` only for that worktree.
5. [unit] A spec of 262145 bytes makes no call for it and logs a warning.
6. [unit] When the first upload rejects with an error, the turn still ends (the next queued message starts) and the next turn end calls `uploadThreadSpecVersion` again for that worktree.
7. [unit] When an upload answers `{ ok: false, reason: 'no_worktree' }`, the next turn end calls it again for that worktree.
8. [integration] `ServerClient.uploadThreadSpecVersion({ jobId: 'j1', leaseEpoch: 3, repoId: 'r1', sha256, content })` against a stub HTTP server sends `POST /fleet/runner/jobs/j1/thread-spec-versions?leaseEpoch=3` with the JSON body `{ repoId, sha256, content }`.
9. [integration] The same call answers the stub server's `{ ok: true, version: 1, created: true }`.
10. [unit] The runner capability probe answers `threadSpecVersions: true`.
11. [unit] Publishing a worktree whose committed spec is `abc` writes a `published` line whose `specSha256` is the SHA-256 of `abc`.
12. [unit] Publishing with no committed spec writes a `published` line without `specSha256`.

13. [unit] Once a session has started with a spec in its worktree, one upload is made before any turn ends.
14. [unit] Closing a session after a turn changed the spec, while that turn's upload is still pending, makes one more upload for that worktree before the session's close completes.
15. [unit] `publishedLineFits` answers false for paths whose worst-case line fits only without the 64-character `specSha256`.

### US-005

1. [integration] `findLiveForThread(t1, 'r2')` answers null when the thread's only live flow is on repository `r1`.
2. [integration] `findLiveForThread(t1, 'r1')` answers that flow, and `findLiveForThread(t1)` answers it too.
3. [integration] `ThreadsService.lockForFlow(projectId, projectThreadId, 'r1')` for an ACTIVE PROJECT thread whose `r1` worktree is published answers the thread with `publishedSha` of that worktree.
4. [integration] `ThreadsService.lockForFlow(projectId, projectThreadId)` without `repoId` refuses `threads.notRepoThread`.
5. [integration] `ThreadsService.lockForFlow(projectId, projectThreadId, 'r9')` for a repository with no worktree on the thread refuses `threads.noWorktree`.
6. [integration] `ThreadsService.lockForFlow(projectId, workspaceThreadId, 'r1')` refuses `threads.notRepoThread`.
7. [integration] `ThreadsService.lockForFlow(projectId, projectThreadId, 'r1')` refuses `threads.notPublished` when that worktree's `specPublished` is false.
8. [integration] Ingesting a `published` line for worktree `r2` of a PROJECT thread whose live flows are on `r1` (created first) and `r2` (created second) re-specs the `r2` flow, observed as its `specSha` set to the new commit, and leaves the `r1` flow's `specSha` unchanged.
9. [integration] `POST /api/projects/:slug/threads/:id/flows` for a REPO thread with a live flow still answers 409 `fleet.flows.threadBusy`.

### US-006

1. [integration] `FleetFlowBundleService.start` for a PROJECT thread with published worktrees `r1` and `r2`, pins `{ repoId: 'r1', specSha: <r1 publishedSha>, costCapUsd: '10' }` and `{ repoId: 'r2', specSha: <r2 publishedSha>, costCapUsd: '5' }`, and approval `{ approverId: u1, requestId: null }`, answers two flows.
2. [integration] Each of those flows has state `APPROVED`, `approvalMode` `BUNDLE` and `approverId` `u1`.
3. [integration] Each of those flows has `branch` `feat/<feature>` of its worktree, `specSha` its pin and `costCapUsd` its cap.
4. [integration] Each of those flows has `features` equal to the single `{ feature, specPath }` of its worktree.
5. [integration] That call opens no `fleet.flow.start` approval request.
6. [integration] With approval `{ approverId: u1, requestId: 'req1' }` each flow's `approvalRequestId` is `req1`.
7. [integration] A pin for `r2` whose `specSha` is not that worktree's `publishedSha` refuses 409 `fleet.flows.bundleStale` with `{ repoId: 'r2' }` and creates no flow.
8. [integration] A pin for `r1` while the thread has a live flow on `r1` refuses 409 `fleet.flows.threadBusy` and creates no flow.
9. [integration] A pin whose `repoId` is not a worktree of the thread refuses 409 `threads.noWorktree` and creates no flow.
10. [integration] Two concurrent `start` calls with the same pins create the flows once, and the other call refuses 409 `fleet.flows.threadBusy`.

### US-007

1. [integration] `POST /api/projects/:slug/threads/:id/flow-bundles` by a project owner for a PROJECT thread with published worktrees `r1` and `r2`, body `{ repos: [{ repoId: 'r1', specSha: <r1 publishedSha>, costCapUsd: 10 }, { repoId: 'r2', specSha: <r2 publishedSha>, costCapUsd: 5 }], roles }`, answers 201 with two flows, each `APPROVED` with `approvalMode` `BUNDLE`.
2. [integration] The same call made by an agent principal answers 202 with an approval request whose key is `fleet.flow.start`, and creates no flow.
3. [integration] Approving that request as a project owner creates the two flows, each with `approvalRequestId` the request id.
4. [unit] The bundle command's `details()` for that request answers `kind` `flowBundle`, `totalCostCapUsd` `15.0000` and one `repos` entry per pin with `repo` as `owner/name`, `feature`, `specSha` and `costCapUsd`.
5. [integration] A body with the same `repoId` twice answers 400 naming `repos`.
6. [integration] A body with eleven repos answers 400 naming `repos`.
7. [integration] A body whose `specSha` is not 40 hex characters answers 400 naming `repos`.
8. [integration] A caller without `fleet.flow.create` in the project answers 403.
9. [integration] A caller with `fleet.flow.create` but without `fleet.flow.start` answers 403.
10. [integration] A stale pin answers 409 `fleet.flows.bundleStale` through the route.

### US-008

1. [unit] `preview` for a thread with published worktrees `acme/app` (`r1`) and `acme/lib` (`r2`) and input `{}` answers a text with one line per repository naming `owner/name`, `feat/<feature>`, the first 12 characters of its `publishedSha` and `cap $10`, and a line `total $20`.
2. [unit] `preview` with input `{ repos: [{ repo: 'acme/app', costCapUsd: 4 }] }` answers one repository line with `cap $4` and `total $4`.
3. [unit] `preview` for a worktree with a non-empty `writtenPaths` throws `ToolInputError` with reason `unpublished` naming `acme/app`.
4. [unit] `preview` for a worktree whose `latestSpecSha256` differs from its `publishedSpecSha256` throws `ToolInputError` with reason `unpublished`.
5. [unit] `preview` for a worktree with a null `publishedSha` throws `ToolInputError` with reason `unpublished`.
6. [unit] `preview` with a `repo` that is not a worktree of the thread throws `ToolInputError` with reason `no_worktree`.
7. [unit] `preview` for an ACP-backed thread without `roles` throws `ToolInputError` with reason `roles`.
8. [unit] `preview` for a repository with a live flow of the thread throws `ToolInputError` with reason `busy`.
9. [unit] The tool's `key` is `fleet.flow.start` and its `kind` is `write`.
10. [unit] `execute` run inside an approval whose context carries `requestId` `req1` and `approverId` `u1`, calls `FleetFlowBundleService.start` with each covered worktree's `repoId`, current `publishedSha` as `specSha` and its cap, roles equal to the thread's native model for both, and approval `{ approverId: 'u1', requestId: 'req1' }`.
11. [unit] `execute` throws `ToolInputError` with reason `stale` when a covered worktree's `lastWrite` is a `published` write whose `at` is later than the approval request's `createdAt`, and does not call `FleetFlowBundleService.start`.
12. [unit] `preview` when `ctx.can('fleet.flow.create')` answers false throws `ToolInputError` with reason `forbidden`.
13. [unit] `kodaToolDescriptorsFor('PROJECT')` and `kodaToolDescriptorsFor('REPO')` include `koda_start_flow`, and `kodaToolDescriptorsFor('WORKSPACE')` and `mcpToolDescriptors()` do not.
14. [integration] With the assistant module initialised, the tool registry answers `koda_start_flow` with key `fleet.flow.start`.

### US-009

1. [unit] `panelWorktrees(thread)` answers the worktrees that have a `latestSpecVersion`, in the thread's order.
2. [unit] `draftAhead(worktree)` answers true when `latestSpecSha256` is set and differs from `publishedSpecSha256`, and false when they are equal.
3. [unit] `openQuestions(content)` answers the body of the `## Open Questions` section up to the next `## ` heading, and null when the spec has no such section.
4. [unit] `askTargets(content)` answers one target per markdown heading and one per acceptance-criterion line (a numbered list item under `## Acceptance Criteria`), each with its text and a quote of the form `> ` followed by that line.
5. [unit] `ThreadSpecPanel` for a thread with one worktree renders the Spec tab with the latest version rendered as markdown.
6. [unit] Selecting the Source tab renders the latest version's raw text.
7. [unit] Selecting the Changes tab renders the `lineDiff` of the stored version whose `sha256` equals `publishedSpecSha256` against the latest version.
8. [unit] The Flow tab renders `ThreadFlowsPanel` for the thread.
9. [unit] A thread with two panel worktrees renders a switcher, and choosing `acme/lib` loads that worktree's versions.
10. [unit] A spec with an `## Open Questions` section renders it in the element `data-testid="spec-open-questions"`, placed before the tab list.
11. [unit] Clicking Ask on an acceptance-criterion line emits `ask` with that line's quote.
12. [unit] A worktree whose `draftAhead` is true renders the note that the latest version is not published.
13. [unit] A worktree whose `publishedSpecSha256` matches no stored version renders, in the Changes tab, the note that the published version is not stored, instead of a diff.
14. [unit] `panelWorktrees` answers `[]` for a thread whose `worktrees` is absent.

### US-010

1. [unit] The project thread page renders `ThreadSpecPanel` inside a side column whose classes hide it below the `lg` breakpoint (`hidden` and `lg:flex`) when the thread has a panel worktree.
2. [unit] The same page renders no panel and no "Spec" button when no worktree has a spec.
3. [unit] The same page renders the "Spec" header button with the class `lg:hidden`, and no sheet until it is clicked.
4. [unit] Clicking the "Spec" button opens the panel as a full-screen sheet with a close control.
5. [unit] An `ask` event from the panel inserts its quote into the composer's draft, followed by a blank line, keeping the existing draft text before it.
6. [unit] `ThreadComposer`'s exposed `insertQuote('> AC-3')` on an empty draft sets the draft to `> AC-3` followed by a blank line.
7. [unit] While the panel is shown the page renders no page-level `ThreadFlowsPanel`, and it still renders `ThreadStartFlow` for a REPO thread.
8. [unit] The flow detail page labels a flow whose approval mode is `BUNDLE` with the `fleet.flows.detail.approvalModeValue.BUNDLE` text.

### US-011

1. [unit] `bundleBarState(worktrees)` answers step `publish` when any worktree has a non-empty `writtenPaths`, a null `publishedSha` or `draftAhead` true.
2. [unit] `bundleBarState(worktrees)` answers step `start` when every worktree is published and none is `draftAhead`.
3. [unit] `bundleTotal(caps)` answers the sum of the caps with two decimals.
4. [unit] `bundleBody(worktrees, caps, roles)` answers `{ repos: [{ repoId, specSha: publishedSha, costCapUsd }], roles }` with one entry per worktree, in order.
5. [unit] `ThreadSpecApprovalBar` renders one row per panel worktree with its repository, `feat/<feature>` and a cap input defaulting to 10, and the total.
6. [unit] In step `publish` the button reads "Publish specs" and clicking it calls the controller's `publish` once per unpublished worktree with its `repoId`.
7. [unit] In step `start` the button reads "Approve & start flow" and clicking it posts `bundleBody(...)` to `/projects/<slug>/threads/<id>/flow-bundles`, with roles from `defaultFlowRoles(thread)`.
8. [unit] A 409 answer renders the API message in the bar and keeps the entered caps.
9. [unit] A 202 answer renders the "waiting for approval" note.
10. [unit] Changing a cap to 4 updates the total.
11. [unit] After the thread prop updates so that every worktree is published and none is `draftAhead`, the button reads "Approve & start flow".

**Out of scope:** US-011 only: approval-card rendering in the inbox stays the generic preview.
