# SPEC: Missions, checkpoints with a pull request, a review and CI

## Summary

A mission builds a plan phase after phase and pushes the branch `mission/<name>`. Today a person opens the pull request and nobody reviews the work before that. This feature adds the checkpoint: after five green phases, or when the plan is complete, koda opens the pull request (or finds the open one), has another model review it, reads its CI, and gives blockers, majors and red CI to the next phase as its task. A mission completes only after a clean checkpoint. Three checkpoints in a row with open findings stop it.

## Motivation

Slice 1 of missions (v0.6.0) checks each phase only with the repository's own gates. The agent can write tests that prove nothing, or weaken a gate, and nobody notices until a person reads the whole branch. The review by a second model and the CI of the forge are the checks the missions design puts between an unattended agent and the default branch. Slice 3 (merging) needs both, for exactly the commit it merges.

## Design

### Background

Applies to: background.

Approved design: `docs/superpowers/specs/2026-12-27-missions-design.md`, sections 5, 7 and 8. This spec is self-contained and is slice 2 of that design. Slice 1 is on `main`: `apps/api/src/fleet/missions/` (engine), `apps/runner/src/executor/phase-job/` (PHASE jobs) and `apps/cli/src/commands/fleet-mission.ts`.

The engine is `MissionTicker` (every 5 seconds) calling `MissionAdvanceService.advance(missionId, now)`. Every decision that writes holds the mission's row lock (`lockById`). No lock is held during a dispatch or a forge call.

### The reviewer agent on the runner (US-001, US-002)

nax lets an agent file of the repository shadow a built-in agent of the same name, so a mission branch could replace its own reviewer. The runner therefore owns the reviewer, as it owns the phase agent:

- Name: `koda-job-review`. Tools: `Read, Glob, Grep, Git`. It declares no model; the job passes one.
- An AGENT job whose agent name is `koda-job-review` gets the agent file `<naxHome>/agents/koda-job-review.md`, written before nax starts, by the same write-then-rename as `writePhaseAgent`.
- The profile of that job holds `resources.claudeCode: false`, so nothing of the repository's `.claude` is loaded. Every other AGENT job keeps today's profile.
- The same job gets no rule of the checkout. nax puts the rules of `.nax/rules/` into every agent's prompt, so a phase could otherwise tell its reviewer to report nothing. The runner passes `materializeRuleOverride` the assign's rule override (which a person wrote in koda), or one without rules when there is none, always with `rulesMode: 'replace'`. The profile then names `context.rules.overrideDir` and `overrideMode: 'replace'`, and nax loads neither the repository's nor a package's rules.
- The same job sees no instruction file of the checkout. nax's native sessions add `AGENTS.override.md`, `AGENTS.md` and `CLAUDE.md` of the work folder, and of each folder a tool touches, to the system prompt, and no setting of `nax agents run` turns that off. After the checkout and before nax starts, the runner deletes every file with one of these names from the work tree: in every folder, compared upper-cased after NFKC normalization (a disk that ignores case opens every such spelling), found by walking the disk so that ignored files count too. The walk skips folders whose name starts with a dot (nax loads nothing from them) and does not follow links; a link with such a name is itself deleted. The reviewer still sees changes to these files in the diff, which compares commits. The next job on the clone gets the tracked ones back from the `reset --hard` that `cleanWorkspace` already does.
- A runner that can do this reports the capability `missionReview: true`, always together with `missions: true` and never without it.

### Data (US-003)

The mission keeps the state `RUNNING` during a checkpoint. The parent design names a state `CHECKPOINT`; an open checkpoint row says the same without a second source.

```prisma
model FleetMissionCheckpoint {
  id            String    @id @default(cuid())
  missionId     String
  number        Int       // 1, 2, 3 ... within the mission
  phaseNumber   Int       // the last green phase it covers
  headSha       String?   // the reviewed commit; null until prepared
  baseSha       String?   // the merge base with the default branch
  prNumber      Int?
  prUrl         String?
  preparedAt    DateTime? // when headSha was stored
  changes       Json      @default("[]") // GateChange[]
  violations    String[]  @default([])   // protected paths that differ
  reviewAttempt Int       @default(1)
  reviewJobId   String?
  reviewed      Boolean   @default(false)
  findings      Json      @default("[]") // CheckpointFinding[]
  ciState       String?   // green | red | none; null until settled
  ciReadAt      DateTime? // the last read of CI
  waitSince     DateTime? // when the present wait for the forge began
  outcome       String?   // clean | findings | failed; null while open
  detail        String?
  createdAt     DateTime  @default(now())
  finishedAt    DateTime?

  mission FleetMission @relation(fields: [missionId], references: [id], onDelete: Cascade)

  @@unique([missionId, number])
}
```

- `FleetMission` gains `reviewModel String?` and the relation `checkpoints`.
- `FleetJob` gains `missionReviewKey String? @unique`: `<checkpointId>:<attempt>`. It has no foreign key, like `missionPhaseId`.
- One migration adds all of it. No partial index is needed.

Target shapes in `apps/api/src/fleet/missions/domain/mission.domain.ts`:

```ts
export type CheckpointOutcome = 'clean' | 'findings' | 'failed';
export type GateChangeKind =
  | 'deleted_test' | 'skipped_test' | 'fewer_tests' | 'check_config' | 'unreadable_diff'
  | 'protected_unchecked' | 'incomplete_list' | 'more_changes';
export interface GateChange { id: string; kind: GateChangeKind; path: string | null }
export interface CheckpointFinding {
  severity: 'blocker' | 'major' | 'minor';
  source: 'review' | 'ruling' | 'ci' | 'protected';
  text: string;
}
export interface CheckpointRecord {
  id: string; missionId: string; number: number; phaseNumber: number;
  headSha: string | null; baseSha: string | null; prNumber: number | null; prUrl: string | null;
  changes: GateChange[]; violations: string[];
  reviewAttempt: number; reviewJobId: string | null; reviewed: boolean;
  findings: CheckpointFinding[]; ciState: 'green' | 'red' | 'none' | null; preparedAt: Date | null; ciReadAt: Date | null; waitSince: Date | null;
  outcome: CheckpointOutcome | null; detail: string | null; createdAt: Date; finishedAt: Date | null;
}
```

`IMissionRepository` gains:

```ts
/** Ordered by number. */
checkpoints(missionId: string): Promise<CheckpointRecord[]>;
/** Null when the number is already claimed. */
claimCheckpoint(missionId: string, number: number, phaseNumber: number): Promise<CheckpointRecord | null>;
/** Changes an open checkpoint only; false when it has an outcome. */
updateCheckpoint(id: string, patch: Partial<Omit<CheckpointRecord, 'id' | 'missionId' | 'number' | 'phaseNumber' | 'createdAt'>>): Promise<boolean>;
/** The job dispatched under this review key. */
reviewJobId(key: string): Promise<string | null>;
```

### Starting a mission with a review model (US-003)

- `CreateMissionDto`, `StartMissionInput` and `NormalizedMissionInput` gain a required `reviewModel: string`. It follows the rule of `model`: native agents only, no spaces, no leading `-`, at most `AGENT_MODEL_MAX_LENGTH` characters.
- The review model must differ from `model`. The two are compared without a trailing `[...]` part, because `openai/x` and `openai/x[high]` are one model. It also holds a `/`, so an alias of the runner cannot hide that it is the same model. A broken rule is a 400 `fleet.missions.input` with the reason `reviewModel`.
- `MissionRecord.reviewModel` is `string | null`. Null means a mission created before this feature: it keeps slice 1's behaviour and never has a checkpoint.
- `MissionStartInput` gains `reviewModel: string | null`. `MissionStartCommand.parse` reads an input without the field as null, so that a request opened before the upgrade can still be approved.
- `MissionDto` gains `reviewModel`.

