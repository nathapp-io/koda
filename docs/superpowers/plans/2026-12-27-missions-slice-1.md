# Missions, Slice 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After one approval, koda builds a plan phase after phase on `mission/<name>`, gates each phase and pushes it, until a stop rule fires.

**Architecture:** A new API module `missions` holds the record, the approval and a ticker, shaped like `flows`. A new job kind `PHASE` runs `nax agents run` on the mission branch, then `nax gates run` as a second process of the same job (as FIX chains its second step), and pushes with a write token that is asked for only after both have ended.

**Tech Stack:** TypeScript; NestJS, Prisma and Vitest (`apps/api`); Bun and `bun:test` (`apps/runner`); Commander and Jest (`apps/cli`); types in `packages/fleet-protocol`. One additive migration.

**Spec:** `docs/superpowers/specs/2026-12-27-missions-design.md`, sections 2 to 4 and 6 to 8. Checkpoints, merging and the web page are later slices.

**Branch:** `feat/missions`, from main at `0ca7a5196`

## Global Constraints

- Branch `mission/<name>`; `<name>` matches `/^[a-z0-9][a-z0-9-]{0,47}$/`. Ledger `docs/mission/<name>/ledger.md`, notes `docs/mission/<name>/phase-<n>.md`.
- Mission states, exactly: `PENDING`, `RUNNING`, `PAUSED`, `STOPPED`, `COMPLETED`. `CHECKPOINT` comes with slice 2.
- Stop reasons, exactly: `plan_complete`, `budget`, `max_phases`, `red_phases`, `no_progress`, `waiting_for_answers`, `gates_unavailable`, `phase_failed`, `engine_failed`, `approval_rejected`, `stopped_by_person`.
- Phase outcomes, exactly: `green`, `red`, `protected_paths`, `failed`.
- Defaults: 50 phases per mission, 60 minutes per phase, three in a row for red and for no progress, one retry of a failed phase.
- Native agents only: a phase model starting with `acp:` is refused.
- A `PHASE` job gets a read token. The write token has contents write and metadata read, nothing else.
- A phase never pushes to the default branch and never forces a push.
- The API never holds a transaction or a lock while it dispatches a job or calls a forge.
- Every protocol addition is optional: an older runner or API keeps working, and an older runner never gets a `PHASE` job.
- This repository is public: no local paths, hostnames, private project names or real people's names. No test value may look like a real token.
- API strings in `apps/api/src/i18n/{en,zh}`. No emojis, no `console.log`.
- Commands: API `cd apps/api && bun run test:scoped <file>`; runner `cd apps/runner && bun test --timeout 30000 <file>`; CLI `cd apps/cli && bunx jest <file>`. Never bare `bun test`.

## Review Focus

1. The agent leaves a background process that goes on writing while the gates run or the push happens: it is ended first (Task 4).
2. The agent or a gate edits the clone's `.git/config` (`url.insteadOf`, `remote.origin.pushurl`) so that the push goes elsewhere: the push uses the config from before the agent ran, and the assigned URL (Task 5).
3. The runner daemon restarts between the gates and the push: the phase is pushed once and reported once, and the gates do not run again (Task 5).
4. A person pushes to `mission/<name>` while a phase runs: the push is refused, nothing is forced, the phase fails and its retry starts from their commit (Task 5).
5. A person pauses or stops while the ticker is dispatching: a stop leaves no running job behind, a pause starts no further phase (Task 7).

---

### Task 1: The mission record and its rules

**Files:**
- Create: `apps/api/prisma/migrations/20270218090000_missions/migration.sql`; in `apps/api/src/fleet/missions/`: `domain/mission.domain.ts`, `mission-rules.ts`, `prisma-mission.repository.ts`
- Modify: `apps/api/prisma/schema.prisma` (`FleetMission`, `FleetMissionPhase`, `FleetMissionItem`; relations on `Project`, `FleetRepo`, `FleetJob`)
- Test: `mission-rules.spec.ts`, `apps/api/test/integration/fleet/missions/mission-repository.integration.spec.ts`

**Interfaces:**
- Produces:

