# SPEC: Missions, koda merges a clean checkpoint

## Summary

A mission's checkpoint opens a pull request, has another model review it and reads its CI. Today a person then merges it. This feature lets koda merge the pull request itself, for a repository where a person has switched that on. koda merges exactly the commit that was reviewed and that has green CI, and only while the default branch is protected and no protected path has changed. When koda may not merge, the checkpoint stays clean, says why, and the mission goes on while the pull request grows.

## Motivation

A mission exists to build a plan without waiting for a person. While only a person can merge, the pull request of a long plan grows until it is too large to read, and every later phase stacks on unmerged work. Slice 2 produced what a safe merge needs: a review by a second model and the CI state, both for one named commit.

## Design

### Background

Applies to: background.

Approved design: `docs/superpowers/specs/2026-12-27-missions-design.md`, sections 5, 6 and 7. This spec is self-contained and is slice 3 of that design. Slices 1 and 2 are on `main` in `apps/api/src/fleet/missions/`.

The engine is `MissionTicker` (every 5 seconds) calling `MissionAdvanceService.advance(missionId, now)`, which hands an open checkpoint to `MissionCheckpointService.advance`. A pass reads, asks the forge, and only then writes. Every write holds the mission's row lock. No transaction or lock is open during a forge call.

After a merge nothing special happens in the runner: each phase starts from the pushed mission branch with the default branch merged in, and is cut from the default branch when the forge deleted the mission branch after the merge.

### Who allows a merge (US-002, US-003, US-005)

Two things must both be true:

- **The repository's setting** `missionMerge`, off by default. It is read again for every merge, so switching it off stops merges at once.
- **The mission's term** `mergeAllowed`, copied from the setting when the mission is created and shown in the approval. It never changes afterwards, so switching the setting on affects only missions started later.

### The merge call (US-001)

New method of `GitHubAppClient`:

```ts
mergePullRequest(token: string, owner: string, name: string, number: number, input: { sha: string; title: string }):
  Promise<{ kind: 'merged'; sha: string } | { kind: 'refused'; message: string | null } | { kind: 'head_moved' }>;
```

- It sends `PUT /repos/{owner}/{name}/pulls/{number}/merge` with the body `{ sha, merge_method: 'merge', commit_title: title }`. The forge refuses when the pull request's head is not `sha`.
- HTTP 200 with `merged: true` and a text `sha` is `merged`; `sha` is the merge commit.
- HTTP 405 and 422 are `refused`, with the `message` of the forge's answer, or null when it is no text.
- HTTP 409 is `head_moved`.
- HTTP 403 throws `RepoCheckException` `app_permissions_insufficient`, 404 throws `repo_not_found`, and every other answer throws `provider_error`, as the neighbouring calls do.

### The repository setting (US-002)

It follows `fixAllowUnprotected` in every layer: column, repository write, service method, route command, DTO field, audit.

- Column `FleetRepo.missionMerge Boolean @default(false)`; `FleetRepoRecord.missionMerge?: boolean`, absent means false; `FleetRepoDto.missionMerge: boolean`.
- Route `PATCH /fleet/repos/:id/mission-merge` with the body `{ enabled: boolean }` (`UpdateMissionMergeDto`). It answers 200 with the `FleetRepoDto`.
- Permission key `fleet.repo.mission.merge`, scope `global`, risk `critical`. So an agent's request always waits for a person's approval, and no policy can lower that.
- Route variant `missionMerge: 'rest:fleet-repos.mission-merge'`, run by `FleetReposService.configureMissionMerge(principal, id, dto)`.
- Switching on is refused with 422 `fleet.missionMerge` and the reason `github app required` for a repository that is not on GitHub or has no installation. Switching off is never refused.
- The write and its audit entry share one transaction. The summary is `mission merge allowed` or `mission merge disallowed`.
- `FleetReposService.findMissionRepo(id)` returns the fields of `findReviewRepo` plus `missionMerge: boolean` and `projectDeleted: boolean`, the latter as `findFlowRepo` answers it: the repositories of a soft-deleted project stay in the table.

### Mission and checkpoint data (US-003)

- `FleetMission.mergeAllowed Boolean @default(false)`; `MissionRecord.mergeAllowed: boolean`; `CreateMission` includes it; `MissionDto` shows it.
- `FleetMissionCheckpoint.mergeOutcome String?` (`merged` or `blocked`; null when koda had nothing to merge or may not merge) and `mergeSha String?` (the merge commit). `CheckpointRecord` gains `mergeOutcome: 'merged' | 'blocked' | null` and `mergeSha: string | null`; `MissionCheckpointDto` shows both. For `blocked`, the existing `detail` holds the reason.
- `MissionsService` sets `mergeAllowed` from the repository row that it reads under its lock when it inserts the mission. A caller cannot send it.
- `MissionStartInput` gains `kodaMayMerge: boolean`, filled from `mergeAllowed`. `MissionStartCommand.parse` reads an input without the field as false, so that a request opened before the upgrade can still be approved, and refuses a value that is no boolean.
- The body (`pullRequestBody` in `mission-checkpoint.service.ts`) of a pull request that koda opens for a mission with `mergeAllowed` ends with the sentence `koda merges it after a clean checkpoint with green CI.` instead of `A person merges it.` Without `mergeAllowed` the body stays as it is.

