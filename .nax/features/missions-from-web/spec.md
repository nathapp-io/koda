# SPEC: Start a mission from the web

UI impact: changes

## Summary

Starting a mission needs the CLI and a plan file that somebody merged to the default branch first. This feature adds a start form to the web. A person picks a plan file of the default branch, or starts from the spec of a koda thread, in which case koda puts the approved version of that spec on the mission's branch itself. It also closes a gap: a start whose branch already exists is refused, where a mission silently continued that branch before.

## Motivation

The path from an idea to a running mission breaks twice today. A plan that was worked out in a thread has to be published, turned into a pull request and merged before a mission can read it, and then a person has to leave the web for a terminal. Everything after the start already works on the web, so the start is the only step that still needs the CLI.

## Design

### Background

Applies to: background.

Approved design: `docs/superpowers/specs/2026-12-29-missions-from-web-design.md`, sections 4.1 and 4.2. This spec is self-contained. The API's missions live in `apps/api/src/fleet/missions/`, the web's in `apps/web/pages/[project]/missions/` and `apps/web/components/fleet/missions/`. The runner is not changed: when `mission/<name>` exists on the remote it works on that branch, which is how phase 2 finds the work of phase 1. So a branch that koda prepares is picked up without a change, and a branch that somebody else made has to be refused by koda.

A thread stores every version of its spec for each repository it works on (`ThreadSpecVersion`), but keeps only the newest 50, and a thread can be deleted. That is why the mission stores a copy of the text.

### The mock (US-006, US-007)

The mock is `.nax/features/missions-from-web/mocks/start.html`. It shows the button on the list, the form for a plan file, the form for a thread, and the thread's own part. Where the mock and this text differ, this text decides.

### Plan files (US-001)

New route `GET /projects/:slug/fleet/missions/plan-files?repoId=<id>` with the key `fleet.mission.create`, declared before the `:id` route of the same controller. The route carries the same Swagger decorators as its neighbours. It answers `PlanFileListDto`:

```ts
{ ref: string; files: string[]; truncated: boolean }
```

`ref` is the name of the default branch. `files` are the paths that `selectPlanFiles` keeps from the whole tree at the head of the default branch:

```ts
// apps/api/src/fleet/missions/plan-files.ts
export const MAX_PLAN_FILES = 1_000;
export function selectPlanFiles(entries: readonly ForgeTreeEntry[]): { files: string[]; truncated: boolean };
```

It keeps blobs whose path ends in `.md` in any case, is at most `PLAN_PATH_MAX_CHARS` long, holds no backslash and no control character, and is not under `docs/mission/`, where missions keep their ledgers. It sorts with `localeCompare`, as `selectSpecFiles` does, and cuts at `MAX_PLAN_FILES`. `ForgeTreeEntry` comes from `apps/api/src/fleet/git-broker/forge-tree.ts`. `truncated` is true when the list was cut or the forge cut its tree.

`MissionPlanReader` gains `list(repo: PlanRepo): Promise<{ files: string[]; truncated: boolean }>`, and `MissionsService` gains `planFiles(projectId: string, repoId: string)`. The refusals are those of `assertOnDefaultBranch`: a repository of another project is `fleet.missions.repoNotFound`, a GitLab one `fleet.missions.githubOnly`, one that koda cannot reach `fleet.missions.repoNotConnected`, and a forge that does not answer `fleet.missions.planUnreadable`.

### A plan from a thread (US-002)

`CreateMissionDto.planPath` becomes optional, and the body gains:

```ts
planThread?: MissionPlanThreadDto; // { threadId: string; version: number }
```

`planPath` keeps its string checks behind `@IsOptional()`. `planThread` is `@IsOptional() @ValidateNested() @Type(() => MissionPlanThreadDto)`; its `threadId` is a non-empty string of at most 64 characters and its `version` an integer of at least 1.

Exactly one of the two is given. Both or neither is `fleet.missions.input` with the reason `plan`. With `planThread` the plan path of the mission is `docs/mission/<name>/plan.md`, and it must pass the same check against the protected paths as any other plan path.

`MissionsService.prepareCreate` then reads the version with `ThreadSpecVersionsService.get(projectId, threadId, repoId, String(version))`, outside any transaction, in place of `assertOnDefaultBranch`. Before that it checks that the creator holds `thread.read` in the project, through `PermissionService.effectiveKeys`; without it the start is refused with `ForbiddenAppException({}, 'permissions')`. The refusals of the read (`threads.notFound`, `threads.specVersionNotFound`) reach the caller unchanged. When a policy asks before a mission may be created, `prepareCreate` runs again as the requester at the approval, so these checks and the check of the branch run again then.

The person who approves the start does not need `thread.read`: the request names the thread, the version and its hash.

The mission stores its own copy of the text, because a thread keeps only the newest 50 versions of a spec and can be deleted.

`FleetMission` gains six nullable columns and an index on `planThreadId`:

| Column | Meaning |
|---|---|
| `planThreadId String?` | the thread the plan came from; no foreign key, so it outlives the thread |
| `planThreadVersion Int?` | the version of the thread's spec |
| `planSha256 String?` | the SHA-256 that the version carries |
| `planText String? @db.Text` | the text itself |
| `planBaseSha String?` | the commit that koda cut the branch from (US-003) |
| `branchReadyAt DateTime?` | when the branch was found or made ready (US-003) |