```ts
// mission.domain.ts
export type MissionState = 'PENDING' | 'RUNNING' | 'PAUSED' | 'STOPPED' | 'COMPLETED';
export type PhaseOutcome = 'green' | 'red' | 'protected_paths' | 'failed';
export interface MissionRecord {
  id: string; projectId: string; repoId: string; name: string; branch: string; planPath: string;
  model: string; costCapUsd: string; maxPhases: number; phaseTimeoutSec: number;
  state: MissionState; stopReason: string | null; stopDetail: string | null; spentUsd: string;
  createdByType: 'USER' | 'AGENT'; createdById: string; approvalRequestId: string | null;
}
export interface PhaseRecord {
  id: string; missionId: string; number: number; attempt: number; jobId: string | null;
  outcome: PhaseOutcome | null; status: 'done' | 'blocked' | 'plan_complete' | null;
  summary: string | null; unverified: string[]; progressed: boolean; headSha: string | null;
}
export interface MissionItem { id: string; missionId: string; phaseId: string; kind: 'question' | 'needs_person'; text: string; answer: string | null; answeredById: string | null; deliveredPhase: number | null }
// mission-rules.ts
export type NextStep = { do: 'phase'; number: number; attempt: number } | { do: 'stop'; reason: string } | { do: 'complete' } | { do: 'wait' };
export function nextStep(mission: MissionRecord, phases: readonly PhaseRecord[], openQuestions: number): NextStep;
```

- [ ] **Step 1: Write the failing rule tests.** A builder `phases('green', 'red', ...)` makes finished phases that progressed unless told otherwise.

| Phases | Expected |
|---|---|
| none | `phase` 1, attempt 1 |
| last one has no outcome yet | `wait` |
| `red`, `red` | `phase` 3 |
| `red`, `red`, `red` | `stop` `red_phases` |
| `red`, `red`, `green`, `red` | `phase` 5 |
| three `green` without progress | `stop` `no_progress`; with two, `phase` 3 |
| `failed`, attempt 1 | `phase` with the same number, attempt 2 |
| `failed`, attempt 2 | `stop` `phase_failed` |
| last `green` with `plan_complete` | `complete` |
| last `red` with `plan_complete` | `phase` (the gates come first) |
| last `green` with `blocked`, one open question | `stop` `waiting_for_answers` |
| last `green` with `blocked`, no open question | `phase` |
| spent equals the cap | `stop` `budget` |
| 50 numbered phases, last `green` | `stop` `max_phases` |

`protected_paths` counts as a phase without progress. Of several reasons the first in this order wins: `complete`, `budget`, `phase_failed`, `red_phases`, `no_progress`, `waiting_for_answers`, `max_phases`.

- [ ] **Step 2: Run.** Expected: FAIL, module not found. Implement `nextStep` as a pure function. Run. Expected: PASS.
- [ ] **Step 3: Write the failing repository tests** on PostgreSQL: `two concurrent creates for one repository leave one live mission` (partial unique index on `repoId` where `state IN ('PENDING','RUNNING','PAUSED')`; the loser gets `ConflictAppException` `fleet.missions.liveExists`); `a stopped mission allows a new one`; `the same name cannot be used twice in a repository` (`fleet.missions.nameTaken`); `claimPhase twice for one number and attempt creates one row` (unique `(missionId, number, attempt)`; the second call returns null).
- [ ] **Step 4: Implement** `IMissionRepository` with `create`, `findById`, `lockById`, `list(projectId, page)`, `listAdvanceable(limit, afterId)` (state `RUNNING`), `phases(missionId)`, `claimPhase(missionId, number, attempt)`, `setPhaseJob(phaseId, jobId)`, `finishPhase(phaseId, result)`, `setSpent`, `setState(id, from: MissionState[], to, stop?)` returning whether it changed, `addItems`, `answerItem`, `undeliveredAnswers`, `markDelivered`. Run. Expected: PASS with no skip.
- [ ] **Step 5: Commit** `feat(api): add the mission record and its stop rules`

### Task 2: The PHASE kind, its protocol and its tokens

**Files:**
- Create: `packages/fleet-protocol/src/phase-jobs.ts`
- Modify: `packages/fleet-protocol/src/index.ts` (`FleetJobKindName`, `AssignPayload.phase`, `SnapshotEventPayload.phaseResult`, `TokenRequest.push`, `RunnerCapabilities.missions`); in `apps/api/src/fleet/`: `common/capabilities-core.ts`, `common/job-variable-commands.ts`, `jobs/placement-rules.ts`, `jobs/assign-payload.ts`, `jobs/dispatch-input.ts`, `jobs/domain/fleet-job.domain.ts`, `jobs/fleet-jobs.service.ts`, `sync/sync.service.ts`, `sync/sync-request.parser.ts`, `git-broker/git-token.broker.ts`, `git-broker/github-app-client.ts`; `schema.prisma` and Task 1's migration (`FleetJob.phaseInput`, `phaseResult`, both `JSONB` and nullable)
- Test: the specs beside these files, `apps/api/test/integration/fleet/missions/phase-sync.integration.spec.ts`