### The merge decision (US-004)

A pure module `apps/api/src/fleet/missions/merge-rules.ts`:

```ts
export interface MergeFacts {
  checkpoint: Pick<CheckpointRecord, 'headSha' | 'changes'>;
  pullRequest: { state: string; merged: boolean; draft: boolean; headSha: string | null; mergeSha: string | null } | null;
  /** True when the open pull request from the mission branch to the default branch is still this one. */
  targetsDefault: boolean;
  settingOn: boolean;
  treesTruncated: boolean;
  violations: readonly string[];
  ci: 'none' | 'pending' | 'green' | 'red';
  /** Null when the forge could not say. */
  defaultProtected: boolean | null;
}
export type MergeDecision =
  | { kind: 'merged'; sha: string | null }
  | { kind: 'blocked'; reason: string }
  | { kind: 'retry'; reason: string }
  | { kind: 'ready' };
export function mergeDecision(facts: MergeFacts): MergeDecision;
```

The rules are checked in this order, and the first that holds decides:

1. No pull request: blocked, `pull request not found`.
2. Merged with the checkpoint's `headSha`: `merged`, with the pull request's `mergeSha`. This also recognises a merge whose answer koda never received, and one that a person made.
3. Merged with another head: blocked, `pull request merged at another commit`.
4. Not `open`: blocked, `pull request closed`.
5. The head is not `headSha`: blocked, `the branch moved after the review`.
6. `targetsDefault` is false: blocked, `the pull request no longer targets the default branch`.
7. A draft: blocked, `the pull request is a draft`. A person can hold a merge this way.
8. `settingOn` is false: blocked, `merging is off for this repository`.
9. `changes` holds a `protected_unchecked` or `incomplete_list` entry: blocked, `the changes could not be listed completely`.
10. `treesTruncated`: blocked, `protected paths could not be compared`.
11. `violations` is not empty: blocked, `protected path differs: <first path>`.
12. `ci` is `red` or `none`: blocked, `CI is not green for the reviewed commit`.
13. `defaultProtected` is false: blocked, `the default branch is not protected`.
14. `ci` is `pending`: retry, `CI is still running`.
15. `defaultProtected` is null: retry, `branch protection could not be read`.
16. Otherwise `ready`.

### The merge attempt (US-005)

New `MissionMergeService` (`mission-merge.service.ts`):

```ts
export type MergeAttempt = Exclude<MergeDecision, { kind: 'ready' }> | { kind: 'held' };
attempt(mission: MissionRecord, checkpoint: CheckpointRecord): Promise<MergeAttempt>;
```

Its constructor takes `(missions: IMissionRepository, repos: FleetReposService, github: GitHubAppClient)`, the first through `MISSION_REPOSITORY`. It writes nothing, and opens no transaction and takes no lock. `mergeDecision`, `protectedDifferences`, `agentLine` and the existing methods of `GitHubAppClient` are used as they are. The order:

1. Read the repository with `findMissionRepo`. Without one, or without an installation, the attempt is blocked with `forge: repo_not_found`. With `projectDeleted` it is blocked with `the project was deleted`.
2. Mint one token with `mintReviewToken` and read `getPullRequest`; a missing head is null. When the pull request is merged at `headSha`, the answer is `merged` at once, without another forge call, so that no later failure hides a merge that happened. Otherwise gather the other facts: `findOpenPullRequest` from the mission branch to the default branch, whose number must be the checkpoint's `prNumber`; the head of the default branch; `compareCommits` of that head with `headSha`; the trees of the merge base, the default head and `headSha`; `readCommitCi` for `headSha`; `isBranchProtected` for the default branch, whose `RepoCheckException` becomes null. `violations` comes from `protectedDifferences` with the mission's `protectedPaths`.
3. Ask `mergeDecision`. Anything but `ready` is the answer.
4. Read the mission, the repository and `findOpenPullRequest` once more. When the mission is not `RUNNING`, the answer is `held`. Then the first that holds blocks it: the project was deleted (`the project was deleted`), the setting is off (`merging is off for this repository`), the open pull request has another number (`the pull request no longer targets the default branch`), or its head is not `headSha` (`the branch moved after the review`). The merge call names the commit but not the target branch, so the target is read last. When no open pull request is found any more, `getPullRequest` is read once more: merged at `headSha` is `merged`, because a person was faster; anything else is blocked with `the pull request no longer targets the default branch`.
5. Mint a token with `mintMergeToken` (contents and pull requests write, metadata read; new) and call `mergePullRequest` with `headSha` and the title `Merge mission <name>, checkpoint <number> (#<prNumber>)`. The token never leaves the API.
6. `merged` is the answer with its commit. `head_moved` is blocked with `the branch moved after the review`. `refused` is a retry with `GitHub refused the merge: <message>`, the message through `agentLine` with 200 characters, or `GitHub refused the merge` without one.

A `RepoCheckException` with the reason `app_permissions_insufficient`, `app_not_installed` or `repo_not_found`, from any step, is blocked with `forge: <reason>`. Any other error is thrown.

What changes after these last reads cannot recall the merge call: a pause, a stop, the setting going off or another target branch after step 4, and a CI run or a branch protection that changes after step 2.