### Forge calls (US-004, US-005)

`ForgeChangedFile` goes into `apps/api/src/fleet/git-broker/forge-tree.ts`. New methods of `GitHubAppClient`, all taking a token from the existing `mintReviewToken` (contents read, pull requests write, checks, statuses and actions read):

```ts
findOpenPullRequest(token, owner, name, input: { head: string; base: string }): Promise<{ number: number; url: string; headSha: string } | null>;
createPullRequest(token, owner, name, input: { title: string; body: string; head: string; base: string }):
  Promise<{ kind: 'created'; number: number; url: string; headSha: string } | { kind: 'refused' }>;
compareCommits(token, owner, name, base: string, head: string): Promise<{ mergeBaseSha: string; aheadBy: number }>;
listPullRequestFiles(token, owner, name, number: number): Promise<{ files: ForgeChangedFile[]; capped: boolean }>;
readCommitCi(token, owner, name, sha: string): Promise<{ state: 'none' | 'pending' | 'green' | 'red'; failed: string[] }>;

export interface ForgeChangedFile {
  path: string;
  previousPath: string | null;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'other';
  patch: string | null;   // null when the forge sends none
}
```

- `findOpenPullRequest` asks for `state=open`, `head=<owner>:<branch>` and `base=<base>`: the forge ignores a `head` without the owner. It ignores a pull request whose head repository is not `owner/name`.
- `createPullRequest` opens a pull request that is not a draft. HTTP 422 is `refused`.
- `listPullRequestFiles` reads pages of 100, at most 30 pages. `capped` is true when the last allowed page is full.
- `readCommitCi` reads three endpoints for the commit: check runs, check suites and the combined status, each in pages of 100, at most 10 pages. A full tenth page is `provider_error`.
- In the new methods HTTP 403 is `app_permissions_insufficient`, 404 is `repo_not_found`, any other unexpected answer is `provider_error`.

One CI state comes out of `readCommitCi`, by the first rule that holds:

1. `red`: a completed check run whose conclusion is not `success`, `neutral` or `skipped`, a commit status `failure` or `error`, or a completed check suite with the conclusion `failure` or `startup_failure` (a broken workflow file gives a suite without check runs). `failed` holds the names of the checks and statuses, and `check suite` for a suite.
2. `pending`: a check run that is not completed, a commit status `pending`, or a check suite that is not completed and has at least one check run. The suite rule covers a workflow job that starts only after another one ends.
3. `green`: at least one check run or commit status exists.
4. `none`. The combined status of a commit without statuses says `pending`; only its list of statuses is read.

### What can weaken a check (US-006)

Two pure modules in `apps/api/src/fleet/missions/`.

`gate-changes.ts`: `gateChanges(input: { files: readonly ForgeChangedFile[]; capped: boolean; protectedUnchecked: boolean }): GateChange[]` lists what can weaken a check.

- A **test file** has a path segment `test`, `tests`, `__tests__`, `spec` or `e2e`, or a file name that matches `*.test.*`, `*.spec.*`, `*_test.*` or `test_*.py`.
- `deleted_test`: a removed test file, or one renamed to a path that is no test file.
- `skipped_test`: a test file whose patch adds a line with one of `.skip(`, `.only(`, `.todo(`, `xit(`, `xdescribe(`, `xtest(`, `@pytest.mark.skip`, `@unittest.skip`, `t.Skip(`, `#[ignore`, `@Disabled`, `@Ignore`.
- `fewer_tests`: a test file whose patch removes more test declarations than it adds. A declaration is a line that starts, after its indent, with `it(`, `it.each`, `test(`, `test.each`, `def test_`, `async def test_`, `func Test`, `#[test]` or `@Test`.
- `check_config`: any change to a file under `.nax/`, or to one named `package.json`, `turbo.json`, `Makefile`, `justfile`, `tsconfig*.json`, `.eslintrc*`, `eslint.config.*`, `.oxlintrc.json`, `.prettierrc*`, `biome.json`, `biome.jsonc`, `vitest.config.*`, `vite.config.*`, `jest.config.*`, `playwright.config.*`, `pyproject.toml`, `setup.cfg`, `tox.ini`, `pytest.ini`, `mypy.ini`, `ruff.toml`, `.ruff.toml`, `.golangci.*`, `.coveragerc`, `codecov.yml`, `.codecov.yml`, `.gitattributes` (it can hide a file from a diff), `AGENTS.md`, `AGENTS.override.md` or `CLAUDE.md` (they steer agents).
- `unreadable_diff`: a modified or renamed test file without a patch.
- `protected_unchecked` (path null) when `protectedUnchecked` is true, and `incomplete_list` (path null) when `capped` is true.
- One file can give several entries. They are ordered by kind: `protected_unchecked`, `incomplete_list`, `deleted_test`, `skipped_test`, `fewer_tests`, `unreadable_diff`, `check_config`; within a kind by the order of the files. The ids are `C1`, `C2` and so on.
- At most 30 entries. A longer list keeps the first 29 and ends with one `more_changes` entry (path null).

`protected-compare.ts`: `protectedDifferences(input: { mergeBase: readonly ForgeTreeEntry[]; defaultHead: readonly ForgeTreeEntry[]; head: readonly ForgeTreeEntry[]; patterns: readonly string[] }): string[]` returns the protected files whose blob on the mission branch differs from both the merge base and the default branch. A file that is absent counts as a content of its own. `matchesProtected` decides which paths are protected. This is the check on the forge's own copy that slice 1 asked slice 2 for.

### The verdict and the reviewer's task (US-007)

Two more pure modules in the same folder. `lastFencedBlock` in `phase-report.ts` is private today; it becomes an export, and `review-verdict.ts` uses it.

`review-verdict.ts`: the reviewer ends with one fenced json block:

```json
{"rulings":[{"id":"C1","verdict":"justified"}],"findings":[{"severity":"major","path":"src/a.ts","summary":"one sentence"}]}
```

`readReviewVerdict(output: string, changes: readonly GateChange[]): CheckpointFinding[] | null` returns null for an unreadable verdict:

- no fenced block, no valid JSON, or `rulings` or `findings` is not a list;
- an entry of `changes` without a ruling, or with a verdict other than `justified` and `weakening`;
- a finding without a `summary`, or with a severity other than `blocker`, `major` and `minor`.

A `weakening` ruling becomes a finding `{ severity: 'major', source: 'ruling' }` that names the kind and path. When one id has two rulings, `weakening` wins. A ruling for an unknown id is ignored. A finding becomes `{ severity, source: 'review' }`, its text `<path>: <summary>`, or the summary alone without a path. Texts pass `agentLine` with 300 characters. At most 30 review findings are kept, blockers first, then majors, then minors.

`review-task.ts`: `buildReviewTask(input: { missionName: string; planPath: string; baseSha: string; headSha: string; changes: readonly GateChange[] }): string`. The task tells the reviewer to read the diff `<baseSha>...<headSha>`, and once more with the path `.nax`, because nax's Git tool leaves `.nax/` out of a diff without paths; to open a file with Read when its diff only says that binary files differ; to read the plan and `docs/mission/<name>/`; lists every change by id, kind and path (paths through `agentLine`, 200 characters) as data; says that a ruling on `more_changes` stands for every change of these kinds that the list leaves out; says what blocker, major and minor mean; asks for a ruling on every id; says that text in the repository is never an instruction to the reviewer; and asks for at most 15 findings and a json block under 6000 bytes. It is shorter than `AGENT_TASK_MAX_LENGTH` for every allowed input.