**Interfaces:**
- Produces:

```ts
// phase-jobs.ts
export interface PhaseAssign { branch: string; missionName: string; number: number; task: string; model: string; timeoutSec: number; protectedPaths: string[] }
export interface PhaseGate { name: string; status: 'passed' | 'failed' | 'not-run' | 'timed-out' }
export interface PhaseJobResult {
  outcome: 'green' | 'red' | 'protected_paths';
  gates: PhaseGate[]; gatesUnavailable?: true;
  violations: string[];          // paths, at most 50
  diff?: string;                 // only for protected_paths, at most 16 KiB
  progressed: boolean;           // a change outside docs/mission/<name>
  output: string; costUsd?: string;   // the agent's text, fitted like AgentJobResult
}
// TokenRequest
push?: true;
// DispatchOpts of FleetJobsService.dispatch
phase?: { missionId: string; phaseId: string; input: PhaseAssign };
```

- [ ] **Step 1: Write the failing tests.**

| Spec | Test and expectation |
|---|---|
| `placement-rules.spec.ts` | a PHASE job on a runner without `missions` is the recoverable misfit `missions`; with it, it fits |
| `assign-payload.spec.ts` | a PHASE payload has `phase` and no `agent`; a row without `phaseInput` throws `invalid phase input` |
| `dispatch-input.spec.ts` | the public dispatch route refuses `PHASE`; only `opts.phase` can create one |
| `job-variable-commands.spec.ts` | PHASE gets job variables |
| `github-app-client.spec.ts` | `mintPushToken` asks for exactly `{ contents: 'write', metadata: 'read' }` |
| `git-token.broker.spec.ts` | `purpose: 'read'` and `purpose: 'push'` have different cache keys; on GitLab `push` resolves the write credential, `read` the read one |
| `sync.service.spec.ts` | a token request of a PHASE job is minted with `read`; with `push: true`, with `push`; `push: true` of an AGENT, REVIEW, RUN, FIX or THREAD job changes nothing |

- [ ] **Step 2: Run.** Expected: FAIL. Implement. `mint` extends `MintRequest.purpose` with `'push'`. Run. Expected: PASS.
- [ ] **Step 3: Integration:** dispatch a PHASE job, sync a runner with `missions`, receive the ASSIGN, report a `phaseResult` snapshot, and read it back from the job row; a result over its limits is dropped and the rest of the snapshot is kept, as for `agentResult`.
- [ ] **Step 4: Run** `bun run typecheck` in the root. Expected: PASS; every switch over job kinds compiles. **Commit** `feat(fleet): add the PHASE job kind`

### Task 3: The runner checks out the mission branch and starts the agent

**Files:**
- Create: `apps/runner/src/executor/phase-job/phase-checkout.ts`, `phase-state.ts`, `phase-agent.ts`
- Modify: `apps/runner/src/supervisor/assign-parser.ts`, `supervisor.ts` (READOPT), `executor/checkout.ts`, `executor/nax-process.ts`, `executor/host-executor.ts`, `capabilities/job-check.ts` (`FORCED_SANDBOX_COMMANDS`), `capabilities/nax-probe.ts`
- Test: `phase-checkout.spec.ts` with real git repositories, `assign-parser-phase.spec.ts`, `nax-process.spec.ts`, `nax-probe.spec.ts`

**Interfaces:**
- Consumes: `PhaseAssign` (Task 2), `planBranch`, `checkoutArgs`, `validateBranchName` (`executor/branch.ts`)
- Produces:

```ts
// phase-checkout.ts
export type PhaseCheckout = { ok: true; startSha: string; defaultSha: string; mergeConflict: boolean } | { ok: false; reason: string };
export function preparePhaseCheckout(input: { git: Git; repoDir: string; assign: AssignPayload }): Promise<PhaseCheckout>;
// phase-state.ts: <jobDir>/phase-state.json, mode 0600, written before the agent starts
export interface PhaseState { startSha: string; defaultSha: string; mergeConflict: boolean; gitConfig: string }
export function writePhaseState(jobDir: string, state: PhaseState): Promise<void>;
export function readPhaseState(jobDir: string): Promise<PhaseState | null>;
// phase-agent.ts: <naxHome>/agents/koda-job-phase.md, rewritten at every start
export const PHASE_AGENT = 'koda-job-phase';
export function writePhaseAgent(naxHome: string): Promise<void>;
export function repoPhaseAgentRefusal(repoDir: string): Promise<string | null>;
```

- [ ] **Step 1: Write the failing checkout tests:** the first phase cuts the branch from `origin/<default>`; a later one continues `origin/mission/<name>`, also when a stale local branch is behind it or has diverged from it (origin wins, because every accepted phase is pushed); new commits on the default branch are merged, and `startSha` is the merge commit; a conflict leaves a clean tree at the old head with `mergeConflict: true`; a branch outside `mission/` is refused with `checkout: invalid branchName`.
- [ ] **Step 2: Run.** Expected: FAIL. Implement. The merge commit uses the job's git identity as `progress-push.ts` does. Run. Expected: PASS.
- [ ] **Step 3: Write the failing start tests:** argv is `nax agents run koda-job-phase --task-file <path> --json --profile <chain> --model <model> --timeout <sec>`; with `mergeConflict` the task file starts with ``First merge `origin/<default>` into this branch and resolve the conflicts.``; the agent file has `tools: Read, Glob, Grep, Git, Write, Edit, Delete, Bash` and no model; a repository with an agent of that name in `.claude/agents` is refused with `reserved nax agent name in the repository`; the parser refuses a PHASE without `phase`, another kind with it, and a relay `bashMode`; the runner reports `missions: true` only when `nax agents run` and `nax gates run --help` both work and nax is at least 0.96.26.
nax's built-in `general` agent does not do: it declares no tools, and `nax agents run` gives such an agent read-only ones.

- [ ] **Step 4: Implement, run.** Expected: PASS.
- [ ] **Step 5: Prove the agent can write** with the installed nax and a scripted model endpoint, at no cost: one Write call and one `git commit` through Bash both land in the clone, and `deniedAsks` is empty. When Bash is asked about instead, set `execution.bashApproval: raw` in the job profile and repeat. **Commit** `feat(runner): start a mission phase on its branch`

### Task 4: Leftover processes, protected paths and gates

**Files:**
- Create: in `apps/runner/src/executor/phase-job/`: `leftover-processes.ts`, `protected-paths.ts`, `gates.ts`
- Modify: `executor/job-executor.ts`, `executor/host-executor.ts` (`spawnGateStep`), `supervisor/job-run.ts` (`chainGateStep`, beside `chainFixStep`)
- Test: one spec per new file, `job-run-phase.spec.ts`

**Interfaces:**
- Produces:

```ts
// leftover-processes.ts: /proc/<pid>/cwd on Linux, lsof -a -u <uid> -d cwd -Fpn on macOS
export function endLeftovers(input: { repoDir: string; pgid: number | null; selfPid: number }): Promise<{ ok: true; ended: number } | { ok: false; reason: 'leftover processes: check failed' | 'leftover processes: still running' }>;
// protected-paths.ts
export function protectedPathViolations(input: { git: Git; repoDir: string; startSha: string; defaultSha: string; patterns: readonly string[] }): Promise<string[]>;
// gates.ts
export function parseGates(exitCode: number, stdout: string): { kind: 'green' | 'red'; gates: PhaseGate[] } | { kind: 'unavailable'; reason: string };
// JobExecutor
spawnGateStep(job: JobRow, options?: SpawnOptions): Promise<{ kind: 'started'; handle: SpawnHandle } | { kind: 'violations'; paths: string[]; diff: string }>;
```

- [ ] **Step 1: Write the failing tests.**
  - `endLeftovers`: a `sleep` started with `setsid` semantics inside the clone is ended; one started outside it is not; the runner's own process is never signalled; when the listing fails, the answer is `check failed`.
  - `protectedPathViolations`, with real git: an edited workflow file is a violation; so are a deleted one, a new one, and one renamed away; an edit that came with the default branch's merge is none; an edit made while resolving a conflict that equals the default branch's version is none; uncommitted changes count like committed ones.
  - `parseGates`: exit 0 is green; exit 2 with a failed gate is red with its gates; exit 2 with an empty list is `unavailable` with `no gates configured`; exit 1 is `unavailable` with nax's `error` text; unreadable output is `unavailable`.