### The merge step of a checkpoint (US-006)

Today `conclude` ends a checkpoint as soon as its CI is settled. Target, for a mission with `mergeAllowed` and a checkpoint without a blocker or major finding:

- `ciState` `none`: the checkpoint ends `clean` with `mergeOutcome` `blocked` and the detail `no CI for the reviewed commit`. GitHub also runs no pull request workflow for a pull request with conflicts, so `none` never leads to a merge.
- `ciState` `green`: one update stores `ciState` and the findings, and sets `ciReadAt` and `waitSince` to null. The checkpoint stays open. An open checkpoint with a `ciState` is in the **merge step**.

Every other checkpoint ends as today, with `mergeOutcome` null.

`MissionCheckpointService` takes a ninth constructor parameter, `merger: MissionMergeService`, after `jobs`. `attempt` is called outside every transaction and lock, like every forge call today, and every write takes the mission's row lock. `MissionTicker`, `nextStep` and `MissionAdvanceService` do not change.

Three guards of today's code are written for a checkpoint whose CI is not settled, and need a branch for the merge step:

- `finish` looks at `ciState` before it reads CI: in the merge step it goes to the attempt instead.
- `stageOptions` stays as it is for a snapshot whose `ciState` is null: it demands `reviewed` true and `ciState` null, also for the update that enters the merge step. Only for a snapshot that is already in the merge step it demands `reviewed` true alone; with the old demand no end would match the row, and a merge would never be recorded. So a delayed CI pass cannot end a checkpoint in the merge step. The `startWait` of the CI path also demands that `ciState` is null, so that such a pass cannot start the retry's ten minutes; the retry's own `startWait` does not.
- `end` returns early for a mission that is not `RUNNING`. A `merged` end skips that check.

In the merge step each pass first claims the attempt through `ciReadAt`, as a read of CI is claimed: under the lock, only while the mission is `RUNNING`, at most once in 60 seconds. A pass without the claim answers `waiting`. Then it calls `MissionMergeService.attempt`:

| Attempt | What happens |
|---|---|
| `merged` | the checkpoint ends `clean`, `mergeOutcome` `merged`, `mergeSha` set, `detail` null |
| `blocked` | the checkpoint ends `clean`, `mergeOutcome` `blocked`, `detail` is the reason |
| `retry` | the first one stores `waitSince`; ten minutes after it the checkpoint ends as `blocked` with this reason; until then the answer is `waiting` |
| `held` | nothing is written; the answer is `waiting` |

The ten minutes are wall time and include a pause. A mission that is resumed later still gets one attempt before the checkpoint ends as `blocked`.

- A `merged` end is written whatever state the mission is in, because the default branch has changed. The mission's state stays as it is. Every other write needs a `RUNNING` mission, as today.
- A `merged` end also records the activity `mission.merged` with the payload `{ missionId, checkpoint, prNumber, mergeSha }`, and an audit entry `system.mission.advance` with the summary `checkpoint <number> merged as <mergeSha>`, or `checkpoint <number> merged` when `mergeSha` is null.
- The payload of `mission.checkpoint_finished` gains `merge`, the `mergeOutcome`.
- `nextStep` does not change: a `clean` checkpoint lets the mission go on or complete, merged or not.

### Failure Handling

Applies to: US-006.

- An error that `attempt` throws leaves the checkpoint in the merge step. `MissionTicker` tries again a minute later and stops the mission with `engine_failed` after five failures in a row, as it does today.
- When the forge merged but its answer was lost, the next attempt finds the pull request merged at `headSha` and records it. koda does not merge twice.

### The switch on the web (US-007)

- `components/fleet/RepoMissionMerge.vue` mirrors `RepoFixUnprotected.vue`: a switch with a visible label, a hint opened on demand, a notice when an approval is pending, and the API's error text.
- `useFleetRepos` gains `setMissionMerge(id, { enabled })`, which patches `/fleet/repos/:id/mission-merge` and answers `pending` or `saved` like `setFixUnprotected`.
- `FleetRepo` gains `missionMerge?: boolean`; absent means off.
- The switch stands after `FleetRepoFixUnprotected` on `pages/admin/fleet/repos.vue` and `pages/[project]/repos.vue`, only for a GitHub repository with an installation. On the project page it needs the global key `fleet.repo.mission.merge`, and that key alone also opens the automation section of such a repository.
- Texts are `fleet.repos.missionMerge.label`, `.hint` and `.pending` in `en.json` and `zh.json`. The hint says that koda then merges reviewed mission pull requests without a person, that a merge starts everything the repository runs on its default branch, such as a deploy, and that running missions are not affected by switching it on.

### CLI Behavior (US-008)

- `koda fleet mission show <id>` prints the header line `Merge: koda merges clean checkpoints with green CI` after the `Plan:` line when `mergeAllowed` is true, and no such line otherwise.
- Under a checkpoint with `mergeOutcome` `merged` it prints `      merged as <first 12 characters of mergeSha>`, or `      merged` without a `mergeSha`.
- Under one with `blocked` it prints `      not merged: <detail>` in place of the plain detail line.
- Text of the forge passes `escapeControls`. `--json` prints the API's object unchanged. Results go to stdout, errors to stderr, and the exit codes stay as they are.