`MissionRecord` gains all of them except `planText`, which is large and not part of the record. `CreateMission` gains `planThreadId`, `planThreadVersion`, `planSha256` and `planText`, all optional. `IMissionRepository` gains three methods:

```ts
planText(missionId: string): Promise<string | null>;
/** Stores the base only while none is stored, and answers the one that is stored now. */
setPlanBase(missionId: string, sha: string): Promise<string>;
/** Only for a RUNNING mission whose branch is not ready yet; false when it changed nothing. */
markBranchReady(missionId: string, at: Date): Promise<boolean>;
```

`MissionDto` gains `planThreadId` and `planThreadVersion` only: `planText`, `planSha256`, `planBaseSha` and `branchReadyAt` never appear in an answer of the missions routes.

`MissionStartInput` gains `planThread: { threadId: string; version: number; sha256: string } | null`, so an approver sees which version is approved. `MissionStartCommand.parse` reads a request without the field as null.

`GET /projects/:slug/fleet/missions` takes an optional `threadId` (at most 64 characters) and then lists only the missions with that `planThreadId`. The pattern is `ListFleetFlowsQuery` in `apps/api/src/fleet/flows/`.

### The mission's branch (US-003, US-004)

The runner needs no change: it works on `mission/<name>` when that branch exists on the remote, and cuts it from the default branch when it does not.

**At the start.** `prepareCreate` refuses with `fleet.missions.branchExists` (409) when `mission/<name>` exists on the forge. It asks outside any transaction, for both kinds of plan.

**The service.** New injectable `MissionBranchService` in `apps/api/src/fleet/missions/mission-branch.service.ts`, a provider of `MissionsModule`. Its constructor takes `IMissionRepository` (by `MISSION_REPOSITORY`), `FleetReposService` and `GitHubAppClient`, in this order:

```ts
export type BranchOutcome = { kind: 'ready' } | { kind: 'taken' };
exists(repo: PlanRepo, branch: string): Promise<boolean>;
prepare(mission: MissionRecord): Promise<BranchOutcome>;
```

`prepare` reads the repository with `FleetReposService.findReviewRepo(mission.repoId)` and throws when it is gone or has no installation. It works outside any transaction, in this order:

1. A mission without `planThreadId`: `ready` when the branch does not exist, else `taken`.
2. A mission with one: the base is `planBaseSha`, or, while that is null, the head of the default branch, which is stored with `setPlanBase` before the branch is created. `setPlanBase` is called inside `bookkeeping('fleet.mission-bookkeeping', …)`, as `renewClaim` is, and the entry `fleet.mission-bookkeeping` in `apps/api/src/action-context/audit-coverage.reasons.ts` names the base commit too. The plan file at the base is read once: its absence or its content decides steps 4 and 5.
3. No branch yet: create it at the base. The outcome `exists` of `createBranch` carries the head of a branch that appeared meanwhile, which goes on with the next steps.
4. The head is the base: write the text that `IMissionRepository.planText` answers to the plan path as one commit with the message `docs(mission): add the plan of <name>`. A file that exists at the base with another text is replaced: its blob is given as `blobSha`. One that already holds exactly this text is left alone. Then `ready`.
5. The head is another commit: `ready` when the file at that head holds exactly the text and the head is one commit after the base that changes only this file, which is koda's own commit after a crash. `isSingleFileCommit` is asked with `added` when the base has no such file and with `modified` when it has. Else `taken`.

Everything else throws: a forge that does not answer, a refused branch, a refused or conflicting write. The ticker's rule for failures then applies unchanged: it tries again after a pause, and stops the mission with `engine_failed` after five failures in a row.

**Before phase 1 (US-004).** `MissionAdvanceService` takes `branches: MissionBranchService` as its tenth constructor parameter. In `advance`, before it claims the next step, a mission that is `RUNNING`, has no phase, has a null `branchReadyAt` and whose creator may still run it is prepared. Under the mission's lock, and only while it is still `RUNNING`, `ready` calls `markBranchReady` and writes an audit entry (`system.mission.advance`, summary `mission branch ready`), and `taken` ends the mission as `STOPPED` with the reason `branch_exists`. When `markBranchReady` answers false, another pass was faster or the mission has left `RUNNING`: this pass then writes no audit entry, claims nothing and answers `done`. A mission that already has a phase is never prepared, so one that was at work before the upgrade goes on. One that had no phase yet is prepared like a new one.

`GitHubAppClient` changes in three places. The baselines only locate the code:

- **`putFile`**. Baseline: `blobSha: string` in its input. Target: `blobSha?: string`; without it the request has no `sha`, which creates the file.
- **`isSingleFileCommit`**. Baseline: accepts only a file with the status `modified`. Target: a last parameter `change: 'modified' | 'added' = 'modified'`, the status it accepts.
- New **`findBranchHead(token, owner, name, branch): Promise<string | null>`**: null when the forge answers 404, else as `getBranchHead`. A repository that does not exist also answers null here; the calls beside it report that.