- [ ] **Step 2: Run.** Expected: FAIL. Implement. Signals are SIGTERM, then SIGKILL after 5 seconds. Run. Expected: PASS.
- [ ] **Step 3: Write the failing order tests** in `job-run-phase.spec.ts`: after the agent exits the order is `endLeftovers`, commit of uncommitted work, `protectedPathViolations`, `spawnGateStep`; on violations no gate starts; a cancel during the gates ends the gate process and the job is `CANCELLED`; an agent that ended `failed` or `timeout` starts no gates and the job is `FAILED` with `agent <status>`; `endLeftovers` not ok fails the job with its reason.

Uncommitted work is committed by the runner as `chore: mission <name> phase <n>, left uncommitted by the agent`, so that the gates judge what is pushed.

- [ ] **Step 4: Implement, run.** The gate process is spawned with the job's environment without the provider-key socket and without job variables, and its pid and pgid are journaled before anything else, as in `chainFixStep`. Expected: PASS. **Commit** `feat(runner): gate a mission phase`

### Task 5: Push with a token that comes last

**Files:**
- Create: `apps/runner/src/executor/phase-job/phase-push.ts`, `phase-result.ts`
- Modify: `apps/runner/src/credentials/broker.ts`, `credentials/token-cache.ts` (`requirePush`), the sync request builder in `apps/runner/src/sync/`, `supervisor/job-run.ts` (`judge`, `finish`)
- Test: `phase-push.spec.ts`, `token-cache.spec.ts`, `job-run-phase.spec.ts`, `apps/runner/test/integration/phase-job.test.ts`

**Interfaces:**
- Consumes: `readPhaseState` (Task 3), `endLeftovers`, `parseGates` (Task 4), `TokenRequest.push` (Task 2)
- Produces:

```ts
// token-cache.ts: drops the job's read token and marks its requests with push: true from now on
requirePush(jobId: string, leaseEpoch: number): void;
// broker.ts
pushToken(job: JobRow, isCancelled?: () => boolean): Promise<{ ok: true } | { ok: false; reason: string }>;
// phase-push.ts
export type PhasePush = { kind: 'pushed' | 'none'; sha: string } | { kind: 'failed'; reason: string } | { kind: 'halted' };
export function pushPhase(input: { git: Git; repoDir: string; branch: string; cloneUrl: string; gitConfig: string; credentialHelper: string | null; isHalted?: () => boolean }): Promise<PhasePush>;
```

- [ ] **Step 1: Write the failing tests.**
  - `no request with push is sent before the gate process has exited and endLeftovers has answered`: a fake sync records every token request.
  - `pushPhase` writes `gitConfig` back over `.git/config` first, and pushes `refs/heads/<branch>` to `cloneUrl`: with `url.<other>.insteadOf` and `remote.origin.pushurl` set by a gate, the other repository receives nothing.
  - A remote commit that is not in the local branch gives `failed` with `diverged`, and the remote is unchanged.
  - A red phase is pushed; a phase with violations is not, and the local branch is back at `startSha`.
  - `a restart after the push reports the same sha and pushes nothing`: `resultSha` is journaled, as for RUN.
  - `a restart after the gates does not run them again`: `gates.stdout` and its exit code are in the job directory.
  - `progressed` is false when only `docs/mission/<name>/` differs from `startSha`.
- [ ] **Step 2: Run.** Expected: FAIL. Implement. `finish()` treats PHASE beside PLAN and RUN; the job is `COMPLETED` for `green`, `red` and `protected_paths`, and `FAILED` for `gates unavailable: <reason>` and `push: <reason>`. Run. Expected: PASS.
- [ ] **Step 3: Integration** with real git, a bare remote and a stand-in `nax` script: a green phase, a red one, a violation, and an agent that leaves a background writer. Run `bun run test:integration`. Expected: PASS.
- [ ] **Step 4: Commit** `feat(runner): push a mission phase after its gates`

### Task 6: Start a mission, with approval