### Integration

Applies to: background.

Symbols this feature changes. The baseline is stated only to locate the code; it is never the shape to implement.

- **`MissionCheckpointService`** — `apps/api/src/fleet/missions/mission-checkpoint.service.ts`. Baseline: eight constructor parameters, the last is `jobs: FleetJobsService`. Target: a ninth, `merger: MissionMergeService`.
- **`missionStartInput`** — `apps/api/src/fleet/missions/mission-start.command.ts`. Target: the same parameters, and a result with `kodaMayMerge`.

Read only: `MissionTicker`, `nextStep`, `protectedDifferences`, `agentLine`, `GitHubAppClient.getPullRequest`, `findOpenPullRequest`, `getBranchHead`, `compareCommits`, `getTree`, `readCommitCi`, `isBranchProtected` and `mintReviewToken`.

## Out of Scope

- Merging on GitLab. Missions are GitHub only.
- Squash and rebase merges, merge queues, and updating the pull request's branch before a merge. koda makes a merge commit, and a repository that forbids merge commits is reported as blocked.
- Deleting the mission branch after a merge. The repository's own GitHub setting decides that.
- Reverting a merge, and watching the CI of the default branch after a merge.
- Changing `mergeAllowed` of an existing mission, and a start option for it.
- Notifications about a merge or a blocked merge, and a web page for missions. Slice 4 brings both. Activity entries are written.
- A CLI command for the repository setting.
- Checking the creator's right again between the claim of a checkpoint and its merge.
- Recording a merge whose answer was lost, or whose write failed, when the mission is stopped (by a person or with `engine_failed`) before a later attempt.
- Two API processes that both work on one merge step because an attempt took longer than 60 seconds. The one that ends the checkpoint first decides what is recorded.
- Telling a GitHub rate limit (also HTTP 403) apart from a missing permission. The neighbouring calls do not either.
- Comparing file modes and submodules at protected paths on the forge. The runner's check in every phase covers them.
- Settings for the merge step's times. The 60 seconds and the ten minutes are constants.
- Route cases in `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts`: the new route is covered by its integration spec, like the fix-unprotected route.
- Editing `docs/guides/missions.md`, `docs/deployment/runner.md` and the changeset file: a person writes them on this branch after the run, no story does.

## Stories

Eight stories, one capability: together they let a mission land its own reviewed work. The count comes from the 15-criteria limit and from the split between three packages.

### US-001: The merge call

Workdir: `apps/api`

No dependencies.

Add `mergePullRequest` to `GitHubAppClient`. US-005 calls it.

### US-002: The repository setting

Workdir: `apps/api`

No dependencies.

Add the column, the permission key, the route and `findMissionRepo`. Regenerate the role matrix snapshot the way `role-matrix.spec.ts` describes. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the route and the field.

### US-003: The merge term and the checkpoint fields

Workdir: `apps/api`

Depends on US-002.

Add `mergeAllowed` to the mission, `kodaMayMerge` to the approval, the two merge fields to the checkpoint, and the sentence in the pull request's body. The models are in `apps/api/prisma/schema.prisma`. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the new fields.

### US-004: The merge rules

Workdir: `apps/api`

Depends on US-003.

Add `mergeDecision`. US-005 calls it.

### US-005: The merge attempt

Workdir: `apps/api`

Depends on US-001, US-002, US-004.

Add `MissionMergeService` and register it in `MissionsModule`. US-006 calls it.

### US-006: The merge step in the engine

Workdir: `apps/api`

Depends on US-003, US-005.

Let a clean checkpoint with green CI go through the merge step before it ends.

### US-007: The switch on the web

Workdir: `apps/web`

Depends on US-002.

Add the switch to the two repository pages.

### US-008: Merges in the CLI

Workdir: `apps/cli`

Depends on US-003.

Show the merge term and each checkpoint's merge in `mission show`. `apps/cli/src/generated/` is not in git: run `bun run generate:cli` at the repository root first, so that the client's types hold the new fields.

### Context Files

**US-001**
- `apps/api/src/fleet/git-broker/github-app-client.ts` — `createPullRequest` and `putFile` are the pattern
- `apps/api/src/fleet/git-broker/github-app-client.pull-requests.spec.ts` — how the client is tested

**US-002**
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — `configureFixUnprotected` and `findFlowRepo` are the pattern
- `apps/api/src/fleet/repos/fleet-repo-route.commands.ts` — the `fixUnprotected` variant
- `apps/api/src/fleet/repos/fleet-repos.controller.ts` — the fix-unprotected route
- `apps/api/src/permissions/catalog.ts` — `NEW_KEY_SCOPES` and `classifyRisk`
- `apps/api/test/integration/fleet/fleet-repo-fix-unprotected-route.integration.spec.ts` — how such a route is tested

**US-003**
- `apps/api/src/fleet/missions/domain/mission.domain.ts` — the records
- `apps/api/src/fleet/missions/mission-start.command.ts` — the approval's input; `reviewModel` is the pattern
- `apps/api/src/fleet/missions/missions.service.ts` — `insert` reads the repository under its lock
- `apps/api/src/fleet/missions/dto/mission.dto.ts` — the DTOs
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — `pullRequestBody`