Reads use `mintReadOnlyToken`, and creating the branch and the file uses `mintInstallationToken`, as the flows do in `apps/api/src/fleet/flows/fleet-flow-feature-passes.ts`.

### The client and the form's rules (US-005)

The schema follows `buildFlowStartSchema` in `apps/web/lib/fleet-flow-start-form.ts`.

`useFleetMissions(slug)` gains:

```ts
start(body: MissionStartBody): Promise<MissionWrite<MissionDto>>;          // POST /projects/<slug>/fleet/missions
planFiles(repoId: string): Promise<{ ref: string; files: string[]; truncated: boolean }>;
list(page: number, threadId?: string): Promise<MissionPage>;               // adds &threadId=<id> when given
```

New `apps/web/lib/mission-start.ts`:

```ts
export interface MissionStartValues {
  repoId: string; planPath: string; name: string; model: string; reviewModel: string;
  costCapUsd: number; maxPhases: number; minutesPerPhase: number; protectedPaths: string;
}
export interface MissionPlanThread { threadId: string; version: number }
export interface MissionStartBody { /* the fields of CreateMissionDto */ }
export function buildMissionStartSchema(t: (key: string) => string, fromThread: boolean): z.ZodType<MissionStartValues>;
export function toMissionStartBody(values: MissionStartValues, planThread: MissionPlanThread | null): MissionStartBody;
export function suggestMissionName(planPath: string): string;
export function missionModels(runners: readonly FleetRunnerSummary[]): string[];
```

The schema repeats the API's limits: the name matches `^[a-z0-9][a-z0-9-]{0,47}$`; the budget is above 0, at most 1000 and has at most four decimal places; phases are 1 to 200 (default 50); minutes are 5 to 240 (default 60); a model is not empty, has no white space and does not start with `acp:`; the review model holds a `/` and is not the build model, an option in square brackets at the end aside. The plan path is required unless the plan comes from a thread. `protectedPaths` is one pattern for each line; empty lines are dropped, and the body has the field only when a pattern is left.

`suggestMissionName` takes the file name without its extension, or the folder's name when the file is `spec.md`, `plan.md` or `readme.md` in any case and has a folder. It lowers the case, turns every run of other characters into one `-`, cuts at 48 characters and trims `-` from both ends. It answers the empty text when nothing is left.

`missionModels` only feeds suggestions. It answers the sorted native models, without duplicates, of the runners that are online and enabled: those of `threadBackends.native` and `threadBackends.nativeCatalog`.

### The form (US-005, US-006)

`pages/[project]/missions/index.vue` shows a "Start mission" button in its header, linking to `/<slug>/missions/new`, to a viewer with `fleet.mission.create`.

`pages/[project]/missions/new.vue` holds the form, `components/fleet/missions/MissionStartForm.vue`. A viewer without `fleet.mission.create` sees `fleet.missions.start.notAllowed` in place of the form. The breadcrumbs end with `fleet.missions.start.title`: `breadcrumbItems` needs a case for this path before the one that matches every path under `/missions/`.

- **Repository:** the GitHub repositories of the project, from `useProjectRepos`. With none, the form says so and shows nothing else. When they cannot be read, which includes a viewer without `fleet.repo.read`, the page shows `fleet.missions.start.reposUnavailable` in place of the form.
- **Plan:** after a repository is chosen, its plan files are read. The person searches and picks one, or types another path. When the read fails or finds none, only the text field is shown, with a sentence that says which. A cut list says so.
- **Name:** follows `suggestMissionName` of the plan until the person edits it.
- **Models:** two text fields that offer `missionModels` as suggestions and accept any text. When the runners cannot be read, which includes a viewer without `fleet.runner.read`, there are no suggestions and the form works as before.
- **Budget**, and under "More options" the phases, the minutes and the protected paths.
- **Notes** before the button: gates run on the runner's own machine outside the sandbox; one phase can spend more than is left; and whether koda merges, from the repository's `missionMerge`, where a missing value means no.

Submitting is disabled while a request runs, so one click starts one mission. A created mission opens its page. A pending approval of the start itself shows a link to the request. A refusal shows the API's text through `extractApiError` and keeps what was typed.

### From a thread (US-007)

`components/fleet/threads/ThreadStartMission.vue` stands beside "Start flow" on the thread's page, used under its auto-import name like its neighbours there, for REPO and PROJECT threads that are not archived. A worktree does not say which forge its repository is on, so the component joins its `repoId` with the repositories of `useProjectRepos`; without that read it shows no button. For each worktree whose repository is a GitHub one it shows a "Start mission" link to `/<slug>/missions/new?thread=<threadId>&repo=<repoId>`, to a viewer with `fleet.mission.create`; with more than one worktree each link names its repository. A worktree without a `latestSpecVersion` shows a disabled button with `fleet.missions.start.noSpec`.

Below it, a viewer with `fleet.mission.read` sees the missions that were started from the thread, newest first, with name and state, each a link to its page. A thread without any shows nothing.