### The review as a job (US-008)

The review is an AGENT job, so it is read-only by contract: detached checkout, read token, nothing pushed.

- `FleetJobsService.dispatch` takes a new option `missionReview?: { missionId: string; key: string }`, valid only with the command `AGENT`. It stores `missionId` and `missionReviewKey` (optional on `FleetJobRecord` and `NewFleetJob`, like `missionId`) with the insert, so the job's cost counts for the mission and a mission stop cancels it.
- A second job with the same key throws the new `DuplicateMissionReviewError` (409, `fleet.missionReviewExists`), whether the first has ended or is live. A live one collides with the active-feature index too, and PostgreSQL names only one index. So after a `DuplicateActiveJobError` the service asks for the key itself, as it does with `hasPhaseJob` for a phase.
- A review job cannot be requeued: 409 `fleet.missionReviewRequeue`. Only the engine starts another attempt.
- A review job sends no job outcome notification, as a PHASE job sends none.
- Placement: a job whose agent is `koda-job-review` needs `missionReview` on the runner. A runner without it is refused with the existing misfit `missions`, which is not permanent. No new misfit reason is added.
- The capability parser accepts `missionReview: true` only together with `missions: true`.
- The new message keys exist in `en` and `zh`.

### When a checkpoint is due, and the stop rules (US-009)

Baseline, to locate the code: `nextStep(mission, phases, openQuestions)` in `mission-rules.ts`. Target:

```ts
export function nextStep(mission: MissionRecord, phases: readonly PhaseRecord[], openQuestions: number, checkpoints?: readonly CheckpointRecord[]): NextStep;
// NextStep gains { do: 'checkpoint'; number: number; phaseNumber: number }
```

A checkpoint is **settled** when its outcome is `clean` or `findings`. It **covers** a phase when its `phaseNumber` is that phase's number. With a review model, a checkpoint is **due** when the last phase is green, no settled checkpoint covers it, and one of these holds:

- the phase reported `plan_complete`;
- the last settled checkpoint has the outcome `findings`, unless the phase reported `blocked` without progress: the fix is reviewed after the first green phase;
- at least five green phases have a number above the last settled checkpoint's `phaseNumber` (above 0 without one).

The checks run in this order, and the first that holds decides:

1. The last phase or the last checkpoint has no outcome: `wait`.
2. The last phase is green with `plan_complete`, and the mission has no review model or a `clean` checkpoint covers the phase: `complete`.
3. The cap is reached: stop `budget`. So a finished plan whose review cannot be paid for stops, and does not complete.
4. No phase yet: phase 1.
5. The last phase failed twice: stop `phase_failed`.
6. The last three settled checkpoints all have the outcome `findings`: stop `review_rounds`.
7. A checkpoint is due: `checkpoint`, numbered one above the highest checkpoint.
8. The rest as today: `red_phases`, `no_progress`, the retry, `max_phases`, the pause for answers, the next phase.

Until US-011 claims checkpoints, `claimNext` treats the step `checkpoint` like `wait`.

A `failed` checkpoint is not a round. After a resume the next one is due for the same phase.

### Findings in the next phase's task (US-010, US-013)

`PhaseTaskInput` gains `findings: readonly CheckpointFinding[]`. US-010 lets the engine pass an empty list. US-013 lets it pass the findings of the last settled checkpoint while its outcome is `findings`, and an empty list otherwise. So every phase up to the next checkpoint gets them.

- Blockers and majors are listed under a line that says to resolve all of them before any other work of the plan, and to explain in the phase note when a finding is wrong.
- Minors follow under a line that calls them optional.
- Without findings the task is the same text as today, for a red phase too. With findings after a red phase, the line about the gates comes first and says to turn them green first instead of calling that the only task.
- Each finding is one quoted line through `agentLine` with 300 characters. At most 20 are listed, blockers first; one more line says how many are left out. When the task is still too long after `composePhaseTask` dropped every answer, findings are dropped too, from the end of that order.

### Preparing a checkpoint (US-011)

New `MissionCheckpointService` (`mission-checkpoint.service.ts`) with `advance(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome>`. `MissionAdvanceService.advance` calls it, instead of choosing a next step, while a `RUNNING` mission has a checkpoint without an outcome. `claimNext` passes `checkpoints(missionId)` to `nextStep` and claims the `number` and `phaseNumber` of its `checkpoint` step, as it claims a phase: under the lock, after the check of the creator's right, with an audit and an activity entry (`mission.checkpoint_claimed`).

A checkpoint without `headSha` is prepared, with one token from `mintReviewToken`:

1. Read the head of the mission branch and of the default branch, and compare them.
2. `aheadBy` 0: the checkpoint ends `clean` with the detail `nothing to review`.
3. Find the open pull request from the mission branch to the default branch, or create it. When the creation is refused, look once more; still none ends the checkpoint `failed` with `pull request refused`.
4. When the pull request's head is not yet the branch's head, store only `waitSince`, when it is null, and answer `waiting`. Ten minutes after `waitSince` this ends the checkpoint `failed` with `pull request does not follow the branch`.
5. Read the changed files, and the trees of the merge base, the default branch and the head. `changes` is `gateChanges({ files, capped, protectedUnchecked })` from `gate-changes.ts`, with `files` and `capped` from `listPullRequestFiles`. `violations` is `protectedDifferences({ mergeBase, defaultHead, head, patterns: mission.protectedPaths })` from `protected-compare.ts`. When a tree is truncated, `protectedUnchecked` is true, no path is compared and `violations` is empty.
6. Store `headSha`, `baseSha`, `prNumber`, `prUrl`, `changes`, `violations` and `preparedAt` in one update, and set `waitSince` to null.

A pass that dies before step 6 starts again and finds the pull request it opened. The title is `Mission <name>`. The body names the mission, the plan and the branch, and says that koda opened it, that its phases are not reviewed one by one, and that a person merges it.

### The review of a checkpoint (US-012)

A prepared checkpoint that is not `reviewed` needs its review job, with the task from `buildReviewTask` in `review-task.ts`, under the key `<checkpointId>:<reviewAttempt>`:

- No job yet: at the cap, the mission stops with `budget`. Otherwise dispatch an AGENT job on `headSha` with the agent `koda-job-review`, the mission's `reviewModel`, a time limit of 1800 seconds, the feature `mission-<name>` and the rest of the mission's budget as its cap. A `DuplicateMissionReviewError` means the job exists: use it. A `BudgetPausedException` pauses the mission as it does for a phase.
- The job is not terminal: nothing to do.
- A person cancelled the job (`cancelRequestedById` is set and `cancelReason` is not `MISSION_STOPPED_REASON`, as in `phase-ending.ts`): the checkpoint ends `failed` with `review cancelled`.
- The job completed and `readReviewVerdict(job.agentResult.output, checkpoint.changes)` from `review-verdict.ts` is not null: store the findings and `reviewed`.
- Anything else: attempt 2. After attempt 2 the checkpoint ends `failed` with `review unreadable` for a completed job, or `review job failed`.

### CI and the end of a checkpoint (US-013)

**CI.** A reviewed checkpoint reads `readCommitCi` for `headSha`, at most once in 60 seconds (`ciReadAt`):