**US-004**
- `apps/api/src/fleet/missions/mission-rules.ts` — how ordered rules are written here
- `apps/api/src/fleet/missions/domain/mission.domain.ts` — `CheckpointRecord` and `GateChange`

**US-005**
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — `prepare` gathers the same facts
- `apps/api/src/fleet/missions/merge-rules.ts` — created by US-004, called here
- `apps/api/src/fleet/git-broker/github-app-client.ts` — the forge calls
- `apps/api/src/fleet/missions/protected-compare.ts` — `protectedDifferences`
- `apps/api/src/fleet/missions/missions.module.ts` — where providers are registered

**US-006**
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — `finish`, `conclude`, `claimCiRead`, `end` and `stageOptions`
- `apps/api/src/fleet/missions/mission-merge.service.ts` — created by US-005, called here
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — the harness to follow
- `apps/api/test/integration/fleet/missions/mission-checkpoint.integration.spec.ts` — a whole checkpoint against PostgreSQL

**US-007**
- `apps/web/components/fleet/RepoFixUnprotected.vue` — the component to mirror
- `apps/web/composables/useFleetRepos.ts` — `setFixUnprotected`
- `apps/web/tests/components/repo-fix-unprotected.spec.ts` — how it is tested
- `apps/web/pages/[project]/repos.vue` — `canFix` and the automation section
- `apps/web/pages/admin/fleet/repos.vue` — the row's switches

**US-008**
- `apps/cli/src/commands/fleet-mission-view.ts` — `headerLines` and `checkpointLines`
- `apps/cli/src/commands/fleet-mission.spec.ts` — how the command is tested

### Creates

**US-001**
- `apps/api/src/fleet/git-broker/github-app-client.merge.spec.ts` — tests of `mergePullRequest`

**US-002**
- `apps/api/prisma/migrations/20270223090000_fleet_repo_mission_merge/migration.sql` — the column
- `apps/api/src/fleet/repos/dto/update-mission-merge.dto.ts` — the body
- `apps/api/src/fleet/repos/mission-merge.exception.ts` — the 422
- `apps/api/src/fleet/repos/fleet-repos.mission-merge.spec.ts` — tests of the service methods
- `apps/api/test/integration/fleet/fleet-repo-mission-merge-route.integration.spec.ts` — the route against PostgreSQL

**US-003**
- `apps/api/prisma/migrations/20270224090000_mission_merge/migration.sql` — the three columns

**US-004**
- `apps/api/src/fleet/missions/merge-rules.ts` — the decision
- `apps/api/src/fleet/missions/merge-rules.spec.ts` — its tests

**US-005**
- `apps/api/src/fleet/missions/mission-merge.service.ts` — the attempt
- `apps/api/src/fleet/missions/mission-merge.service.spec.ts` — its tests

**US-006**
- `apps/api/src/fleet/missions/mission-checkpoint.merge.spec.ts` — the merge step
- `apps/api/test/integration/fleet/missions/mission-merge.integration.spec.ts` — a merged checkpoint through the ticker, against PostgreSQL

**US-007**
- `apps/web/components/fleet/RepoMissionMerge.vue` — the switch
- `apps/web/tests/components/repo-mission-merge.spec.ts` — its tests

### Modifies

**US-002**
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — it lists every key for every role. It gains `fleet.repo.mission.merge` with the grants the roles' patterns give; no other cell changes.
- `apps/api/src/permissions/role-matrix.spec.ts` — it expects 297 cells in each row. The number becomes 298.
- `apps/api/src/permissions/catalog.spec.ts` — it repeats the scope and risk of every added key, and "AC-9: only designated critical keys are floored at human" compares a closed set. All three gain `fleet.repo.mission.merge` (`global`, `critical`); every other expectation stays.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — it lists the gated operations and expects 181 of them. The list gains the PATCH operation of the new mission-merge route and the number becomes 182, also in the case's name.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it expects exactly 181 gated routes. The number becomes 182, also in the case's name and in the comment above it.
- `apps/api/src/fleet/repos/fleet-repo-route.commands.spec.ts` — "AC-12: registers the twelve matching variants" expects 12. It becomes thirteen, and `cases` and `invalidFor` gain the `missionMerge` variant.
- `openapi.json` — generated from the API; it gains the route and `missionMerge`. Regenerated, never edited by hand.

**US-003**
- `apps/api/src/fleet/missions/mission-start.command.spec.ts` — `INPUT` is compared whole with the parsed input. It gains `kodaMayMerge: false`; every other expectation stays.
- `apps/api/src/fleet/missions/missions.service.spec.ts` — "the approval shows the terms of the mission" compares a closed object, which gains `kodaMayMerge: false`. The `seed` helper builds a full `MissionRecord`, which gains `mergeAllowed: false`. Every other expectation stays.
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — its fixture is a full `MissionRecord`. It gains `mergeAllowed: false`; every expectation stays.
- `apps/api/src/fleet/missions/mission-rules.spec.ts` — its fixtures are a full `MissionRecord` and a full `CheckpointRecord`. They gain `mergeAllowed: false`, `mergeOutcome: null` and `mergeSha: null`; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — its mission and checkpoint fixtures are full records. They gain the same three fields; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — its mission and checkpoint fixtures are full records. They gain the same three fields; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — its mission and checkpoint fixtures are full records. They gain the same three fields; every expectation stays.
- `apps/api/test/integration/fleet/missions/mission-repository.integration.spec.ts` — its `input` helper builds a `CreateMission`, which gains `mergeAllowed: false`. "claims a checkpoint with its number and the phase it covers" compares a closed object, which gains `mergeOutcome: null` and `mergeSha: null`.
- `apps/api/test/integration/fleet/missions/mission-checkpoint.integration.spec.ts` — it compares the exact, sorted key list of a checkpoint in the mission detail. The list gains `mergeOutcome` and `mergeSha`; every other expectation stays.
- `openapi.json` — generated from the API; it gains `mergeAllowed`, `mergeOutcome` and `mergeSha`. Regenerated, never edited by hand.