With `thread` and `repo` in the address, the new page reads the thread and the newest stored version of its spec for that repository. The form then has no repository and no plan field. It shows the thread's title as a link, the repository, the version, the spec's text in a closed `details` element, that later versions do not change the mission, and that code of the thread does not come along. The suggested name is made from the worktree's feature. The start sends the version that is shown. A thread, worktree or version that cannot be read shows `fleet.missions.start.threadUnavailable` and no form.

The mission's page shows, for a mission with a `planThreadId`, a link to `/<slug>/threads/<planThreadId>` with the version beside the plan. `fleet.missions.stopReason` gets words for `branch_exists`.

The spec's text is written by an agent. It is rendered as text, never as HTML or Markdown.

### Failure Handling

Applies to: US-001, US-003, US-004, US-006, US-007.

- A forge that does not answer while plan files are read is a 503, and the form falls back to its text field.
- A forge that does not answer while the branch is prepared throws; the ticker tries again and gives up after five failures in a row.
- A crash between the creation of the branch and its commit, or between the commit and its record, is repaired by the next pass.
- A thread that cannot be read shows a sentence in place of the form.
- Repositories that cannot be read show a sentence in place of the form; runners that cannot be read only cost the suggestions.

### Integration

Applies to: US-002, US-003, US-004.

Symbols this feature changes, besides `GitHubAppClient` above:

- **`MissionsService`** in `missions.service.ts`. Baseline: nine constructor parameters, the last is `i18n: I18nWrapper`. Target: a tenth, `threadSpecs: ThreadSpecVersionsService`, an eleventh, `permissions: PermissionService` (both US-002), and a twelfth, `branches: MissionBranchService` (US-003).
- **`MissionAdvanceService`**. Baseline: nine constructor parameters, the last is `notices: MissionNotices`. Target: a tenth, `branches: MissionBranchService` (US-004).
- **`ThreadsModule`**. Baseline: exports `ThreadsService`. Target: also exports `ThreadSpecVersionsService` (US-002). **`MissionsModule`** in `missions.module.ts` imports `ThreadsModule` (US-002) and provides `MissionBranchService` (US-003); neither `ThreadsModule` nor anything it imports needs `MissionsModule`, so no cycle arises.

Used as they are: `ThreadSpecVersionsService.get`, `PermissionService.effectiveKeys`, `GitHubAppClient.getFile`, `createBranch`, `getTree` and `getBranchHead`, `runAsSystem`, and on the web `useProjectRepos`, `useProjectRunnerSummaries`, `useThreadSpecVersions`, `useProjectPermissions`, `inboxHref`, `missionStateKey`, `MissionChip` and `MISSION_BUTTON_CLASS`.

## Out of Scope

- Missions on GitLab. The stored write token has full access to GitLab's API, which needs a design of its own.
- Pasting or typing a plan's text into the form.
- Taking a thread's code along. Only the spec's text is put on the mission's branch.
- Starting a mission from a WORKSPACE thread.
- Starting from an older version of a thread's spec than the newest one on the web. The API accepts any stored version.
- Editing the thread's spec in the form.
- A thread option for the CLI's `koda fleet mission start`, and any other change of CLI commands.
- A link to the thread inside the approval request. The request shows the thread's id and version, and the mission's page has the link.
- Choosing the effort or option of a model from a list. A person can type it as part of the model.
- Changing the budget, the phases or the models of a running mission, and pausing at a limit. That is the next feature.
- Missions on the home page, clearing notifications, and comments on pull requests. That is a later feature.
- Changes to the runner and to the fleet protocol.
- US-003 only: two API processes that prepare the same branch at the same moment. One of them may fail once on a conflicting write, and its next pass finds the branch ready.
- US-003 only: deleting a mission branch that koda created for a mission that then stopped.
- Editing `docs/guides/missions.md` and the changeset file: a person writes them after the run, no story does.

## Stories

Seven stories, one capability: start a mission without the CLI.

### US-001: List the plan files of a repository

Workdir: `apps/api`

No dependencies.

Add `selectPlanFiles`, `MissionPlanReader.list`, `MissionsService.planFiles` and the route. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the route.

### US-002: A mission from the spec of a thread

Workdir: `apps/api`

Depends on US-001.

Add the columns with one migration, the `planThread` input, the read of the version, the field of the approval request, the two DTO fields and the `threadId` filter. Add `planText` to the repository. `prisma-mission.repository.ts` maps a row by spreading it, and `missionFields` in the DTO file spreads the record, so both must leave out what the design keeps internal. Run `bun run generate:spec`.

### US-003: The branch of a mission

Workdir: `apps/api`

Depends on US-002.

Change the GitHub client, add and provide `MissionBranchService`, and refuse a start whose branch exists. Add `fleet.missions.branchExists` to the `en` and `zh` files of the API.

### US-004: Prepare the branch before phase 1

Workdir: `apps/api`

Depends on US-003.

Call `MissionBranchService.prepare` from `MissionAdvanceService.advance` and store what it answers.

### US-005: The client and the rules of the form

Workdir: `apps/web`

Depends on US-002.

Add the three composable functions, `lib/mission-start.ts`, and the breadcrumbs of the new page with the text `fleet.missions.start.title`. Add the validation texts to `en.json` and `zh.json` under `fleet.missions.start.errors`.