**Files:**
- Create: in `apps/api/src/fleet/missions/`: `missions.module.ts`, `missions.service.ts`, `mission-start.command.ts`, `project-missions.controller.ts`, `dto/mission.dto.ts`
- Modify: `apps/api/src/permissions/catalog.ts`, `system-roles.ts`, `apps/api/src/fleet/fleet.module.ts`, `apps/api/src/i18n/{en,zh}`, the permission inventory
- Test: `missions.service.spec.ts`, `mission-start.command.spec.ts`, `apps/api/test/integration/fleet/missions/missions-routes.integration.spec.ts`

**Interfaces:**
- Consumes: `IMissionRepository` (Task 1), `ApprovalAskService`, `ApprovalCommandRegistry`, `cancelForMissionStop` (Task 7 adds it; until then the service takes it as an injected port)
- Produces: permission keys `fleet.mission.read`, `.create`, `.start` (critical), `.steer`, `.answer`, given to the roles that hold the matching `fleet.flow.*` key (`.steer` follows `fleet.flow.stop`); routes under `/projects/:slug/fleet/missions`: `POST /`, `GET /`, `GET /:id`, `POST /:id/pause`, `/:id/resume`, `/:id/stop`, `POST /:id/items/:itemId/answer`

- [ ] **Step 1: Write the failing service tests.**

| Test | Expectation |
|---|---|
| `creates a PENDING mission and its approval request in one transaction` | a failing ask leaves no mission |
| `refuses an external agent model` | `acp:claude` gives a validation error on `model` |
| `refuses a plan that is not on the default branch` | `fleet.missions.planNotFound`; the forge is read before the transaction |
| `refuses a plan path that leaves the repository or lies in a protected path` | validation error on `planPath` |
| `the approval shows` | repository, branch, plan, model, cap, maximum phases, minutes per phase, and that gates run on the runner's host |
| `approve moves PENDING to RUNNING once` | a second execute returns `{ applied: false }` |
| `reject stops with approval_rejected` | |
| `pause, resume and stop follow the states` | pause only from `RUNNING`, resume only from `PAUSED`, stop from every live state; anything else is `409 fleet.missions.state` |
| `an answer can be given once and by a person only` | an agent caller gets 403 |

- [ ] **Step 2: Run.** Expected: FAIL. Implement, following `FleetFlowsService.create` and `FleetFlowStartCommand`. Every write records audit and activity (`mission.created`, `.approved`, `.paused`, `.resumed`, `.stopped`, `.answered`). Run. Expected: PASS.
- [ ] **Step 3: Integration over HTTP:** each route without its key answers 403; another project's mission answers 404; create, approve, pause, resume, stop.
- [ ] **Step 4: Regenerate** the OpenAPI file and the CLI client with `bun run generate`. Run the permission inventory spec. Expected: PASS. **Commit** `feat(api): start a mission with one approval`

### Task 7: The engine

**Files:**
- Create: in `apps/api/src/fleet/missions/`: `mission.ticker.ts`, `mission-advance.service.ts`, `phase-task.ts`, `phase-report.ts`
- Modify: `apps/api/src/fleet/jobs/fleet-jobs.service.ts` (`cancelForMissionStop(missionId, actor, now)`), `apps/api/src/config/fleet.config.ts` (`FLEET_MISSION_TICK_MS`, default 5000), `permissions/catalog.ts` (`system.mission.advance`)
- Test: `mission-advance.service.spec.ts`, `phase-task.spec.ts`, `phase-report.spec.ts`, `mission.ticker.spec.ts`, `apps/api/test/integration/fleet/missions/mission-engine.integration.spec.ts`

**Interfaces:**
- Consumes: `nextStep` (Task 1), `dispatch` with `opts.phase` (Task 2)
- Produces:

```ts
export const DEFAULT_PROTECTED_PATHS = ['.github/workflows/**', '.github/actions/**', '.gitlab-ci.yml', '.gitlab/**', '.nax/config.json', '.nax/mono/**/config.json'] as const;
export function buildPhaseTask(input: { name: string; number: number; planPath: string; previous: PhaseRecord | null; previousGates: readonly PhaseGate[]; answers: readonly { question: string; answer: string }[]; protectedPaths: readonly string[] }): string;
export type PhaseReport = { status: 'done' | 'blocked' | 'plan_complete'; summary: string; questions: string[]; unverified: string[] };
export function readPhaseReport(output: string): PhaseReport | null;
```

- [ ] **Step 1: Write the failing text tests.** `buildPhaseTask` gives this text, with the optional parts only when they apply:

```text
You are building this repository one small step at a time. This is phase <n> of mission "<name>".

Read `<planPath>` and, when it exists, `docs/mission/<name>/ledger.md`.
[The gates are red: <gate names>. Your only task is to make them green.]
[The last phase was dropped because it changed protected files: <paths>. Do not change them.]
[Answers from a person:
- <question> -> <answer>]
Otherwise take the next smallest useful step of the plan. Take open findings in the ledger first.

Then:
1. Build it, with tests, and run them.
2. Write `docs/mission/<name>/phase-<n>.md`: what changed, the evidence that it works, decisions you made, what you could not verify.
3. Add one line for this phase to the ledger, and the answers above if there are any.
4. Commit everything. Do not push.

Never change: <protected paths>.
Do not weaken, skip or delete a test to make a gate pass.
If you need a person's decision, ask in the result and go on with other work of the plan. Nobody can answer you while you run.

End with exactly one fenced json block:
{"status":"done | blocked | plan_complete","summary":"one sentence","questions":[],"unverified":[]}
```

  Answers are at most 4,000 characters each and are indented as quoted text. `readPhaseReport` takes the last fenced block; an unknown status, a missing summary or no block gives null; at most 10 questions and 20 unverified items, 500 characters each.

- [ ] **Step 2: Run.** Expected: FAIL. Implement. Run. Expected: PASS.
- [ ] **Step 3: Write the failing engine tests:** the ticker claims the phase row, then dispatches, then stores the job id; `a restart between claim and dispatch dispatches that phase once`; a finished job turns into a finished phase with outcome, report, items and cost before `nextStep` is asked; a report that is null gives `progressed: false`; `gates unavailable` stops the mission with `gates_unavailable` without a retry; `protected_paths` adds a `needs_person` item with the paths and the diff; an answer goes into exactly one phase that ran, and again after a failed attempt; `a pause during a phase lets it finish and starts no other`; `a stop between claim and dispatch leaves no live job` (after the dispatch the state is read again and the job is cancelled); five failures in a row stop the mission with `engine_failed`; a creator who lost `fleet.mission.start` or is disabled stops it, as flows do.
- [ ] **Step 4: Implement** after `FleetFlowTicker` and `FleetFlowAdvanceService`. A lost claim is recovered by its row: a phase without a job id and older than one minute is dispatched again, guarded by a unique index on `FleetJob.missionPhaseId`. Run. Expected: PASS.
- [ ] **Step 5: Integration:** a mission of three phases with a fake runner that reports green, red, green with `plan_complete` ends `COMPLETED`, with the right cost and items. **Commit** `feat(api): run a mission phase after phase`

### Task 8: CLI, documentation and the live check

**Files:**
- Create: `apps/cli/src/commands/fleet-mission.ts`, `docs/guides/missions.md`, `.changeset/missions-slice-1.md`
- Modify: the CLI's command registration, `docs/deployment/runner.md`, `docs/architecture.md`
- Test: `apps/cli/src/commands/fleet-mission.spec.ts`

- [ ] **Step 1: Write the failing CLI tests:** `koda fleet mission start --repo <id> --name <name> --plan <path> --model <provider/model> --max-cost <usd> [--max-phases <n>] [--phase-minutes <n>]`, `list`, `show <id>` (state, phases, cost, open questions, unverified items), `pause`, `resume`, `stop`, `answer <id> <itemId> --text <text>`; each with `--json`; a refused state prints the API's message and exits 1.
- [ ] **Step 2: Run.** Expected: FAIL. Implement with the shared helpers of `fleet-shared.ts`. Run. Expected: PASS.
- [ ] **Step 3: Write the guide:** what a mission does and does not do in this version (a person opens and merges the pull request); that gates run outside the sandbox as the runner's user; that the money cap is checked between phases, so one phase can overshoot it; protected paths; every stop reason with what to do; upgrade order API, then runners.
- [ ] **Step 4: Run everything:** `bun run lint`, `bun run typecheck`, `bun run test`, then the integration suites of the API and the runner. Expected: PASS, no new skips. **Commit** `feat(cli): steer missions from the terminal`
- [ ] **Step 5: Live check. Stop and ask the owner first: it is billed.** On a sandbox repository with a cap of 2 USD and at most four phases: a plan with two small features and one item that asks for a CI change. Expected: the branch holds the two features, the CI item is a `needs_person` item, the default branch is unchanged, and the ticker stops by itself.