**US-006**
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — it builds `MissionCheckpointService` with eight arguments. It passes a ninth, a stub whose `attempt` is never expected; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — the same ninth argument; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — the same ninth argument. Every expectation stays.

**US-007**
- `apps/web/tests/helpers/mount-sfc.ts` — it maps component names to files and declares the union of those names. Both gain `FleetRepoMissionMerge`.
- `apps/web/tests/pages/admin-fleet-repos.spec.ts` — it lists the row's real components and answers their patches. Both gain the merge switch. "GitLab FIX override mounts only for connected repos" compares the exact switch labels of its rows: the labels of the GitHub row with an installation gain the merge label after the one of the fix-unprotected switch. Every other expectation stays.

### Seams

- S1 (US-001 to US-005): `MissionMergeService.attempt` calls `mergePullRequest` with the reviewed commit.
- S2 (US-004 to US-005): `MissionMergeService.attempt` calls the forge's merge only when `mergeDecision` answers `ready`.
- S3 (US-002 to US-003): `POST /projects/:slug/fleet/missions` copies the repository's setting into the mission.
- S4 (US-005 to US-006): `MissionTicker.tick` calls `MissionMergeService.attempt` in the merge step, at most once a minute.

## Acceptance Criteria

### US-001

1. [unit] `mergePullRequest` for number 7 sends a `PUT` to `/repos/acme/app/pulls/7/merge`.
2. [unit] `mergePullRequest` sends the body `{ sha, merge_method: 'merge', commit_title }` with the `sha` and `title` it was given.
3. [unit] `mergePullRequest` returns `{ kind: 'merged', sha }` with the merge commit for HTTP 200 with `merged: true`.
4. [unit] `mergePullRequest` returns `{ kind: 'refused', message }` with the forge's `message` for HTTP 405.
5. [unit] `mergePullRequest` returns `{ kind: 'refused', message: null }` for HTTP 422 without a text `message`.
6. [unit] `mergePullRequest` returns `{ kind: 'head_moved' }` for HTTP 409.
7. [unit] `mergePullRequest` rejects with the `RepoCheckException` reason `app_permissions_insufficient` for HTTP 403.
8. [unit] `mergePullRequest` rejects with the `RepoCheckException` reason `repo_not_found` for HTTP 404.
9. [unit] `mergePullRequest` rejects with the `RepoCheckException` reason `provider_error` for HTTP 500.
10. [unit] `mergePullRequest` rejects with the `RepoCheckException` reason `provider_error` for HTTP 200 without `merged: true`.

### US-002

1. [integration] `PATCH /fleet/repos/:id/mission-merge` with `{ enabled: true }` from a user who holds `fleet.repo.mission.merge` globally answers 200 with `missionMerge` true.
2. [integration] That request stores `missionMerge` true on the `FleetRepo` row.
3. [integration] That request records an audit entry with the key `fleet.repo.mission.merge` and the summary `mission merge allowed`.
4. [integration] `PATCH /fleet/repos/:id/mission-merge` with `{ enabled: false }` stores `missionMerge` false.
5. [integration] `PATCH /fleet/repos/:id/mission-merge` with `{ enabled: true }` from an agent that holds the key answers 202 with a pending approval request.
6. [integration] A person's approval of that request stores `missionMerge` true.
7. [integration] `PATCH /fleet/repos/:id/mission-merge` from a user without `fleet.repo.mission.merge` answers 403.
8. [integration] `PATCH /fleet/repos/:id/mission-merge` with a body without `enabled` answers 400.
9. [integration] `PATCH /fleet/repos/:id/mission-merge` with `{ enabled: true }` for a GitHub repository without an installation answers 422 with the reason `github app required`.
10. [unit] `configureMissionMerge` with `enabled` true rejects with `MissionMergeException` for a GitLab repository.
11. [unit] `configureMissionMerge` with `enabled` false does not reject for a GitLab repository.
12. [unit] `findCatalogEntry('fleet.repo.mission.merge')` returns the scope `global` and the risk `critical`.
13. [unit] `findMissionRepo` returns `missionMerge` false for a repository row without the field.
14. [unit] `fleet.missionMerge` has a 422 text with `{reason}` in the `en` and the `zh` message files.

### US-003