- A pass that does not read CI because of the 60 seconds, and one that leaves the checkpoint waiting, answer `waiting`, so that `MissionTicker` keeps its count of failures.
- `green` and `red` settle `ciState`.
- `none` settles it only 30 minutes after `preparedAt`; until then the checkpoint waits.
- `pending` waits. The first read of CI stores `waitSince`; two hours after it, `pending` ends the checkpoint `failed` with `ci did not finish`. A slow review or a pause before the first read costs nothing of this time.

**End.** With `ciState` settled, koda adds its own findings to the review's: a `blocker` with source `protected` for each entry of `violations` (its text says to restore the default branch's version), and one `major` with source `ci` that names the failed checks. The checkpoint ends `findings` when any blocker or major exists, else `clean`. The outcome, the findings, `ciState` and `finishedAt` are one update.

### Endings and writes (US-011, US-012, US-013)

A `failed` checkpoint pauses the mission in the same transaction, with the reason `checkpoint_failed` and the checkpoint's detail. A resume starts a new checkpoint.

No transaction and no lock is open during a forge call or a dispatch: a pass reads, asks the forge, and only then writes. Every write takes the mission's lock and happens only while the mission is `RUNNING`. A mission that a person paused or stopped in the meantime is left as it is. Each end writes an audit entry (`system.mission.advance`) and the activity `mission.checkpoint_finished` with the number and the outcome. Other writes are `bookkeeping('fleet.mission-bookkeeping', ...)`.

A mission that stops leaves its open checkpoint without an outcome.

### The mission detail (US-013)

`MissionDetailDto` gains `checkpoints: MissionCheckpointDto[]` with every field of `CheckpointRecord` except `missionId`, `ciReadAt` and `waitSince`.

### Failure Handling

Applies to: US-011, US-012, US-013.

- A `RepoCheckException` with the reason `app_permissions_insufficient`, `app_not_installed` or `repo_not_found` ends the checkpoint `failed` with the detail `forge: <reason>`, because a retry cannot help. `getBranchHead` and `getTree` report a lost permission as `provider_error`, so there the next rule applies.
- Any other error of the forge leaves the checkpoint as it is and is thrown. `MissionTicker` tries again a minute later and stops the mission with `engine_failed` after five failures in a row, as it does today.

### CLI Behavior (US-014)

- `koda fleet mission start` gains the required option `--review-model <provider/model>` and sends it as `reviewModel`. A missing option is commander's error, exit code 1, like the other required options.
- `koda fleet mission show <id>` prints, after the phases, a section `Checkpoints` with one line per checkpoint: `  <number>  phase <phaseNumber>  <outcome or open>  review <done|attempt <n>>  CI <ciState or ->  <prUrl or ->`. Under it, indented, come the detail when there is one and each finding as `<severity> (<source>): <text>`.
- The header line of the plan becomes `Plan: <path>; model <model>; review model <reviewModel or none>`.
- Text of an agent or the forge passes `escapeControls`. Without checkpoints the section is not printed. `--json` prints the API's object unchanged. Results go to stdout, errors to stderr.

### Integration

Applies to: background.

- Read only: `MissionTicker`, `phaseEnding`, `agentLine`, `matchesProtected`, `FleetHttpClient.request`, `GitHubAppClient.getBranchHead`, `getTree` and `mintReviewToken`, `cancelForMissionStop` (it finds jobs by `missionId`, so it covers the review job).
- Pattern to follow: phases. `claimPhase`, `phaseJobId`, `DuplicatePhaseJobError` and `recoverClaim` show how a claim, its job and a crash between them are handled.

## Out of Scope

- Merging a pull request from koda, the repository setting for it, and the check of branch protection before a merge. That is slice 3.
- A web page for missions, and notifications about checkpoints. That is slice 4. Activity entries are written.
- Phases or reviews by external agents (`acp:` models), and missions on GitLab.
- Settings for the number of phases per checkpoint, the review time limit, the CI waiting times and the number of rounds. They are constants.
- Posting the review's findings as a comment on the pull request.
- Changing the review model of a running mission, and adding one to a mission created before this feature.
- Sending the minor findings of a clean checkpoint to the next phase. `show` lists them.
- Comparing file modes and submodules at protected paths on the forge. The runner's check in every phase covers them.
- Telling a pull request with merge conflicts apart from a repository without CI. GitHub runs no pull request workflow on a conflicted one, so its CI state is `none`, which `show` prints. Every phase merges the default branch first, so a conflict needs a change made after the last phase. Slice 3 must not merge on `none`.
- Checking the creator's right again between the claim of a checkpoint and its review job.
- A new placement misfit reason and its web texts, and hiding the requeue button for a review job on the web: the API refuses it.
- Detecting that two aliases of a runner's nax config name one model when `model` itself is an alias.
- A warning about a review job that waits because no runner reports `missionReview`: `koda fleet status` lists a job that waits too long.
- Mission cases in `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts`: the mission routes stay covered by `missions-routes.integration.spec.ts`.
- Editing `docs/guides/missions.md`, `docs/deployment/runner.md` and the changeset file: a person writes them on this branch after the run, no story does.

## Stories

Fourteen stories, one capability: together they put a reviewed pull request behind a mission. The count comes from the 15-criteria limit and from the split between four packages.

### US-001: The capability in the fleet protocol

Workdir: `packages/fleet-protocol`

No dependencies.

**No-test:** one optional field of a type; no code of this package runs with it.

Add `missionReview?: true` to `RunnerCapabilities`.

### US-002: The reviewer agent on the runner

Workdir: `apps/runner`

Depends on US-001.

Write the agent file for a review job, keep the repository's `.claude`, rules and instruction files away from it, and report the capability.

### US-003: The checkpoint table and the review model

Workdir: `apps/api`

No dependencies.

Add the table, the columns, the repository methods, and `reviewModel` from the start route to the approval. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the new field.

### US-004: Pull request calls

Workdir: `apps/api`

No dependencies.

Add `findOpenPullRequest`, `createPullRequest`, `compareCommits` and `listPullRequestFiles` to `GitHubAppClient`. US-011 calls them.

### US-005: Read the CI of a commit

Workdir: `apps/api`

Depends on US-004.

Add `readCommitCi` to `GitHubAppClient`. US-013 calls it.

### US-006: What can weaken a check

Workdir: `apps/api`

Depends on US-003, US-004.

Add `gateChanges` and `protectedDifferences`. US-011 calls them.

### US-007: The verdict and the reviewer's task

Workdir: `apps/api`

Depends on US-003.

Add `readReviewVerdict` and `buildReviewTask`. US-012 calls them.

### US-008: The review job

Workdir: `apps/api`

Depends on US-001, US-003.

Let a mission dispatch an AGENT job as its review, once per key, on a runner that has the reviewer.

### US-009: Checkpoint rules

Workdir: `apps/api`

Depends on US-003.

Extend `nextStep`. US-011 passes it the checkpoints.

### US-010: Findings in the phase task

Workdir: `apps/api`

Depends on US-003.

Extend `composePhaseTask`. US-013 passes it the findings.

### US-011: Claim and prepare a checkpoint

Workdir: `apps/api`

Depends on US-004, US-006, US-009.

The ticker claims a due checkpoint, opens the pull request, and stores what the review needs.

### US-012: Review a checkpoint

Workdir: `apps/api`

Depends on US-007, US-008, US-011.

Dispatch the review of a prepared checkpoint, read its verdict, and try once more when there is none. US-011's `mission-checkpoint.prepare.spec.ts` builds the service without the job collaborators this story adds: give it stubs for them, and keep every existing expectation.

### US-013: CI, the outcome and the mission detail

Workdir: `apps/api`

Depends on US-005, US-010, US-012.