### US-006: The start form for a plan file

Workdir: `apps/web`

Depends on US-001, US-005.

Add the button on the list, the page and the form, with their texts under `fleet.missions.start` in both languages.

### US-007: Start from a thread

Workdir: `apps/web`

Depends on US-004, US-006.

Add the thread's part, the thread form of the page, the link on the mission's page and the words for `branch_exists`.

### Context Files

**US-001**
- `apps/api/src/fleet/missions/mission-plan.reader.ts` — gains `list`; its mapping of forge failures is the one to share
- `apps/api/src/fleet/missions/missions.service.ts` — `githubRepoOf` and the constructor
- `apps/api/src/fleet/missions/project-missions.controller.ts` — where the route goes, before `:id`
- `apps/api/src/fleet/repo-config/spec-files.ts` — `selectSpecFiles` is the pattern
- `apps/api/test/integration/fleet/missions/missions-routes.integration.spec.ts` — the harness for the route

**US-002**
- `apps/api/src/fleet/missions/mission-input.ts` — `normalizeMissionInput`
- `apps/api/src/fleet/missions/missions.service.ts` — `prepareCreate`, `insert` and `list`
- `apps/api/src/fleet/missions/prisma-mission.repository.ts` — `create`, `list` and `toDomain`
- `apps/api/src/fleet/missions/mission-start.command.ts` — the approval input and `parse`
- `apps/api/src/fleet/threads/thread-spec-versions.service.ts` — the read to use

**US-003**
- `apps/api/src/fleet/missions/missions.module.ts` — provides the service
- `apps/api/src/fleet/git-broker/github-app-client.ts` — `putFile`, `isSingleFileCommit`, `createBranch`, `getBranchHead`
- `apps/api/src/fleet/flows/fleet-flow-feature-passes.ts` — how the flows create a branch and recover it
- `apps/api/src/fleet/missions/missions.service.ts` — `prepareCreate`, extended by US-002

**US-004**
- `apps/api/src/fleet/missions/mission-advance.service.ts` — `advance`, `creatorMayRun`, `end` and `note`
- `apps/api/src/fleet/missions/mission-branch.service.ts` — created by US-003
- `apps/api/src/fleet/missions/mission.ticker.ts` — the rule for failures, unchanged
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — the harness to follow
- `apps/api/test/integration/fleet/missions/mission-engine.integration.spec.ts` — the engine against PostgreSQL

**US-005**
- `apps/web/composables/useFleetMissions.ts` — the composable to extend
- `apps/web/lib/fleet-missions.ts` — the DTO mirrors
- `apps/web/layouts/default.vue` — `breadcrumbItems`; `tests/layouts/missions-nav.spec.ts` mounts it
- `apps/web/lib/thread-create.ts` — `eligibleAgents` reads the same runner fields
- `apps/web/tests/composables/useFleetMissions.spec.ts` — the test pattern

**US-006**
- `apps/web/lib/mission-start.ts` — created by US-005
- `apps/web/components/fleet/DispatchSpecPicker.vue` — the search and select pattern
- `apps/web/pages/[project]/missions/index.vue` — gains the button
- `apps/web/tests/pages/fleet-missions-list.spec.ts` — the page test pattern

**US-007**
- `apps/web/components/fleet/threads/ThreadStartFlow.vue` — the neighbour to follow
- `apps/web/components/fleet/threads/ThreadFlowsPanel.vue` — the list pattern
- `apps/web/composables/useThreadSpecVersions.ts` — the read of the newest version
- `apps/web/pages/[project]/missions/new.vue` — created by US-006
- `apps/web/pages/[project]/threads/[id].vue` — where the thread's part goes

### Creates

**US-001**
- `apps/api/src/fleet/missions/plan-files.ts` — `selectPlanFiles`
- `apps/api/src/fleet/missions/plan-files.spec.ts` — its tests

**US-002**
- `apps/api/test/integration/fleet/missions/mission-plan-thread.integration.spec.ts` — a start from a thread, against PostgreSQL

**US-003**
- `apps/api/src/fleet/missions/mission-branch.service.ts` — the service
- `apps/api/src/fleet/missions/mission-branch.service.spec.ts` — its tests

**US-005**
- `apps/web/lib/mission-start.ts` — the rules of the form
- `apps/web/tests/lib/mission-start.spec.ts` — its tests

**US-006**
- `apps/web/pages/[project]/missions/new.vue` — the page
- `apps/web/components/fleet/missions/MissionStartForm.vue` — the form
- `apps/web/tests/pages/fleet-mission-new.spec.ts` — the tests of the page

**US-007**
- `apps/web/components/fleet/threads/ThreadStartMission.vue` — the thread's part
- `apps/web/tests/components/thread-start-mission.spec.ts` — its tests

### Modifies