1. [integration] `POST /projects/:slug/fleet/missions` for a repository whose `missionMerge` is true answers 201 with `mergeAllowed` true.
2. [integration] `POST /projects/:slug/fleet/missions` for a repository whose `missionMerge` is false answers 201 with `mergeAllowed` false.
3. [integration] Setting the repository's `missionMerge` to true after `POST /projects/:slug/fleet/missions` leaves `mergeAllowed` of that mission false.
4. [integration] The input of the `fleet.mission.start` approval request holds `kodaMayMerge` true for a repository whose `missionMerge` is true.
5. [unit] `MissionStartCommand.parse` returns `kodaMayMerge` false for an input without `kodaMayMerge`.
6. [unit] `MissionStartCommand.parse` returns `kodaMayMerge` true for an input with `kodaMayMerge` true.
7. [unit] `MissionStartCommand.parse` throws `invalid fleet mission start input` for `kodaMayMerge` `'yes'`.
8. [integration] `checkpoints(missionId)` returns the `mergeOutcome` and `mergeSha` that `updateCheckpoint` was given.
9. [unit] `MissionCheckpointDto.from` returns the record's `mergeOutcome` and `mergeSha`.
10. [unit] The body that `createPullRequest` gets for a mission with `mergeAllowed` holds `koda merges it after a clean checkpoint with green CI.`
11. [unit] The body that `createPullRequest` gets for a mission without `mergeAllowed` holds `A person merges it.`

### US-004

1. [unit] `mergeDecision` returns `ready` for an open pull request at `headSha` with every other fact in order.
2. [unit] `mergeDecision` returns `merged` with the pull request's `mergeSha` for one that is merged at `headSha`, also when `settingOn` is false.
3. [unit] `mergeDecision` returns blocked with `pull request merged at another commit` for one that is merged at another head.
4. [unit] `mergeDecision` returns blocked with `pull request closed` for a pull request that is closed and not merged.
5. [unit] `mergeDecision` returns blocked with `the branch moved after the review` for an open pull request at another head.
6. [unit] `mergeDecision` returns blocked with `the pull request no longer targets the default branch` when `targetsDefault` is false.
7. [unit] `mergeDecision` returns blocked with `the pull request is a draft` for a draft.
8. [unit] `mergeDecision` returns blocked with `merging is off for this repository` when `settingOn` is false.
9. [unit] `mergeDecision` returns blocked with `the changes could not be listed completely` for each of the change kinds `protected_unchecked` and `incomplete_list`.
10. [unit] `mergeDecision` returns blocked with `protected paths could not be compared` when `treesTruncated` is true.
11. [unit] `mergeDecision` returns blocked with `protected path differs: .gitlab/ci.yml` when that is the first entry of `violations`.
12. [unit] `mergeDecision` returns blocked with `CI is not green for the reviewed commit` for each of the `ci` values `red` and `none`.
13. [unit] `mergeDecision` returns blocked with `the default branch is not protected` when `defaultProtected` is false and `ci` is `pending`.
14. [unit] `mergeDecision` returns a retry with `CI is still running` when `ci` is `pending` and `defaultProtected` is null.
15. [unit] `mergeDecision` returns a retry with `branch protection could not be read` when `defaultProtected` is null and `ci` is `green`.

**Out of scope:**
- US-004 only: a case for rule 1, a pull request that is not found. US-005 pins it through the service.

### US-005

1. [unit] `MissionMergeService.attempt` calls `mergePullRequest` with the token of `mintMergeToken`, the checkpoint's `prNumber`, its `headSha` and the title `Merge mission demo, checkpoint 1 (#7)` when every fact is in order.
2. [unit] `MissionMergeService.attempt` returns `merged` with the merge commit that `mergePullRequest` answers.
3. [unit] `MissionMergeService.attempt` returns blocked with `pull request not found` when `getPullRequest` answers null.
4. [unit] `MissionMergeService.attempt` returns `merged` for a pull request that is merged at `headSha`, also when `readCommitCi` would reject.
5. [unit] `MissionMergeService.attempt` returns blocked with `the pull request no longer targets the default branch` when only the second `findOpenPullRequest` answers another number than `prNumber`.
6. [unit] `MissionMergeService.attempt` returns blocked with `protected path differs: .gitlab/ci.yml` when that file's blob on `headSha` differs from both the merge base and the default branch, without calling `mergePullRequest`.
7. [unit] `MissionMergeService.attempt` returns a retry with `branch protection could not be read` when `isBranchProtected` rejects with `provider_error`.
8. [unit] `MissionMergeService.attempt` returns `held` without calling `mergePullRequest` when the mission is `PAUSED` by the time the facts are gathered.
9. [unit] `MissionMergeService.attempt` returns blocked with `merging is off for this repository` when only the second `findMissionRepo` answers `missionMerge` false.
10. [unit] `MissionMergeService.attempt` returns a retry with `GitHub refused the merge: Merge commits are not allowed` when `mergePullRequest` answers `refused` with that message.
11. [unit] `MissionMergeService.attempt` returns blocked with `the project was deleted` when `findMissionRepo` answers `projectDeleted` true.
12. [unit] `MissionMergeService.attempt` returns blocked with `the branch moved after the review` when `mergePullRequest` answers `head_moved`.
13. [unit] `MissionMergeService.attempt` returns blocked with `forge: <reason>` when `mintMergeToken` rejects with each of the reasons `app_permissions_insufficient` and `app_not_installed`.
14. [unit] `MissionMergeService.attempt` returns blocked with `forge: repo_not_found` when `findMissionRepo` answers null.
15. [unit] `MissionMergeService.attempt` rejects with `provider_unreachable` when `mergePullRequest` rejects with that reason.