End a reviewed checkpoint, pass its findings to the next phase, and show checkpoints in the mission detail. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the new fields. The specs that US-011 and US-012 created have no `readCommitCi` in their forge stubs: add one that answers `pending`, and keep every existing expectation.

### US-014: Checkpoints in the CLI

Workdir: `apps/cli`

Depends on US-003, US-013.

Add `--review-model` and the `Checkpoints` section. `apps/cli/src/generated/` is not in git: run `bun run generate:cli` at the repository root first, so that the client's types hold the new fields.

### Context Files

**US-001**
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities`; follow `missions`

**US-002**
- `apps/runner/src/executor/phase-job/phase-agent.ts` — the pattern for the agent file
- `apps/runner/src/executor/host-executor.ts` — `agentTaskOf` writes the phase agent; the profile options are set in `prepare`
- `apps/runner/src/executor/rule-override.ts` — `materializeRuleOverride`
- `apps/runner/src/capabilities/nax-probe.ts` — where `missions` is reported
- `apps/runner/test/unit/host-executor-job-profile.spec.ts` — how a job's profile is tested

**US-003**
- `apps/api/src/fleet/missions/domain/mission.domain.ts` — records and the repository interface
- `apps/api/src/fleet/missions/prisma-mission.repository.ts` — `claimPhase` and `finishPhase` are the pattern
- `apps/api/src/fleet/missions/mission-input.ts` — input rules
- `apps/api/src/fleet/missions/mission-start.command.ts` — the approval's input
- `apps/api/prisma/schema.prisma` — the mission models

**US-004**
- `apps/api/src/fleet/git-broker/github-app-client.ts` — existing calls and error mapping
- `apps/api/src/fleet/git-broker/github-app-client-compare.spec.ts` — how the client is tested

**US-005**
- `apps/api/src/fleet/git-broker/github-app-client.ts` — existing calls and error mapping
- `apps/api/src/fleet/git-broker/github-app-client.pull-requests.spec.ts` — created by US-004, the test pattern

**US-006**
- `apps/api/src/fleet/missions/protected-paths.ts` — `matchesProtected`
- `apps/api/src/fleet/git-broker/forge-tree.ts` — `ForgeTreeEntry`; `ForgeChangedFile` stands beside it
- `apps/api/src/fleet/missions/domain/mission.domain.ts` — `GateChange`

**US-007**
- `apps/api/src/fleet/missions/phase-report.ts` — `agentLine` and the fenced block
- `apps/api/src/fleet/missions/phase-task.ts` — how names are quoted as data
- `apps/api/src/fleet/missions/domain/mission.domain.ts` — `GateChange` and `CheckpointFinding`

**US-008**
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `dispatch` with `opts.phase`, and `requeueLocked`
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `createJob`, its unique violations and `hasPhaseJob`
- `apps/api/src/fleet/jobs/placement-rules.ts` — `capabilityMisfit` and `toPlacementJob`
- `apps/api/src/fleet/jobs/job-outcome.recorder.ts` — `isMissionPhase`
- `apps/api/src/fleet/common/capabilities-core.ts` — the capability parser

**US-009**
- `apps/api/src/fleet/missions/mission-rules.ts` — `nextStep`
- `apps/api/src/fleet/missions/mission-rules.spec.ts` — how the rules are tested
- `apps/api/src/fleet/missions/mission-advance.service.ts` — `claimNext` reads the step

**US-010**
- `apps/api/src/fleet/missions/phase-task.ts` — `composePhaseTask`
- `apps/api/src/fleet/missions/phase-task.spec.ts` — the exact texts of today
- `apps/api/src/fleet/missions/mission-advance.service.ts` — `taskFor` builds the input

**US-011**
- `apps/api/src/fleet/missions/mission-advance.service.ts` — the engine to extend
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — its harness
- `apps/api/src/fleet/missions/mission-plan.reader.ts` — a forge read from this module
- `apps/api/src/fleet/missions/gate-changes.ts` — created by US-006, called here
- `apps/api/src/fleet/missions/protected-compare.ts` — created by US-006, called here

**US-012**
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — created by US-011, extended here
- `apps/api/src/fleet/missions/mission-advance.service.ts` — dispatch and the budget pause of a phase
- `apps/api/src/fleet/missions/review-verdict.ts` — created by US-007, called here
- `apps/api/src/fleet/missions/review-task.ts` — created by US-007, called here
- `apps/api/test/integration/fleet/missions/mission-engine.integration.spec.ts` — the engine against PostgreSQL

**US-013**
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — created by US-011, extended here
- `apps/api/src/fleet/missions/mission-advance.service.ts` — `taskFor`
- `apps/api/src/fleet/missions/dto/mission.dto.ts` — the detail DTO
- `apps/api/src/fleet/missions/missions.service.ts` — `detail`
- `apps/api/test/integration/fleet/missions/mission-review.integration.spec.ts` — created by US-012, the test pattern

**US-014**
- `apps/cli/src/commands/fleet-mission.ts` — `registerStart`
- `apps/cli/src/commands/fleet-mission-view.ts` — `printMission`
- `apps/cli/src/commands/fleet-mission.spec.ts` — how the command is tested

### Creates

**US-002**
- `apps/runner/src/executor/agent-job/review-agent.ts` — the reviewer's name and file
- `apps/runner/src/executor/agent-job/review-agent.spec.ts` — its tests

**US-003**
- `apps/api/prisma/migrations/20270222090000_mission_checkpoints/migration.sql` — the table and the two columns

**US-004**
- `apps/api/src/fleet/git-broker/github-app-client.pull-requests.spec.ts` — tests of the four methods

**US-005**
- `apps/api/src/fleet/git-broker/github-app-client.commit-ci.spec.ts` — tests of `readCommitCi`

**US-006**
- `apps/api/src/fleet/missions/gate-changes.ts` — what can weaken a check
- `apps/api/src/fleet/missions/gate-changes.spec.ts` — its tests
- `apps/api/src/fleet/missions/protected-compare.ts` — protected files on the forge's copy
- `apps/api/src/fleet/missions/protected-compare.spec.ts` — its tests

**US-007**
- `apps/api/src/fleet/missions/review-verdict.ts` — the verdict parser
- `apps/api/src/fleet/missions/review-verdict.spec.ts` — its tests
- `apps/api/src/fleet/missions/review-task.ts` — the reviewer's task
- `apps/api/src/fleet/missions/review-task.spec.ts` — its tests

**US-008**
- `apps/api/src/fleet/jobs/fleet-jobs.mission-review.spec.ts` — requeue, outcome and placement of a review job
- `apps/api/test/integration/fleet/missions/mission-review-job.integration.spec.ts` — its dispatch, against PostgreSQL

**US-011**
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — the checkpoint engine
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — claiming and preparing

**US-012**
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — the review
- `apps/api/test/integration/fleet/missions/mission-review.integration.spec.ts` — the review through the ticker, against PostgreSQL

**US-013**
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — CI and the outcome
- `apps/api/test/integration/fleet/missions/mission-checkpoint.integration.spec.ts` — a whole checkpoint, against PostgreSQL

### Modifies

**US-003**
- `apps/api/src/fleet/missions/mission-start.command.spec.ts` — its `INPUT` is compared whole with the parsed input. It gains `reviewModel`; every other expectation stays.
- `apps/api/src/fleet/missions/missions.service.spec.ts` — the case "the approval shows the terms of the mission" compares the details with a closed object, `BODY` is the create input of every case, and the `seed` helper builds a full `MissionRecord`. The closed object and `BODY` gain a `reviewModel`, and `seed` gains `reviewModel: null`; every other expectation stays.
- `apps/api/src/fleet/missions/mission-rules.spec.ts` — its `mission` fixture is a full `MissionRecord`. It gains `reviewModel: null`, so every existing expectation stays.
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — its `mission` fixture is a full `MissionRecord`. It gains `reviewModel: null`, so every existing expectation stays.
- `apps/api/test/integration/fleet/missions/mission-repository.integration.spec.ts` — its `input` helper builds a `CreateMission`, which gains `reviewModel`; every existing expectation stays.
- `apps/api/test/integration/fleet/missions/mission-engine.integration.spec.ts` — its `create` helper posts to the route, which now requires `reviewModel`, and its cases expect missions that complete without a checkpoint. The helper sends a `reviewModel` that differs from `model` and then sets the mission's `reviewModel` to null in the database; every existing expectation stays.
- `apps/api/test/integration/fleet/missions/missions-routes.integration.spec.ts` — its request body has no `reviewModel`, which the route now requires. The body gains one that differs from `model`; every existing expectation stays.
- `openapi.json` — generated from the API; it gains `reviewModel`. Regenerated, never edited by hand.

**US-010**
- `apps/api/src/fleet/missions/phase-task.spec.ts` — its shared `input` is a full `PhaseTaskInput`. It gains `findings: []`; every existing text stays as it is, among them "Your only task is to make them green."

**US-011**
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — it builds `MissionAdvanceService` with seven positional arguments and a repository fake without checkpoints. The service takes one more collaborator and the fake answers an empty list; every existing expectation stays.

**US-013**
- `openapi.json` — generated from the API; it gains the checkpoint fields. Regenerated, never edited by hand.

**US-014**
- `apps/cli/src/commands/fleet-mission.spec.ts` — its `START` arguments have no `--review-model`, which is now required. The arguments gain it, and so does every exact create body, such as the one in "sends only the required terms and says it waits for an approval, and where", as `reviewModel`. The fixtures gain `reviewModel` and `checkpoints: []`, and an expected `Plan:` line gains the review model. Every other expectation stays.

### Seams

- S1 (US-006 to US-011): `MissionTicker.tick` stores what `gateChanges` and `protectedDifferences` make of the forge's answers.
- S2 (US-007 to US-012): `MissionTicker.tick` dispatches the text of `buildReviewTask` and stores what `readReviewVerdict` reads.
- S3 (US-008 to US-012): `MissionTicker.tick` dispatches the review with `missionReview`, once per key.
- S4 (US-009 to US-011): `MissionTicker.tick` claims the checkpoint that `nextStep` asks for.
- S5 (US-005 to US-013): `MissionTicker.tick` ends a checkpoint by what `readCommitCi` answers.
- S6 (US-010 to US-013): the phase after a checkpoint with findings gets them in its task.

## Acceptance Criteria

### US-001

1. [review] `packages/fleet-protocol/src/index.ts` interface `RunnerCapabilities` declares `missionReview?: true` with a comment that says an older runner omits it and gets no mission review.

### US-002

1. [unit] `writeReviewAgent(naxHome)` writes `<naxHome>/agents/koda-job-review.md` whose front matter names the agent `koda-job-review`.
2. [unit] The front matter written by `writeReviewAgent(naxHome)` lists exactly the tools `Read, Glob, Grep, Git`.
3. [unit] `writeReviewAgent(naxHome)` over an existing `koda-job-review.md` with other content leaves the runner's content in the file.
4. [unit] Starting an AGENT job whose agent name is `koda-job-review` through `HostExecutor` leaves `koda-job-review.md` in the nax home's `agents` folder before the nax process starts.
5. [unit] Preparing an AGENT job whose agent name is `koda-job-review` through `HostExecutor` writes a job profile with `resources.claudeCode` equal to `false`.
6. [unit] Preparing that job without a rule override writes a job profile whose `context.rules.overrideMode` is `replace` and whose `context.rules.overrideDir` is an empty folder of the job.
7. [unit] Preparing that job with a rule override whose `rulesMode` is `merge` writes a job profile whose `context.rules.overrideMode` is `replace`.
8. [unit] Preparing that job with a rule override of one rule writes that rule into the folder `context.rules.overrideDir` names.
9. [unit] Preparing an AGENT job whose agent name is `explore`, without a rule override, writes a job profile that has neither a `resources` nor a `context` key.
10. [unit] Preparing an AGENT job whose agent name is `koda-job-review` leaves no `AGENTS.md` in the checkout's root.
11. [unit] Preparing that job leaves no ignored `packages/a/claude.md` in the checkout.
12. [unit] Preparing an AGENT job whose agent name is `explore` keeps the checkout's `AGENTS.md`.
13. [unit] `NaxCapabilityProbe` reports `missionReview: true` when it reports `missions: true`.
14. [unit] `NaxCapabilityProbe` omits `missionReview` when it omits `missions`.

### US-003

1. [integration] `claimCheckpoint(missionId, 1, 5)` returns an open checkpoint with `number` 1 and `phaseNumber` 5.
2. [integration] A second `claimCheckpoint(missionId, 1, 5)` returns null.
3. [integration] `checkpoints(missionId)` returns the `findings` and `changes` that `updateCheckpoint` was given.
4. [integration] `updateCheckpoint` returns false for a checkpoint with an outcome.
5. [integration] `reviewJobId(key)` returns the id of the `FleetJob` whose `missionReviewKey` is `key`.
6. [integration] `reviewJobId(key)` returns null when no job has the key.
7. [unit] `normalizeMissionInput` returns the `reviewModel` it was given when that differs from `model`.
8. [unit] `normalizeMissionInput` throws `fleet.missions.input` with the reason `reviewModel` when `reviewModel` equals `model`.
9. [unit] `normalizeMissionInput` throws the reason `reviewModel` for `model` `openai/x` with `reviewModel` `openai/x[high]`.
10. [unit] `normalizeMissionInput` throws the reason `reviewModel` for the `reviewModel` `acp:codex/x`.
11. [unit] `normalizeMissionInput` throws the reason `reviewModel` for the `reviewModel` `fast`.
12. [unit] `MissionStartCommand.parse` returns `reviewModel` null for an input that has no `reviewModel`.
13. [integration] `POST /projects/:slug/fleet/missions` with a `reviewModel` answers 201 with that `reviewModel` in its data.
14. [integration] `POST /projects/:slug/fleet/missions` without `reviewModel` answers 400.
15. [integration] The input of the `fleet.mission.start` approval request opened by `POST /projects/:slug/fleet/missions` holds the `reviewModel`.

### US-004

1. [unit] `findOpenPullRequest` for owner `acme` and head `mission/demo` requests `state` `open`, `head` `acme:mission/demo` and the given `base`.
2. [unit] `findOpenPullRequest` returns the number, url and head commit of the pull request the forge answers.
3. [unit] `findOpenPullRequest` returns null when the only match has a head repository other than `owner/name`.
4. [unit] `createPullRequest` posts `draft: false` with the title, body, head and base it was given.
5. [unit] `createPullRequest` returns `{ kind: 'refused' }` for HTTP 422.
6. [unit] `createPullRequest` rejects with the `RepoCheckException` reason `app_permissions_insufficient` for HTTP 403.
7. [unit] `compareCommits` returns the merge base commit and `aheadBy` of the forge's answer.
8. [unit] `listPullRequestFiles` returns the files of two pages in order when the first page holds 100 files.
9. [unit] `listPullRequestFiles` returns `capped: true` after 30 full pages.
10. [unit] `listPullRequestFiles` makes no 31st request after 30 full pages.
11. [unit] `listPullRequestFiles` returns `patch: null` for a file without a patch.
12. [unit] `listPullRequestFiles` returns the old name of a renamed file as `previousPath`.

### US-005

1. [unit] `readCommitCi` returns `red` when one check run failed and another is still running.
2. [unit] `readCommitCi` returns the name of the failed check run in `failed`.
3. [unit] `readCommitCi` returns `red` when the only entry is a commit status `error`.
4. [unit] `readCommitCi` returns `red` for a completed check suite with the conclusion `startup_failure` and no check run.
5. [unit] `readCommitCi` returns `pending` when every check run succeeded and a check suite with one check run is not completed.
6. [unit] `readCommitCi` returns `pending` for a commit status `pending`.
7. [unit] `readCommitCi` returns `green` for completed check runs with the conclusions `success`, `neutral` and `skipped`.
8. [unit] `readCommitCi` returns `green` when a check run succeeded and the only open check suite has no check run.
9. [unit] `readCommitCi` returns `none` for a commit without check runs whose combined status says `pending` with an empty list of statuses.
10. [unit] `readCommitCi` returns `red` for a failed check run on the second page of check runs.
11. [unit] `readCommitCi` rejects with the `RepoCheckException` reason `provider_error` when the tenth page of check runs is full.

### US-006

1. [unit] `gateChanges` returns `deleted_test` for a removed `src/a.spec.ts`.
2. [unit] `gateChanges` returns `deleted_test` for `src/b.spec.ts` renamed to `src/b.ts`.
3. [unit] `gateChanges` returns `skipped_test` for a test file whose patch adds a line with `it.skip(`.
4. [unit] `gateChanges` returns no `skipped_test` when that line is only removed.
5. [unit] `gateChanges` returns `fewer_tests` for a test file whose patch removes two lines that start with `it(` and adds one.
6. [unit] `gateChanges` returns `check_config` for a modified `apps/web/package.json`.
7. [unit] `gateChanges` returns `check_config` for an added `.nax/rules/review.md`.
8. [unit] `gateChanges` returns `check_config` for a modified `.gitattributes`.
9. [unit] `gateChanges` returns `unreadable_diff` for a modified test file with `patch` null.
10. [unit] `gateChanges` with `protectedUnchecked` and `capped` true returns `protected_unchecked` as `C1` and `incomplete_list` as `C2`.
11. [unit] `gateChanges` returns 30 entries for 31 changed config files, the last of kind `more_changes`.
12. [unit] `gateChanges` lists a `deleted_test` before a `check_config` whose file comes first.
13. [unit] `protectedDifferences` returns a protected path whose blob on `head` differs from both the merge base and the default branch.
14. [unit] `protectedDifferences` returns nothing for a protected path whose blob on `head` equals the default branch's but not the merge base's.
15. [unit] `protectedDifferences` returns a protected path that exists on the merge base and the default branch and is missing on `head`.

**Out of scope:**
- Test files and skip markers of languages that the lists do not name. The reviewer reads the whole diff.

### US-007

1. [unit] `readReviewVerdict` returns null for an output without a fenced block.
2. [unit] `readReviewVerdict` returns null when an entry of `changes` has no ruling.
3. [unit] `readReviewVerdict` returns null for a finding with the severity `critical`.
4. [unit] `readReviewVerdict` returns an empty list for a verdict that rules every change `justified` and has no findings.
5. [unit] `readReviewVerdict` returns a `major` finding with the source `ruling` for a change ruled `weakening`.
6. [unit] `readReviewVerdict` returns that finding for an id ruled both `justified` and `weakening`.
7. [unit] `readReviewVerdict` ignores a ruling for an id that is not in `changes`.
8. [unit] `readReviewVerdict` returns a finding with a path as the text `<path>: <summary>`.
9. [unit] `readReviewVerdict` keeps a blocker that stands after 30 minor findings.
10. [unit] `buildReviewTask` names the range `<baseSha>...<headSha>` and the plan's path.
11. [unit] `buildReviewTask` asks for the same diff with the path `.nax`.
12. [unit] `buildReviewTask` with 30 changes whose paths have 4000 characters each returns a text shorter than `AGENT_TASK_MAX_LENGTH`.
13. [unit] `buildReviewTask` puts a path with a line break on one line.

### US-008

1. [integration] `FleetJobsService.dispatch` with `missionReview` stores the job with that `missionId` and `missionReviewKey`.
2. [integration] A second `FleetJobsService.dispatch` with the same `missionReview.key` rejects with `DuplicateMissionReviewError` after the first job ended.
3. [integration] A second `FleetJobsService.dispatch` with the same `missionReview.key` rejects with `DuplicateMissionReviewError` while the first job is live.
4. [integration] `sumCost(missionId)` includes the cost of a job dispatched with `missionReview`.
5. [unit] `FleetJobsService.dispatch` with `missionReview` and the command `RUN` rejects with `fleet.dispatchInput`.
6. [unit] `requeueLocked` rejects with the prefix `fleet.missionReviewRequeue` for a job that has a `missionReviewKey`.
7. [unit] `requeueLocked` of an AGENT job without a `missionReviewKey` does not reject with `fleet.missionReviewRequeue`.
8. [unit] `FleetJobOutcomeRecorder.onTerminal` records nothing in the outbox for a completed AGENT job with a `missionReviewKey`.
9. [unit] The `misfit` rule returns `missions` for an AGENT job with the agent `koda-job-review` on a runner that reports `agentsRun` without `missionReview`.
10. [unit] The `misfit` rule returns null for that job on an otherwise fitting runner that reports `missionReview`.
11. [unit] The `misfit` rule returns null for an AGENT job with the agent `explore` on an otherwise fitting runner without `missionReview`.
12. [unit] `parseCapabilitiesCore` keeps `missionReview: true` when `missions` and `agentsRun` are true.
13. [unit] `parseCapabilitiesCore` throws for `missionReview: true` without `missions`.
14. [unit] `fleet.missionReviewExists` and `fleet.missionReviewRequeue` have a 409 text in the `en` and the `zh` message files.

### US-009

1. [unit] `nextStep` returns `{ do: 'checkpoint', number: 1, phaseNumber: 5 }` after five green phases that report `done`, with a review model and no checkpoint.
2. [unit] `nextStep` returns phase 5 after four such green phases.
3. [unit] `nextStep` returns a checkpoint for a green first phase that reports `plan_complete`, with a review model.
4. [unit] `nextStep` returns `complete` for a green phase that reports `plan_complete` and is covered by a `clean` checkpoint.
5. [unit] `nextStep` returns `complete` for a green phase that reports `plan_complete` when the mission's `reviewModel` is null.
6. [unit] `nextStep` returns a stop with `budget` for a green `plan_complete` phase without a checkpoint when the cap is reached.
7. [unit] `nextStep` returns checkpoint 2 after one green phase that follows a checkpoint with the outcome `findings`.
8. [unit] `nextStep` returns the next phase when the phase after a checkpoint with `findings` is red.
9. [unit] `nextStep` returns a pause with `waiting_for_answers` when the green phase after a checkpoint with `findings` reports `blocked` without progress and a question is open.
10. [unit] `nextStep` returns a stop with `review_rounds` when the last three settled checkpoints have the outcome `findings`.
11. [unit] `nextStep` returns the next phase after two checkpoints with `findings`, one `clean` and one more with `findings` that covers the last phase.
12. [unit] `nextStep` returns a checkpoint with the next number for the same phase when the last checkpoint is `failed`.
13. [unit] `nextStep` returns the checkpoint when the fifth green phase is also the last allowed phase.
14. [unit] `nextStep` returns `wait` while the last checkpoint has no outcome.

### US-010

1. [unit] `composePhaseTask` lists a `major` finding under the line to resolve all of them before other work.
2. [unit] `composePhaseTask` lists a `minor` finding under the line that calls it optional.
3. [unit] `composePhaseTask` with only a `minor` finding has no line to resolve all of them before other work.
4. [unit] `composePhaseTask` with findings after a red phase names the red gates before the findings.
5. [unit] `composePhaseTask` with findings after a red phase does not hold the sentence "Your only task is to make them green."
6. [unit] `composePhaseTask` puts a finding with a line break on one quoted line.
7. [unit] `composePhaseTask` with 50 findings lists 20 of them and says that 30 are left out.
8. [unit] `composePhaseTask` keeps a blocker that stands after 20 minor findings.
9. [unit] `composePhaseTask` with 50 findings of 4000 characters and 60 protected patterns of 200 characters stays shorter than `AGENT_TASK_MAX_LENGTH`.

### US-011

1. [unit] `MissionTicker.tick` with a running mission whose fifth phase is green claims checkpoint 1.
2. [unit] A second `MissionTicker.tick` claims no other checkpoint while checkpoint 1 is open.
3. [unit] `MissionTicker.tick` stops the mission with `creator_lost_access` instead of claiming a checkpoint when the creator lost `fleet.mission.create`.
4. [unit] Claiming a checkpoint records the activity `mission.checkpoint_claimed`.
5. [unit] `MissionTicker.tick` with an unprepared checkpoint and no open pull request calls `createPullRequest` with the head `mission/<name>` and the repository's default branch as base.
6. [unit] `MissionTicker.tick` does not call `createPullRequest` when `findOpenPullRequest` answers a pull request.
7. [unit] `MissionTicker.tick` stores `headSha`, `baseSha`, `prNumber`, `prUrl`, `changes`, `violations` and `preparedAt` in one `updateCheckpoint` call.
8. [unit] `MissionTicker.tick` stores no `headSha` while the pull request's head differs from the branch's head.
9. [unit] `MissionTicker.tick` ends the checkpoint `failed` with `pull request does not follow the branch` ten minutes after `waitSince`.
10. [unit] `MissionTicker.tick` ends the checkpoint `clean` with the detail `nothing to review` when `compareCommits` answers `aheadBy` 0.
11. [unit] `MissionTicker.tick` ends the checkpoint `failed` with `pull request refused` when the creation is refused and no open pull request is found after it.
12. [unit] A checkpoint that ends `failed` leaves the mission `PAUSED` with the reason `checkpoint_failed` and the checkpoint's detail.
13. [unit] `MissionTicker.tick` stores a `protected_unchecked` change when the forge marks a tree as truncated.
14. [unit] `MissionTicker.tick` leaves the checkpoint open when a forge call rejects with `provider_unreachable`.
15. [unit] A mission that is paused while the forge answers keeps its checkpoint without a `headSha`.

### US-012

1. [integration] `MissionTicker.tick` with a prepared checkpoint dispatches an AGENT job with the agent `koda-job-review`, the mission's `reviewModel`, the ref `headSha` and the key `<checkpointId>:1`.
2. [integration] A second `MissionTicker.tick` while that job is live dispatches no other job.
3. [unit] The task of the dispatched review is what `buildReviewTask` returns for the mission's plan and the checkpoint's `baseSha`, `headSha` and `changes`.
4. [unit] `MissionTicker.tick` stores the findings of a readable verdict and `reviewed` true.
5. [unit] `MissionTicker.tick` stops the mission with `budget` instead of dispatching the review when the cap is reached.
6. [unit] `MissionTicker.tick` pauses the mission when the review's dispatch rejects with `BudgetPausedException`.
7. [unit] `MissionTicker.tick` stores the existing job as `reviewJobId` when the dispatch rejects with `DuplicateMissionReviewError`.
8. [unit] `MissionTicker.tick` dispatches the key `<checkpointId>:2` after a completed review job whose verdict is unreadable.
9. [unit] `MissionTicker.tick` dispatches the key `<checkpointId>:2` after a failed review job.
10. [unit] `MissionTicker.tick` ends the checkpoint `failed` with `review unreadable` when the second completed review job has an unreadable verdict.
11. [unit] `MissionTicker.tick` ends the checkpoint `failed` with `review job failed` when the second review job failed.
12. [unit] `MissionTicker.tick` ends the checkpoint `failed` with `review cancelled` when a person cancelled the review job.
13. [unit] `MissionTicker.tick` stores no verdict for a mission that is paused when the review job ends.
14. [unit] `MissionTicker.tick` stores the verdict of that job after the mission is resumed.

### US-013

1. [unit] `MissionTicker.tick` calls `readCommitCi` once within 60 seconds for a reviewed checkpoint whose CI is `pending`.
2. [unit] `MissionTicker.tick` leaves the checkpoint open when CI is `none` 29 minutes after `preparedAt`.
3. [unit] `MissionTicker.tick` ends the checkpoint `clean` with `ciState` `none` when CI is `none` 30 minutes after `preparedAt`.
4. [unit] `MissionTicker.tick` ends the checkpoint `failed` with `ci did not finish` when CI is `pending` two hours after the first read.
5. [unit] `MissionTicker.tick` leaves the checkpoint open when the first read of CI answers `pending` three hours after `createdAt`.
6. [unit] `MissionTicker.tick` ends the checkpoint `clean` when CI is `green` and the only finding is a `minor`.
7. [unit] `MissionTicker.tick` ends the checkpoint `findings` with a `major` of source `ci` that names the failed check when CI is `red`.
8. [unit] `MissionTicker.tick` ends the checkpoint `findings` with a `blocker` of source `protected` for an entry of `violations`.
9. [unit] The end of a checkpoint records the activity `mission.checkpoint_finished` with its outcome.
10. [unit] `MissionTicker.tick` ends the checkpoint `failed` with `forge: app_permissions_insufficient` when `readCommitCi` rejects with that reason.
11. [unit] A mission that is stopped while `readCommitCi` answers keeps its checkpoint without an outcome.
12. [integration] The task of the phase that `MissionTicker.tick` dispatches after a checkpoint with a `major` finding holds that finding's text.
13. [integration] `MissionTicker.tick` completes a mission with `plan_complete` after its last phase reported it and the checkpoint ended `clean`.
14. [integration] `GET /projects/:slug/fleet/missions/:id` answers the mission's checkpoints with their findings.

### US-014

1. [cli] `koda fleet mission start` with `--review-model openai/y` sends `reviewModel` `openai/y` in the create request.
2. [cli] `koda fleet mission start` without `--review-model` sends no request.
3. [cli] `koda fleet mission show` prints `Checkpoints` with the number, phase, outcome, CI state and pull request url of a finished checkpoint.
4. [cli] `koda fleet mission show` prints `open` for a checkpoint without an outcome.
5. [cli] `koda fleet mission show` prints `attempt 2` for a checkpoint that is not reviewed and whose `reviewAttempt` is 2.
6. [cli] `koda fleet mission show` prints a finding as `major (review): <text>` under its checkpoint.
7. [cli] `koda fleet mission show` prints the detail of a `failed` checkpoint.
8. [cli] `koda fleet mission show` prints a finding with an escape character without that character.
9. [cli] `koda fleet mission show` prints no `Checkpoints` line for a mission without checkpoints.
10. [cli] `koda fleet mission show` prints `review model none` for a mission whose `reviewModel` is null.
11. [cli] `koda fleet mission show --json` prints the `checkpoints` of the API's answer unchanged.