**US-002**
- `apps/api/src/fleet/missions/mission-input.spec.ts` — gains the cases of `planThread`; its closed-world expectations of the normalized input lack that field, which is null for a plan file.
- `apps/api/src/fleet/missions/missions.service.spec.ts` — its harness builds `MissionsService` with nine arguments and typed records without the new fields. It passes a thread spec reader and a permission service, and its records carry the new fields as null.
- `apps/api/src/fleet/missions/mission-start.command.spec.ts` — its closed-world expectations of the approval input lack `planThread`. The input now holds `planThread: null` for a mission with a plan file.
- `apps/api/src/fleet/missions/mission-rules.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-merge.service.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-notices.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-advance.notices.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-checkpoint.merge.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-checkpoint.notices.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — its typed `MissionRecord` lacks the new fields. They are null.

**US-003**
- `apps/api/src/fleet/missions/missions.service.spec.ts` — its harness builds `MissionsService` without `branches`. It passes a double whose `exists` answers false.
- `apps/api/test/integration/fleet/missions/missions-routes.integration.spec.ts` — spies on every GitHub call a start makes; a start now also calls `findBranchHead`, which the spy answers with null.
- `apps/api/test/integration/fleet/missions/mission-engine.integration.spec.ts` — the same new call; the spy answers null at the start and before phase 1.
- `apps/api/test/integration/fleet/missions/mission-checkpoint.integration.spec.ts` — the same new call; the spy answers null at the start and before phase 1.
- `apps/api/test/integration/fleet/missions/mission-merge.integration.spec.ts` — the same new call; the spy answers null at the start and before phase 1.
- `apps/api/test/integration/fleet/missions/mission-review.integration.spec.ts` — the same new call; the spy answers null at the start and before phase 1.

**US-004**
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — its harness builds `MissionAdvanceService` with nine arguments. It passes a tenth, a double whose `prepare` answers `ready`, and its repository double stores `branchReadyAt`.
- `apps/api/src/fleet/missions/mission-advance.notices.spec.ts` — builds the engine with nine arguments; the same tenth argument.
- `apps/api/src/fleet/missions/mission-checkpoint.merge.spec.ts` — builds the engine with nine arguments; the same tenth argument.
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — builds the engine with nine arguments; the same tenth argument.
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — builds the engine with nine arguments; the same tenth argument.
- `apps/api/src/fleet/missions/mission-checkpoint.notices.spec.ts` — builds the engine with nine arguments; the same tenth argument.
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — builds the engine with nine arguments; the same tenth argument.

**US-006**
- `apps/web/tests/pages/fleet-missions-list.spec.ts` — its `mountList` supplies no `useProjectPermissions`, which the page now calls, so every mount fails, and its link assertions (no `a` in the error state, the first `a` is the row's link) do not know the header's link. The harness supplies the permissions, without `fleet.mission.create` unless a test names it; without that key the existing link assertions hold unchanged.

### Seams

- US-002 to US-003: `planText`, `planBaseSha` and `branchReadyAt` are stored by US-002's columns and used by US-003's `MissionBranchService` and US-004's engine.
- US-003 to US-004: `MissionBranchService.prepare` is reached from the ticker through `MissionAdvanceService.advance`.
- US-001 and US-005 to US-006: the page calls `planFiles` and `start`.
- US-002 to US-007: the start sends `planThread` with the shape of the DTO.

## Acceptance Criteria

### US-001

1. [unit] `selectPlanFiles` with the blobs `docs/b.md`, `README.MD`, `src/a.ts` and `a/plan.md` answers `['a/plan.md', 'docs/b.md', 'README.MD']` in the order of `localeCompare`, without `src/a.ts`.
2. [unit] `selectPlanFiles` leaves out a tree entry whose type is `tree` and whose path is `docs/x.md`.
3. [unit] `selectPlanFiles` leaves out `docs/mission/demo/ledger.md`.
4. [unit] `selectPlanFiles` leaves out a path of 513 characters that ends in `.md` and keeps one of 512.
5. [unit] `selectPlanFiles` leaves out a path that holds a backslash or a line break.
6. [unit] `selectPlanFiles` with 1001 matching blobs answers the first 1000 with `truncated` true, and with 1000 answers all with `truncated` false.
7. [integration] `GET /projects/:slug/fleet/missions/plan-files?repoId=<id>` with a GitHub double whose tree holds `docs/PLAN.md` answers 200 with `{ ref: 'main', files: ['docs/PLAN.md'], truncated: false }` for a repository whose default branch is `main`.
8. [integration] The same request answers `truncated: true` when the GitHub double reports its tree as cut.
9. [integration] The same request by a member without `fleet.mission.create` answers 403.
10. [integration] The same request with the id of a repository of another project answers 404 with `fleet.missions.repoNotFound`.
11. [integration] The same request for a GitLab repository answers 409 with `fleet.missions.githubOnly`.
12. [unit] `MissionPlanReader.list` throws 409 `fleet.missions.repoNotConnected` when the GitHub client throws `RepoCheckException('app_not_installed')`.
13. [unit] `MissionPlanReader.list` throws 503 `fleet.missions.planUnreadable` when the GitHub client throws `RepoCheckException('provider_unreachable')`.

### US-002

1. [unit] `normalizeMissionInput` with `planThread` and the name `search` answers the plan path `docs/mission/search/plan.md`.
2. [unit] `normalizeMissionInput` with both `planPath` and `planThread` throws `fleet.missions.input` with the reason `plan`.
3. [unit] `normalizeMissionInput` with neither `planPath` nor `planThread` throws `fleet.missions.input` with the reason `plan`.
4. [unit] `normalizeMissionInput` with `planThread` and the extra protected path `docs/**` throws `fleet.missions.input` with the reason `planPath`.
5. [integration] `POST /projects/:slug/fleet/missions` with `planThread` naming a stored version answers 201 with `planThreadId` and `planThreadVersion` of that version, and stores its text, which `IMissionRepository.planText` answers.
6. [integration] That answer has none of the keys `planText`, `planSha256`, `planBaseSha` and `branchReadyAt`.
7. [integration] The approval request of that start has `planThread` equal to `{ threadId, version, sha256 }` of the stored version.
8. [integration] A newer version uploaded for the same worktree after the start leaves `planText` and `planThreadVersion` of the mission as they were.
9. [integration] The same start with a version that is not stored answers 404 with `threads.specVersionNotFound` and creates no mission.
10. [integration] The same start with a thread of another project answers 404 with `threads.notFound` and creates no mission.
11. [unit] `MissionsService.create` with `planThread`, by a creator whose `effectiveKeys` lack `thread.read`, throws a 403 `permissions` and never calls `ThreadSpecVersionsService.get`.
12. [unit] `MissionsService.create` with `planThread` calls `ThreadSpecVersionsService.get` outside the transaction and never calls `MissionPlanReader.assertOnDefaultBranch`.
13. [unit] `MissionStartCommand.parse` answers `planThread: null` for an input without that field.
14. [integration] `GET /projects/:slug/fleet/missions?threadId=<id>` answers only the missions started from that thread.

### US-003

1. [unit] `GitHubAppClient.putFile` without `blobSha` sends a request body that has no `sha` key.
2. [unit] `GitHubAppClient.isSingleFileCommit` with `change` set to `added` answers true for one commit that adds only the given path, and without `change` answers false for the same commit.
3. [unit] `GitHubAppClient.findBranchHead` answers null when the forge answers 404.
4. [integration] `POST /projects/:slug/fleet/missions` with a plan file, when `findBranchHead` answers a commit for `mission/<name>`, answers 409 with `fleet.missions.branchExists` and creates no mission.
5. [unit] `MissionBranchService.prepare` for a mission without `planThreadId` answers `ready` when `findBranchHead` answers null, and calls neither `createBranch` nor `putFile`.
6. [unit] `MissionBranchService.prepare` for a mission without `planThreadId` answers `taken` when the branch exists.
7. [unit] `MissionBranchService.prepare` for a mission with `planThreadId` and no branch calls `setPlanBase` with the head of the default branch before it calls `createBranch` with that commit.
8. [unit] In that case it calls `putFile` once, with the branch, the plan path, the bytes of `planText` and no `blobSha`, and answers `ready`.
9. [unit] When the plan file exists at the base with another text, it calls `putFile` with that file's blob as `blobSha`.
10. [unit] With a stored `planBaseSha` and a branch whose head is that commit, `prepare` calls `putFile` and not `createBranch`, and answers `ready`.
11. [unit] With a stored `planBaseSha`, no plan file at the base, and a branch one commit ahead that only adds the plan file with the text of `planText`, `prepare` asks `isSingleFileCommit` with `added` and answers `ready` without calling `putFile`.
12. [unit] With a stored `planBaseSha` and a branch at any other commit, `prepare` answers `taken`.
13. [unit] `prepare` throws when `putFile` answers `conflict`, and when `createBranch` answers `refused`.
14. [integration] `setPlanBase` called with a second commit answers the first one, and the stored `planBaseSha` stays the first.

### US-004

1. [integration] A tick of `MissionTicker` for an approved mission from a thread calls `createBranch` and `putFile` and stores `branchReadyAt` before the first phase job exists.
2. [integration] A second tick for that mission calls neither `createBranch` nor `putFile` again.
3. [integration] A tick for an approved mission whose branch appeared after the start ends it as `STOPPED` with the reason `branch_exists` and dispatches no job.
4. [integration] Preparing a branch writes one audit entry with the key `system.mission.advance` and the summary `mission branch ready`.
5. [unit] `MissionAdvanceService.advance` never calls `prepare` for a mission that already has a phase and a null `branchReadyAt`.
6. [unit] `MissionAdvanceService.advance` never calls `prepare` for a mission whose creator no longer holds `fleet.mission.create`, and stops it with `creator_lost_access`.
7. [unit] When the mission is stopped while `prepare` runs, `advance` leaves `branchReadyAt` null and claims no phase.
8. [unit] When `prepare` throws, `advance` throws too and claims no phase.
9. [unit] When `markBranchReady` answers false, `advance` answers `done`, writes no audit entry for the branch and claims no phase.

### US-005

1. [unit] `useFleetMissions('web').start(body)` posts `body` to `/projects/web/fleet/missions` and answers `{ kind: 'done', value }` for a mission.
2. [unit] `start` answers `{ kind: 'pending', request }` when the API answers an approval request.
3. [unit] `planFiles('r1')` reads `/projects/web/fleet/missions/plan-files` with the `repoId` `r1`.
4. [unit] `list(1, 't1')` adds the query parameter `threadId` with `t1`, and `list(1)` sends none.
5. [unit] `buildMissionStartSchema` refuses the name `Search` and accepts `search-2`.
6. [unit] `buildMissionStartSchema` refuses a review model that differs from the build model only by an option such as `[high]`.
7. [unit] `buildMissionStartSchema` refuses a review model without a `/`, and a build model that starts with `acp:`.
8. [unit] `buildMissionStartSchema` refuses a budget of 0 and of 1000.01, and accepts 1000.
9. [unit] `buildMissionStartSchema` refuses an empty plan path when `fromThread` is false and accepts it when `fromThread` is true.
10. [unit] `toMissionStartBody` with a plan thread answers a body with `planThread: { threadId, version }` as an object and without the key `planPath`; without one it has `planPath` and no key `planThread`.
11. [unit] `toMissionStartBody` turns the protected paths `deploy/**`, an empty line and `infra/x` into `['deploy/**', 'infra/x']`, and leaves the key `protectedPaths` out when only empty lines are given.
12. [unit] `suggestMissionName` answers `search-v2` for `docs/Search_v2.md`, `billing` for `.nax/features/billing/spec.md`, and the empty text for `docs/计划.md`.
13. [unit] `suggestMissionName` answers at most 48 characters and no `-` at either end for a file name of 60 characters whose 48th is a `-`.
14. [unit] `missionModels` answers the sorted models of an online, enabled runner, each once, and none of a runner that is offline or disabled.
15. [unit] The default layout at the path `/web/missions/new` shows breadcrumbs that end with `fleet.missions.start.title`, and at `/web/missions/m1` still ones that end with `fleet.missions.detail.title`.

### US-006

1. [unit] The missions list shows a link to `/web/missions/new` to a viewer with `fleet.mission.create` and none to a viewer without it.
2. [unit] The new page shows `fleet.missions.start.notAllowed` and no form to a viewer without `fleet.mission.create`.
3. [unit] The form offers the project's GitHub repositories and not its GitLab ones.
4. [unit] Choosing a repository calls `planFiles` with its id and offers the files that it answers.
5. [unit] When `planFiles` fails, the form shows `fleet.missions.start.plansUnavailable` and a text field for the plan path.
6. [unit] When `planFiles` answers `truncated: true`, the form shows `fleet.missions.start.plansTruncated`.
7. [unit] An answer of `planFiles` for a repository that is no longer the chosen one does not change the offered files.
8. [unit] Picking `docs/search.md` sets the name `search`, and picking another file after the person edited the name leaves the name as it is.
9. [unit] The form shows `fleet.missions.start.kodaMerges` for a repository with `missionMerge` true and `fleet.missions.start.personMerges` otherwise.
10. [unit] Submitting valid values calls `start` once with the body of `toMissionStartBody`, and a second submit while the first runs does not call it again.
11. [unit] After `start` answers a mission, the page goes to `/web/missions/<id>`.
12. [unit] After `start` answers a pending request, the page shows a link to that request.
13. [unit] After `start` is refused, the page shows the text of `extractApiError` and the form keeps its values.
14. [unit] Submitting an empty form shows the validation errors and does not call `start`.
15. [unit] When the project's repositories cannot be read, the page shows `fleet.missions.start.reposUnavailable` and no form.

### US-007

1. [unit] `ThreadStartMission` links to `/web/missions/new?thread=t1&repo=r1` for a worktree of a GitHub repository with a `latestSpecVersion`.
2. [unit] It shows a disabled button and `fleet.missions.start.noSpec` for a worktree without a `latestSpecVersion`.
3. [unit] It shows no button for a worktree of a GitLab repository, for a viewer without `fleet.mission.create`, and for an archived thread.
4. [unit] For a PROJECT thread with two worktrees it shows two links, each with its repository's name.
5. [unit] It lists the missions that `list(1, 't1')` answers, each linking to its page, and calls `list` only for a viewer with `fleet.mission.read`.
6. [unit] The thread's page renders `ThreadStartMission` with the thread for a REPO and for a PROJECT thread.
7. [unit] The new page with `thread=t1` and `repo=r1` shows the thread's title, the repository, the newest version's number and its text, and no repository and no plan field.
8. [unit] That page shows a spec text `<b>x</b>` as text and renders no `b` element.
9. [unit] Submitting that page calls `start` with `planThread: { threadId: 't1', version: <the shown one> }`, `repoId: 'r1'` and no `planPath`.
10. [unit] That page suggests the name made from the worktree's feature.
11. [unit] That page shows `fleet.missions.start.threadUnavailable` and no form when the thread or the version cannot be read, and when the thread has no worktree for the repository.
12. [unit] The mission's page shows a link to `/web/threads/t1` and the version for a mission with `planThreadId` `t1`, and no such link for one without.
13. [unit] `fleet.missions.stopReason.branch_exists` has words in `en.json` and in `zh.json`.
14. [unit] `ThreadStartMission` shows no button when the project's repositories cannot be read.
15. [unit] The new page with `thread=t1` and `repo=r1` shows the form without model suggestions when the runners cannot be read.