**Out of scope:**
- US-005 only: a case for a refusal without a message, and one for the 200 characters of `agentLine`, which its own tests pin.

### US-006

1. [unit] `MissionTicker.tick` leaves a checkpoint without a blocker or major finding open with `ciState` `green` when `readCommitCi` answers `green` and the mission has `mergeAllowed`.
2. [unit] `MissionTicker.tick` ends that checkpoint `clean` with `mergeOutcome` null when the mission has no `mergeAllowed`.
3. [unit] `MissionTicker.tick` ends a checkpoint `clean` with `mergeOutcome` `blocked` and the detail `no CI for the reviewed commit` when its CI settles as `none` and the mission has `mergeAllowed`.
4. [unit] `MissionTicker.tick` ends a checkpoint with a major finding as `findings` without calling `MissionMergeService.attempt`.
5. [unit] `MissionTicker.tick` ends a checkpoint in the merge step `clean` with `mergeOutcome` `merged` with the `mergeSha` that `MissionMergeService.attempt` answers and `detail` null.
6. [unit] A `merged` end records the activity `mission.merged` with the payload `{ missionId, checkpoint, prNumber, mergeSha }`.
7. [unit] `MissionTicker.tick` ends a checkpoint in the merge step `clean` with `mergeOutcome` `blocked` and the reason as `detail` when `MissionMergeService.attempt` answers blocked, with `merge` `blocked` in the payload of `mission.checkpoint_finished`.
8. [unit] Two `MissionTicker.tick` calls within 60 seconds call `MissionMergeService.attempt` once for a checkpoint whose attempt answers `retry`.
9. [unit] `MissionTicker.tick` ends the checkpoint with `mergeOutcome` `blocked` and the retry's reason when `MissionMergeService.attempt` still answers `retry` ten minutes after `waitSince`.
10. [unit] `MissionTicker.tick` stores a `merged` end for a mission that a person stopped while `MissionMergeService.attempt` was running, and leaves the mission `STOPPED`.
11. [unit] A `merged` end records an audit entry `system.mission.advance` with the summary `checkpoint 1 merged as <sha>`.
12. [unit] `MissionTicker.tick` writes no outcome for a mission that a person paused while `MissionMergeService.attempt` answered blocked.
13. [unit] `MissionTicker.tick` leaves the checkpoint in the merge step when `MissionMergeService.attempt` rejects with `provider_unreachable`.
14. [integration] `MissionTicker.tick` completes a mission with `mergeAllowed` whose last phase reported `plan_complete` after `GitHubAppClient.mergePullRequest` answered `merged` for its checkpoint.
15. [unit] `MissionCheckpointService.advance` with a snapshot whose `ciState` is null writes no outcome when `readCommitCi` answers `red` and the stored checkpoint is already in the merge step.

### US-007

1. [unit] `RepoMissionMerge.vue` renders its switch off for a repository without `missionMerge`.
2. [unit] `RepoMissionMerge.vue` renders its switch on for a repository with `missionMerge` true.
3. [unit] `RepoMissionMerge.vue` disables its switch without the global key `fleet.repo.mission.merge`.
4. [unit] Switching `RepoMissionMerge.vue` on calls `setMissionMerge` with the repository's id and `{ enabled: true }`.
5. [unit] `RepoMissionMerge.vue` emits `saved` with the repository that `setMissionMerge` answers.
6. [unit] `RepoMissionMerge.vue` shows `fleet.repos.missionMerge.pending` when `setMissionMerge` answers `pending`.
7. [unit] `RepoMissionMerge.vue` shows the API's error text when `setMissionMerge` rejects.
8. [unit] `useFleetRepos().setMissionMerge('a', { enabled: true })` patches `/fleet/repos/a/mission-merge` with that body.
9. [unit] `pages/admin/fleet/repos.vue` renders the merge switch for a GitHub repository with an installation.
10. [unit] `pages/admin/fleet/repos.vue` renders no merge switch for a GitLab repository.
11. [unit] `pages/[project]/repos.vue` renders the merge switch in the open automation section for a viewer whose only global key is `fleet.repo.mission.merge`.
12. [unit] `fleet.repos.missionMerge` has the texts `label`, `hint` and `pending` in both `en.json` and `zh.json`.

### US-008

1. [cli] `koda fleet mission show` prints `Merge: koda merges clean checkpoints with green CI` for a mission with `mergeAllowed` true.
2. [cli] `koda fleet mission show` prints no line that starts with `Merge:` for a mission with `mergeAllowed` false.
3. [cli] `koda fleet mission show` prints `merged as` with the first 12 characters of `mergeSha` for a checkpoint with `mergeOutcome` `merged`.
4. [cli] `koda fleet mission show` prints `not merged: the default branch is not protected` for a checkpoint with `mergeOutcome` `blocked` and that detail.
5. [cli] `koda fleet mission show` prints the detail of a blocked checkpoint once.
6. [cli] `koda fleet mission show` prints a control character in the detail of a blocked checkpoint escaped.
