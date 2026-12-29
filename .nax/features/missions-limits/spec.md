# SPEC: Mission limits that can change

UI impact: changes

## Summary

A mission that reaches its budget or its last allowed phase stops for good today, and nothing about its terms can change while it runs. With this feature it pauses instead. A person can change the budget, the number of phases and the two models of a running or paused mission from its page. Lowering a limit applies at once. Raising one, or changing a model, waits for an approval that shows the old and the new values.

## Motivation

A budget is a guess made before the work starts. When the guess is a little too low, the mission stops with `budget`, its branch keeps the work, and the only way on is a new mission from the default branch with a new name and a new ledger. The same holds for the number of phases, and for a model that turns out to be too weak. What a person approved must still hold: no more money may be spent than somebody approved.

## Design

### Background

Applies to: background.

Approved design: `docs/superpowers/specs/2026-12-29-missions-from-web-design.md`, sections 3.3 and 4.6. This spec is self-contained. The API's missions live in `apps/api/src/fleet/missions/`, the web's in `apps/web/pages/[project]/missions/` and `apps/web/components/fleet/missions/`. The runner, the fleet protocol and the CLI are not changed.

Two ways lead to an approval in koda. A route behind `ApprovalRouteGate` asks only when a policy says so, and never asks a person who acts directly. `ApprovalAskService.open` raises a request in the caller's transaction, and for a critical key it always waits for a person. The start of a mission uses the second way, and so does a raise.

### The mock (US-006)

The mock is `.nax/features/missions-limits/mocks/limits.html`. It shows the limits section with its form, an open change, the history, and a mission paused at its budget. Where the mock and this text differ, this text decides.

### Pausing at a limit (US-001)

`nextStep` in `mission-rules.ts` answers `{ do: 'pause', reason: 'budget' }` where it answered a stop with that reason, and `{ do: 'pause', reason: 'max_phases' }` likewise. The order of its checks does not change. The two other places that stop a mission at its cap pause it with the reason `budget` too: `recoverClaim` in `mission-advance.service.ts`, and the check before a review is dispatched in `mission-checkpoint.service.ts`. A claimed phase without a job, and an open checkpoint without a review, stay as they are and go on after the resume. The notice of the pause is the existing kind `paused` with the reason.

A mission that stopped with `budget` or `max_phases` before the upgrade stays stopped.

New in `mission-rules.ts`:

```ts
export type ReachedLimit = 'budget' | 'max_phases';
/** The limit that keeps a live mission from going on, or null. */
export function limitReached(
  mission: MissionRecord, phases: readonly PhaseRecord[], openQuestions: number, checkpoints: readonly CheckpointRecord[],
): ReachedLimit | null;
```

It answers, in this order: null for a mission that is neither `RUNNING` nor `PAUSED`; the reason of `nextStep` when that is a pause with `budget` or `max_phases`; `budget` when the spend is at or above the cap and the mission waits for a job that was never dispatched, which is a last phase without an outcome and without a `jobId`, or a last checkpoint without an outcome that is not `reviewed` and has no `reviewJobId`; else null. For those two `nextStep` answers `wait`, and the engine would pause again at once.

`MissionsService.resume` reads the phases, items, checkpoints and the summed cost of the jobs under the mission's lock, and refuses with 409 `fleet.missions.limitReached` when `limitReached` is not null for the mission with that cost as its spend. A paused mission whose state does not allow a resume is still refused with `fleet.missions.state` first.

`MissionDetailDto` gains `limitReached: 'budget' | 'max_phases' | null`. The stored spend of a paused mission can be older than what its jobs have cost, so `MissionsService.detail` reads the summed cost, uses it for `limitReached` and answers it as `spentUsd`. It writes nothing.

The budget and the last phase are checked before other reasons to stop, as today. A mission that has also failed a phase twice, or built red three times, therefore pauses at its budget first and stops with that other reason after a raise and a resume.

The notice that 80% of the budget is spent is sent once for each cap: `MissionNotices.record` names it `<missionId>:budget:<costCapUsd>` in place of `<missionId>:budget`, so that a mission with a raised budget gives it again for the new one.

### The rules of a change (US-002)

New `apps/api/src/fleet/missions/mission-limits.ts`:

```ts
export interface MissionLimits { costCapUsd: string; maxPhases: number; model: string; reviewModel: string | null }
export interface ChangeLimitsInput { costCapUsd?: number | string; maxPhases?: number; model?: string; reviewModel?: string }
export interface LimitChange { before: MissionLimits; after: MissionLimits; needsApproval: boolean }
/** `lastPhase` is the highest phase number the mission has claimed, 0 for none. */
export interface LimitProgress { spentUsd: string; lastPhase: number }

export function limitsOf(mission: MissionRecord): MissionLimits;
export function sameLimits(a: MissionLimits, b: MissionLimits): boolean;
export function planLimitChange(mission: MissionRecord, input: ChangeLimitsInput): LimitChange;
export function floorPassed(after: MissionLimits, before: MissionLimits, progress: LimitProgress): 'costCapUsd' | 'maxPhases' | null;
```

`planLimitChange` checks each given field with the rules of a start and throws `fleet.missions.input` with the field's name as the reason: `costCapUsd` through `isValidCostCapUsd`, stored with four decimal places; `maxPhases` a whole number within `MISSION_MAX_PHASES`; `model` through `checkModel`; `reviewModel` through `checkReviewModel`. `mission-input.ts` exports those two checks for it. The review model is compared with the model as both are after the change, so a new `model` that equals the review model is refused with the reason `reviewModel`. A mission whose `reviewModel` is null cannot get one: a given `reviewModel` is refused with the reason `reviewModel`, and its model changes without that comparison. A change after which nothing differs is refused with the reason `unchanged`.

`needsApproval` is true when the budget or the number of phases goes up, or when either model differs. One raise is enough: a change that raises one limit and lowers another needs approval as a whole.

`floorPassed` looks at the fields that differ between `before` and `after`: a budget below the spend answers `costCapUsd`, a number of phases below `lastPhase` answers `maxPhases`, and the budget is looked at first. A value equal to the spend or to `lastPhase` is allowed: the mission then pauses at its next step.

### The permission (US-002)

New project key `fleet.mission.extend`, risk `critical`, so that a person always decides. It joins `PENDING_SURFACE_KEYS` in `apps/api/src/permissions/catalog.ts`, because the system raises the request and no route declares it, and the `developer` system role beside `fleet.mission.start`. A migration appends it to a stored `developer` role that lists `fleet.mission.start`, and leaves the role alone when it already lists the new key, or excludes it, or excludes `fleet.mission.start`, by its own name or by `!fleet.mission.*`, `!fleet.*` or `!*`. The pattern is `prisma/migrations/20270219090000_developer_mission_keys/migration.sql`. `ASK_KEYS_BY_COMPONENT` in `approval-ask.service.ts` gains `'mission-change': 'fleet.mission.extend'`.

### Storing a change (US-003)

New table `FleetMissionChange`: `id`, `missionId` (foreign key, cascade), `before` and `after` as JSON of `MissionLimits`, `askedByType`, `askedById`, `approvalRequestId String?`, `approvedById String?`, `outcome String?`, `createdAt`, `settledAt DateTime?`, with an index on `missionId` and `createdAt`. The stored outcome is one of:

| Outcome | Meaning |
|---|---|
| null | waits for its approval |
| `applied` | the mission has the new values |
| `superseded` | a lower limit was applied while this change waited, and its request was cancelled |
| `terms_changed` | approved, but the mission's values were no longer those the request showed |
| `mission_ended` | approved, but the mission was no longer `RUNNING` or `PAUSED` |
| `floor_passed` | approved, but the mission had meanwhile spent more, or claimed more phases, than the new value allows |

`IMissionRepository` gains, with the types in `domain/mission.domain.ts`:

```ts
export type SettledOutcome = 'applied' | 'superseded' | 'terms_changed' | 'mission_ended' | 'floor_passed';
/** `not_approved` is only read, never stored. */
export type ChangeOutcome = SettledOutcome | 'not_approved';
export interface MissionChange {
  id: string; missionId: string; before: MissionLimits; after: MissionLimits;
  askedByType: 'USER' | 'AGENT'; askedById: string; approvalRequestId: string | null; approvedById: string | null;
  outcome: ChangeOutcome | null; createdAt: Date; settledAt: Date | null;
}
export type NewMissionChange = Pick<MissionChange, 'missionId' | 'before' | 'after' | 'askedByType' | 'askedById'>;

createChange(data: NewMissionChange): Promise<MissionChange>;
setChangeRequest(changeId: string, approvalRequestId: string): Promise<void>;
/** Newest first, at most 50. */
changes(missionId: string): Promise<MissionChange[]>;
/** The change that still waits for its approval, or null. */
openChange(missionId: string): Promise<MissionChange | null>;
/** Only while the change has no outcome; false when it has one. */
settleChange(changeId: string, outcome: SettledOutcome, settledAt: Date, approvedById?: string | null): Promise<boolean>;
setLimits(missionId: string, limits: MissionLimits): Promise<void>;
```

A change waits only while its request can still approve it. A request that was rejected, expired, cancelled or failed, or that retention has deleted, settles nothing in this table, so the two reads look at the request: a row without an outcome whose request is not `pending` or `approved` is read with the outcome `not_approved`, and `openChange` does not answer it.

### Asking for a change (US-003)

`POST /projects/:slug/fleet/missions/:id/limits` with `ChangeMissionLimitsDto` (the four optional fields of `ChangeLimitsInput`, `costCapUsd` a number) needs `fleet.mission.steer` and passes `ApprovalRouteGate` with that key and the variant `rest:fleet-mission.limits`, as the other steering routes do. It answers 200 with `MissionLimitsResultDto`, which is `{ mission: MissionDto, change: MissionChangeDto }`. `MissionChangeDto` holds `id`, `before`, `after`, `askedBy { type, id }`, `approvalRequestId`, `approvedById`, `outcome`, `createdAt` and `settledAt`.

New injectable `MissionChangesService` in `mission-changes.service.ts`, with `propose(projectId, missionId, input, actor, now?)`. In one transaction, under the mission's lock, in this order:

1. The mission is of the project, else 404 `fleet.missions.notFound`, and is `RUNNING` or `PAUSED`, else 409 `fleet.missions.state`.
2. `planLimitChange` checks the input.
3. `floorPassed`, with the summed cost of the jobs as the spend: 409 `fleet.missions.capBelowSpent` for the budget, 409 `fleet.missions.phasesBelowDone` for the phases.
4. A change that needs approval while another one waits: 409 `fleet.missions.changeOpen`, when the `before` of the waiting one still equals the mission's limits. Otherwise the waiting one can never apply: it is settled as `terms_changed`, its request is closed as in step 5, and the new change goes on.
5. A change without approval is stored as `applied`, the mission gets the new values, and a change that waits is settled as `superseded` when `ApprovalAskService.close` cancelled its request with the reason `mission_limits_changed`. When `close` answers null, somebody is deciding that request at this moment: its change is left alone and its approval finds other terms.
6. A change that needs approval is stored without an outcome, a request with the key `fleet.mission.extend`, the component `mission-change` and the asking principal as `onBehalfOf` is opened, and its id is stored with the change. The mission keeps its values.

Every accepted change writes an audit entry with the key `fleet.mission.steer` and an activity: `mission.limits_changed` when applied, `mission.limits_asked` when it waits.

New `MissionExtendCommand` in `mission-extend.command.ts`, registered by `MissionsModule` for `fleet.mission.extend` as `MissionStartCommand` is for its key. Its `parse` accepts only the shape below. Its `execute` comes with US-004; until then it throws, so that an approval cannot read as executed while nothing was applied.

The input of the request is:

```ts
export interface MissionExtendInput {
  missionId: string; changeId: string; mission: string; repository: string; spentUsd: string;
  before: MissionLimits; after: MissionLimits;
}
```

### Deciding a change (US-004)

`MissionExtendCommand.execute` runs in the approval's transaction and locks the mission. A mission that is gone answers `mission_ended` and nothing is written. Else it looks at these in order, and the first that holds is the outcome and leaves the mission as it is: the mission is neither `RUNNING` nor `PAUSED` (`mission_ended`); its limits differ from `before` (`terms_changed`); `floorPassed` with the summed cost of its jobs is not null (`floor_passed`). Otherwise the outcome is `applied` and the mission gets `after`. `settleChange` comes first and `setLimits` only follows when it answered true: a change that already has an outcome answers false there, its mission is not touched, and the outcome of the result is null. The stored result of the request is `{ applied: boolean, outcome: SettledOutcome | null }`, so the request itself says when nothing changed.

An applied change writes an audit entry with the key `fleet.mission.extend` and the activity `mission.limits_changed` in the name of the approver. The state of the mission does not change: an approved raise does not resume a paused mission.

`MissionDetailDto` gains `changes: MissionChangeDto[]`, newest first.

### What a new value reaches

Applies to: US-003, US-004.

The next phase or review that is dispatched uses the new values, because the engine reads the mission at each step. A job that is queued or running keeps the model and the budget it was dispatched with. So does the one that the engine is dispatching while the change is applied.

A review is dispatched in two steps: `stopAtCap` in `mission-checkpoint.service.ts` reads the mission again under its lock, and `dispatchReview` then uses an older copy for the review's budget and model. A raise between the two could give a budget of zero or less. `stopAtCap` therefore answers the mission it read, or null when nothing may be dispatched, and the dispatch uses that one (US-004).

### The client and the rules of the form (US-005)

`useFleetMissions(slug)` gains `changeLimits(missionId: string, body: MissionLimitsBody): Promise<MissionWrite<MissionLimitsResult>>`, a `POST` to the route above. `lib/fleet-missions.ts` gains `MissionLimitsDto` (`costCapUsd` a string, `maxPhases`, `model`, `reviewModel` or null), `MissionChangeDto` as the API answers it, and `MissionLimitsResult`, which is `{ mission: MissionDto; change: MissionChangeDto }`. Its `MissionDetailDto` gains the optional fields `limitReached` and `changes`, optional because a newer web can read an older API.

New `apps/web/lib/mission-limits.ts`:

```ts
export interface MissionLimitsValues { costCapUsd: number; maxPhases: number; model: string; reviewModel: string }
export interface MissionLimitsBody { costCapUsd?: number; maxPhases?: number; model?: string; reviewModel?: string }
export function buildMissionLimitsSchema(t: (key: string) => string, mission: MissionDetailDto): z.ZodType<MissionLimitsValues>;
/** Only the fields that differ from the mission's. */
export function toMissionLimitsBody(values: MissionLimitsValues, mission: MissionDetailDto): MissionLimitsBody;
export function limitsNeedApproval(values: MissionLimitsValues, mission: MissionDetailDto): boolean;
```

The schema repeats the API's rules with texts under `fleet.missions.limits.errors`. In full:

- A higher budget, more phases, or another build or review model needs approval, one of them is enough. A lower budget and fewer phases do not.
- The review model names a provider with a `/` and is not the build model, both as they are after the change, the option in square brackets aside.
- For a mission whose `reviewModel` is null the form's value is the empty text: the schema does not check it, `limitsNeedApproval` ignores it, and `toMissionLimitsBody` never holds `reviewModel`.
- A budget equal to the spend, and as many phases as the highest phase number, are allowed.

The two floors apply only to a field whose value differs from the mission's: a phase can overshoot the budget, and a mission that spent more than its cap must still be able to change its phases or a model. The rules it shares with `mission-start.ts` are exported from there, not written twice.

### The limits on the mission's page (US-006)

New `components/fleet/missions/MissionLimits.vue`, placed on the mission's page after `MissionSteer`:

- **Change limits**, a button for a viewer with `fleet.mission.steer` while the mission is `RUNNING` or `PAUSED`. It opens a form with the present budget, phases, build model and review model as plain fields, without model suggestions. A mission without a review model has no field for one.
- **Cancel** closes the form and sends nothing.
- **The rules** are those of `lib/mission-limits.ts`: `buildMissionLimitsSchema` checks the values, `limitsNeedApproval` chooses the text of the button, and the submit calls `changeLimits` of `useFleetMissions` with what `toMissionLimitsBody` answers.
- **One snapshot:** the form keeps the mission as it was when it opened, and the schema, the text of the button and the body all compare with that copy. The page reads the mission again every 15 seconds, and a value that somebody else changed meanwhile must not be sent back to its old one.
- The form's button reads `fleet.missions.limits.ask` while the values need approval, and `fleet.missions.limits.save` while they do not. It is disabled while nothing differs and while a request runs.
- After an accepted change the form closes and the page reads the mission again. A refusal shows the API's text through `extractApiError` and keeps what was typed. A pending answer of the gate shows a link to that request.
- **A change that waits** is shown with its old and new values and a link to its request.
- **History:** the other changes, newest first: what changed from what to what, when, who asked and who approved, and the outcome in words, `fleet.missions.limits.outcome.<outcome>`. A person is shown by the name that `useProjectMemberNames` gives, else by the id.

`MissionSteer.vue` disables Resume while `limitReached` is `budget` or `max_phases`, and says that the limit must be raised first. A mission that is `PAUSED` with the stop reason `budget` or `max_phases` and whose `limitReached` is null shows `fleet.missions.detail.limitRaised`: the limit was raised, and Resume goes on.

### A form follows the language (US-005, US-006)

`MissionStartForm.vue` builds its schema once, so messages that a schema fixed at that moment stay in the old language after the person switches it. Both forms of missions give vee-validate a computed schema, as `ApprovalPolicyDialog.vue` does. vee-validate then checks the fields that were already validated again, with the new texts.

### Failure Handling

Applies to: US-003, US-004, US-006.

- A request that cannot be opened fails the whole transaction: no change is stored and the mission keeps its values.
- Two changes at the same moment are taken one after the other under the mission's lock, so only one of two raises can wait.
- An approval that comes too late changes nothing, and says so in its result and in the change's outcome.
- A refused change keeps what the person typed.

### Integration

Applies to: US-001, US-002, US-003, US-004.

Symbols this feature changes. The baselines only locate the code:

- **`MissionNotices.record`**. Baseline: names a budget notice `<missionId>:budget`. Target: `<missionId>:budget:<costCapUsd>` (US-001).
- **`checkModel` and `checkReviewModel`** in `mission-input.ts`. Baseline: private to the file. Target: exported, unchanged (US-002).
- **`MissionRouteCommands`**. Baseline: three constructor parameters. Target: a fourth, `changes: MissionChangesService` (US-003). **`ProjectMissionsController`** keeps its constructor: the route runs through the gate.
- **`MissionsService.detail`**. Baseline: answers `mission`, `phases`, `items`, `checkpoints`, `overview`. Target: also `limitReached` (US-001) and `changes` (US-004).
- **`MissionsModule`**. Target: provides `MissionChangesService` and `MissionExtendCommand`, which it registers in `onModuleInit` (US-003). The `execute` of the command comes with US-004.

Used as they are: `ApprovalAskService.open` and `close`, `ApprovalRouteGate`, `IMissionRepository.sumCost`, `IMissionRepository.overviews`, `MissionWrite`, `inboxHref`, `MISSION_BUTTON_CLASS`, `useProjectMemberNames`.

## Out of Scope

- Changing the merge term, the plan path, the protected paths or the minutes per phase of an existing mission.
- Changing the limits of a `PENDING` mission. A person rejects the start and starts again.
- Giving a review model to a mission that has none.
- Resuming a mission by itself after an approved raise.
- Reviving a mission that stopped with `budget` or `max_phases` before this feature.
- A CLI command for changing limits. `koda fleet mission show` already prints the present values.
- Changing the model or the budget of a job that is queued or running.
- Missions in the "Needs you" group of the home page, clearing notifications, and comments on pull requests. That is the next feature.
- A notification for an applied, refused or superseded change. The approval request itself notifies its approvers.
- Cancelling the approval request of a waiting change when its mission stops or completes. Its approval then changes nothing.
- A special preview of the request in the approval inbox. The generic one shows its fields.
- Changes to the runner and to the fleet protocol.
- US-001 only: a budget notice that was sent under the old name before the upgrade. The mission may give it once more for the same cap.
- US-004 only: a raise approved for a mission that stops with another reason after its resume. Nobody checks that before the approval.
- US-003 only: more than 50 changes in the history of one mission.
- Editing `docs/guides/missions.md` and the changeset file: a person writes them after the run, no story does.

## Stories

Six stories, one capability: a mission's limits can change.

### US-001: Pause at a limit

Workdir: `apps/api`

No dependencies.

Change `nextStep` and the two other cap checks, add `limitReached`, refuse a resume at a limit, show the limit in the detail, and name the budget notice by its cap. Add `fleet.missions.limitReached` to the `en` and `zh` files of the API. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the new field.

### US-002: The rules of a change and its permission

Workdir: `apps/api`

Depends on US-001.

Add `mission-limits.ts`, the key `fleet.mission.extend` with its role and migration, and its ask component. Update the role matrix snapshot `src/permissions/__snapshots__/role-matrix.json` the way its spec says.

### US-003: Ask for a change

Workdir: `apps/api`

Depends on US-002.

Add the table with one migration, the repository methods, `MissionChangesService`, the route with its command variant and DTOs, and the three refusal texts in both languages. `ApprovalAskService.open` needs a registered command for its key, so this story also adds `MissionExtendCommand` with `parse` and registers it with an `execute` that throws; US-004 replaces that, so no test pins it. Run `bun run generate:spec`.

### US-004: Decide a change

Workdir: `apps/api`

Depends on US-003.

Write `execute` and the result of `MissionExtendCommand`, with their cases added to `mission-extend.command.spec.ts`, which US-003 created and this story may change. Let the dispatch of a review use the mission it has just read, and show the changes in the detail. Run `bun run generate:spec`.

### US-005: The client and the rules of the form

Workdir: `apps/web`

Depends on US-004.

Add the composable function, the DTO mirrors, `lib/mission-limits.ts` with the texts under `fleet.missions.limits.errors` in both languages, and the computed schema of the start form.

### US-006: The limits on the mission's page

Workdir: `apps/web`

Depends on US-005.

Add `MissionLimits.vue`, place it on the page, change `MissionSteer.vue`, and add the texts under `fleet.missions.limits`, `fleet.missions.steer` and `fleet.missions.detail` in both languages.

### Context Files

**US-001**
- `apps/api/src/fleet/missions/mission-rules.ts` — `nextStep`
- `apps/api/src/fleet/missions/mission-advance.service.ts` — `recoverClaim`, `claimNext` and `lockRefreshed`
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — `stopAtCap` and `dispatchReview`
- `apps/api/src/fleet/missions/missions.service.ts` — `resume`, `move` and `detail`
- `apps/api/src/fleet/missions/mission-notices.ts` — the name of a notice

**US-002**
- `apps/api/src/fleet/missions/mission-input.ts` — the checks to reuse
- `apps/api/src/permissions/catalog.ts` — the key, its scope, its risk and `PENDING_SURFACE_KEYS`
- `apps/api/src/permissions/system-roles.ts` — the `developer` role
- `apps/api/src/approvals/approval-ask.service.ts` — `ASK_KEYS_BY_COMPONENT`
- `apps/api/test/integration/permissions/developer-mission-keys-migration.integration.spec.ts` — the pattern for testing the migration

**US-003**
- `apps/api/src/fleet/missions/missions.service.ts` — `insert` opens an ask, `stop` closes one
- `apps/api/src/fleet/missions/mission-route.commands.ts` — the variants of the steering routes
- `apps/api/src/fleet/missions/project-missions.controller.ts` — where the route goes
- `apps/api/src/fleet/missions/prisma-mission.repository.ts` — `UNAPPROVED` reads the state of a request
- `apps/api/test/integration/fleet/missions/missions-routes.integration.spec.ts` — the harness for the route

**US-004**
- `apps/api/src/fleet/missions/mission-extend.command.ts` — created by US-003
- `apps/api/src/fleet/missions/mission-start.command.ts` — the pattern of the command
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — `stopAtCap` and `dispatchReview`
- `apps/api/src/fleet/missions/missions.service.ts` — `detail`
- `apps/api/src/fleet/missions/dto/mission.dto.ts` — `MissionDetailDto`

**US-005**
- `apps/web/lib/mission-start.ts` — the shared rules
- `apps/web/composables/useFleetMissions.ts` — `write` and the other calls
- `apps/web/lib/fleet-missions.ts` — the DTO mirrors
- `apps/web/components/fleet/missions/MissionStartForm.vue` — the schema to make computed
- `apps/web/components/approvals/ApprovalPolicyDialog.vue` — a computed schema

**US-006**
- `apps/web/pages/[project]/missions/[id].vue` — the page
- `apps/web/components/fleet/missions/MissionSteer.vue` — the buttons
- `apps/web/components/fleet/missions/MissionStartForm.vue` — the form pattern
- `apps/web/lib/mission-limits.ts` — created by US-005
- `apps/web/composables/useFleetMissions.ts` — `changeLimits`, extended by US-005

### Creates

**US-002**
- `apps/api/src/fleet/missions/mission-limits.ts` — the rules of a change
- `apps/api/src/fleet/missions/mission-limits.spec.ts` — their tests
- `apps/api/test/integration/permissions/developer-mission-extend-key-migration.integration.spec.ts` — the migration's tests

**US-003**
- `apps/api/src/fleet/missions/mission-changes.service.ts` — asking for a change
- `apps/api/src/fleet/missions/mission-extend.command.ts` — the command of the request
- `apps/api/src/fleet/missions/mission-extend.command.spec.ts` — the command's tests, first for `parse`
- `apps/api/test/integration/fleet/missions/mission-limits.integration.spec.ts` — the route against PostgreSQL

**US-005**
- `apps/web/lib/mission-limits.ts` — the rules of the form
- `apps/web/tests/lib/mission-limits.spec.ts` — the tests of the rules

**US-006**
- `apps/web/components/fleet/missions/MissionLimits.vue` — the section
- `apps/web/tests/components/mission-limits.spec.ts` — the tests of the section

### Modifies

**US-001**
- `apps/api/src/fleet/missions/mission-rules.spec.ts` — expects a stop with `budget` and with `max_phases`, five assertions. They become a pause with the same reason; the order of the checks that the tests pin stays.
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — three tests expect the state `STOPPED` with the reason `budget`. The state is `PAUSED`, the reason the same.
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — expects `STOPPED` with `budget` when no review can be paid. The state is `PAUSED`, and the checkpoint stays open.
- `apps/api/src/fleet/missions/mission-checkpoint.notices.spec.ts` — expects a notice of the kind `stopped` with the reason `budget`. Its kind is `paused`.
- `apps/api/src/fleet/missions/mission-notices.spec.ts` — pins the notice name `m1:budget`. It ends with the cap, `m1:budget:3.0000`.
- `apps/api/src/fleet/missions/mission-advance.notices.spec.ts` — pins the notice name `m1:budget`. It ends with the cap of its mission.
- `apps/api/test/integration/fleet/missions/mission-engine.integration.spec.ts` — pins the notice name and `eventId` that end in `:budget`. Both end with the cap, `:budget:3.0000`.
- `apps/api/src/fleet/missions/missions.service.spec.ts` — its store double has no `sumCost` and no `checkpoints`, which a resume now reads. It gains both, with the cost `0.0000` and no checkpoints.

**US-002**
- `apps/api/src/permissions/catalog.spec.ts` — its closed lists of keys, scopes, critical keys and floored keys lack `fleet.mission.extend`. The key joins each beside `fleet.mission.start`.
- `apps/api/src/permissions/test-helpers/permission-contract.spec.ts` — its closed set of pending keys lacks `fleet.mission.extend`. The key joins it.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the stored matrix of roles and keys lacks the new key. Every role gets the value it has for `fleet.mission.start`.
- `apps/api/src/permissions/role-matrix.spec.ts` — pins 298 keys in each row of the matrix. The new key makes it 299.
- `apps/api/src/approvals/approval-ask.service.spec.ts` — its closed map of components lacks `mission-change`. The entry `'mission-change': 'fleet.mission.extend'` joins it.

**US-003**
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — its closed list of the operations that can answer 202 lacks the new route, and it pins their number as 182. The POST of a mission's limits joins the list and the number is 183.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — pins 182 gated routes. The new route makes it 183.

**US-006**
- `apps/web/tests/pages/fleet-mission-detail.spec.ts` — counts three buttons on the page of a paused mission for a viewer who may steer and answer. Change limits makes it four.

### Seams

- US-001 to US-006: `limitReached` of the detail route decides whether the page offers Resume.
- US-002 to US-003 and US-004: `planLimitChange` and `floorPassed` are reached from `POST .../limits` and from the decision on a request.
- US-003 to US-004: the request that `propose` opens is executed by `MissionExtendCommand` through `POST /api/approvals/:id/decisions`.
- US-005 to US-006: the submit of the form calls `changeLimits` with what `toMissionLimitsBody` answers.
- US-004 to US-006: `changes` of the detail route feeds the waiting change and the history.

## Acceptance Criteria

### US-001

1. [unit] `nextStep` answers `{ do: 'pause', reason: 'budget' }` for a mission whose spend equals its cap after a green phase.
2. [unit] `nextStep` answers `{ do: 'pause', reason: 'max_phases' }` when the last phase is green, has the number `maxPhases` and no checkpoint is due.
3. [unit] `MissionAdvanceService.advance` pauses a mission at its cap with the reason `budget` when a claimed phase without a job is recovered, and leaves the outcome of that phase null.
4. [unit] `MissionAdvanceService.advance` for an open checkpoint whose review cannot be paid any more pauses the mission with the reason `budget`, and the checkpoint has no outcome.
5. [unit] That pause records one notice `{ kind: 'paused', reason: 'budget', detail: null }`.
6. [unit] `limitReached` answers `budget` for a mission that a person paused, with a spend at its cap and an open checkpoint that has no `reviewJobId`.
7. [unit] `limitReached` answers `budget` for a `PAUSED` mission with a spend at its cap whose last phase has neither an outcome nor a `jobId`.
8. [unit] `limitReached` answers null for a `PAUSED` mission with the stop reason `max_phases` whose `maxPhases` is now above its last phase number.
9. [unit] `limitReached` answers null for a `STOPPED` mission whose spend equals its cap.
10. [integration] `POST /projects/:slug/fleet/missions/:id/resume` for a mission paused with `budget` whose jobs cost its cap answers 409 with `fleet.missions.limitReached`, and the mission stays `PAUSED`.
11. [integration] The same request answers 200 with the state `RUNNING` once the cap in the database is above that cost.
12. [integration] `POST /projects/:slug/fleet/missions/:id/resume` for a mission paused at its last phase answers 409 with `fleet.missions.limitReached`.
13. [integration] `GET /projects/:slug/fleet/missions/:id` for a paused mission whose stored spend is below its cap and whose jobs have cost the cap answers `limitReached: 'budget'` and the cost of the jobs as `spentUsd`.
14. [integration] The same request answers `limitReached: null` for a mission that a person paused below its cap.
15. [unit] A mission whose cap went from 3 to 10 USD after its first budget notice records budget notices with the `noticeId` `m1:budget:3.0000` and then `m1:budget:10.0000`, when its spend passes 2.4 and later 8 USD.

### US-002

1. [unit] `planLimitChange` with a budget below the present one answers `needsApproval: false` and `after.costCapUsd` with four decimal places.
2. [unit] `planLimitChange` answers `needsApproval: true` for a higher budget, for more phases, for another `model` and for another `reviewModel`, each given alone.
3. [unit] `planLimitChange` with a higher budget and fewer phases answers `needsApproval: true`, and `after` holds both.
4. [unit] `planLimitChange` whose fields all equal the present values throws `fleet.missions.input` with the reason `unchanged`, and so does an input without fields.
5. [unit] `planLimitChange` throws `fleet.missions.input` with the name of the field as the reason for the budgets 0, 1000.01 and 1.23456, and for the phases 0, 201 and 2.5.
6. [unit] `planLimitChange` with the `model` `openai/x[high]` for a mission whose review model is `openai/x` throws `fleet.missions.input` with the reason `reviewModel`.
7. [unit] `planLimitChange` that gives a `reviewModel` to a mission without one throws `fleet.missions.input` with the reason `reviewModel`.
8. [unit] `planLimitChange` changes the `model` of a mission without a review model and keeps `after.reviewModel` null.
9. [unit] `floorPassed` answers `costCapUsd` for a lowered budget of 1.9999 with a spend of 2.0000, and null for one of 2.0000.
10. [unit] `floorPassed` answers `maxPhases` for fewer phases than `lastPhase`, and null for as many.
11. [unit] `floorPassed` answers `costCapUsd` when both floors are passed.
12. [unit] `floorPassed` answers null for a raised number of phases when the budget did not change and the spend is above it.
13. [unit] `findCatalogEntry('fleet.mission.extend')` answers an entry with the scope `project`, the risk `critical` and the approval floor `human`.
14. [integration] The migration appends `fleet.mission.extend` once to a `developer` role that lists `fleet.mission.start`, also when it runs twice.
15. [integration] The migration leaves the role unchanged when it lists `fleet.mission.start` together with any one of `fleet.mission.extend`, `!fleet.mission.extend`, `!fleet.mission.start`, `!fleet.mission.*`, `!fleet.*` and `!*`.

### US-003

1. [integration] `POST /projects/:slug/fleet/missions/:id/limits` with a lower budget answers 200 with that `costCapUsd` in `mission` and `change.outcome` `applied`, and opens no approval request.
2. [integration] The same route with a higher budget answers 200 with the old `costCapUsd` in `mission`, `change.outcome` null and `change.approvalRequestId` of a pending request with the key `fleet.mission.extend` and the required mode `human`.
3. [integration] The input of that request holds `before` and `after` with all four values, the mission's name, the repository as `owner/name` and the spend.
4. [integration] A second raise while the first waits answers 409 with `fleet.missions.changeOpen`.
5. [integration] After the waiting request is rejected, a new raise answers 200, and `IMissionRepository.changes` reads the first change with the outcome `not_approved`.
6. [integration] A lower limit while a raise waits is applied, the waiting change gets the outcome `superseded`, and its request has the status `cancelled`.
7. [integration] A budget below what the mission's jobs have cost answers 409 with `fleet.missions.capBelowSpent`.
8. [integration] Fewer phases than the number of the phase that is running answers 409 with `fleet.missions.phasesBelowDone`.
9. [integration] A change of a `PENDING` mission and of a `STOPPED` one answers 409 with `fleet.missions.state`.
10. [integration] A member without `fleet.mission.steer` gets 403, and the id of a mission of another project gives 404 with `fleet.missions.notFound`.
11. [integration] Two raises sent at the same moment leave one change that waits and one pending request.
12. [integration] When `ApprovalAskService.open` throws, no `FleetMissionChange` row exists and the mission keeps its values.
13. [integration] An applied change writes the activity `mission.limits_changed` and a raise that waits writes `mission.limits_asked`, each with an audit entry under `fleet.mission.steer`.
14. [unit] `MissionExtendCommand.parse` accepts its own output, and throws for an input whose `after` has no `maxPhases`.
15. [unit] `MissionChangesService.propose` with a lower limit applies it and leaves the waiting change without an outcome when `ApprovalAskService.close` answers null, and a raise asked for after that is accepted and settles that change as `terms_changed`.

### US-004

1. [integration] Approving the request of a raise through `POST /api/approvals/:id/decisions` gives the mission the values of `after`, and the change the outcome `applied` with the approver's id and a `settledAt`.
2. [integration] The mission of that approval is still `PAUSED` when it was paused at its budget, and a resume then answers 200.
3. [integration] An agent that holds `fleet.mission.extend` and `approval.decide@fleet.mission.extend` gets 403 when it decides that request, and the mission keeps its values.
4. [unit] `MissionExtendCommand.execute` for a mission in the state `STOPPED` changes no limit and answers `{ applied: false, outcome: 'mission_ended' }`.
5. [unit] `MissionExtendCommand.execute` for a mission whose `model` differs from `before.model` changes no limit and answers `{ applied: false, outcome: 'terms_changed' }`.
6. [unit] `MissionExtendCommand.execute` for a change that lowers the budget below what the jobs have cost by now answers `{ applied: false, outcome: 'floor_passed' }` and changes no limit.
7. [unit] `MissionExtendCommand.execute` for a mission that is `STOPPED` and whose limits differ from `before` answers the outcome `mission_ended`.
8. [unit] `MissionExtendCommand.execute` for a change that already has an outcome calls `setLimits` not once and answers `applied: false`.
9. [integration] The approval request of a change that was not applied has the status `executed` and the result `{ applied: false, outcome: 'mission_ended' }` after its mission was stopped.
10. [integration] An applied change writes an audit entry with the key `fleet.mission.extend` and the activity `mission.limits_changed` with the approver as its actor.
11. [integration] `GET /projects/:slug/fleet/missions/:id` answers `changes` newest first, each with `before`, `after`, `askedBy`, `approvedById` and `outcome`.
12. [integration] After an approved change of `model` and budget, the next phase that the engine dispatches runs with the new model and with a job budget of the new cap less the spend.
13. [integration] After an approved change of `reviewModel`, the next review that the engine dispatches runs with that model.
14. [unit] A review dispatched after the cap was raised between the engine's first read and `stopAtCap` gets a `maxCostUsd` of the raised cap less the spend.

### US-005

1. [unit] `useFleetMissions(slug).changeLimits` posts the body to `/projects/<slug>/fleet/missions/<id>/limits` and answers `{ kind: 'done', value }`.
2. [unit] `toMissionLimitsBody` answers only `{ maxPhases: 12 }` when that is the only value that differs from the mission's.
3. [unit] `limitsNeedApproval` answers false for a lower budget, and true for a lower budget with another model and for more phases alone.
4. [unit] The schema of `buildMissionLimitsSchema` refuses a lowered budget below the mission's spend with the text of `fleet.missions.limits.errors.costCapBelowSpent`.
5. [unit] The schema refuses fewer phases than the mission's highest phase number with the text of `fleet.missions.limits.errors.maxPhasesBelowDone`.
6. [unit] The schema accepts another number of phases with an unchanged budget of 10 for a mission that has spent 10.30.
7. [unit] The schema refuses a review model that equals the build model, an option in square brackets aside, with the text of `fleet.missions.limits.errors.reviewModel`.
8. [unit] The schema accepts another build model for a mission whose `reviewModel` is null.
9. [unit] `MissionStartForm.vue` with a refused name shows the Chinese text of `fleet.missions.start.errors.name` after the language changes from English to Chinese.
10. [unit] `en.json` and `zh.json` both have a text for `costCapUsd`, `costCapBelowSpent`, `maxPhases`, `maxPhasesBelowDone`, `model` and `reviewModel` under `fleet.missions.limits.errors`.
11. [unit] For a mission whose `reviewModel` is null, `toMissionLimitsBody` with only another budget answers a body with only `costCapUsd`, and `limitsNeedApproval` answers false for a lower budget.

### US-006

1. [unit] The mission's page shows the button Change limits of `MissionLimits.vue` to a viewer with `fleet.mission.steer` for a `RUNNING` mission.
2. [unit] `MissionLimits.vue` shows no change button to a viewer who may not steer, and none for a `STOPPED` mission.
3. [unit] The form of `MissionLimits.vue` has no review model field for a mission whose `reviewModel` is null.
4. [unit] The submit button of `MissionLimits.vue` reads `fleet.missions.limits.ask` after the budget was raised and `fleet.missions.limits.save` after it was lowered.
5. [unit] Changing only the budget from 10 to 20 and submitting calls `changeLimits` with `('m1', { costCapUsd: 20 })`.
6. [unit] When the mission's budget changes from 10 to 20 while the form is open and the person then changes only the build model, `changeLimits` gets a body with only `model`.
7. [unit] Two clicks on that button while the first request runs call `changeLimits` once.
8. [unit] A refused change shows the API's text in `MissionLimits.vue` and keeps the typed budget.
9. [unit] A pending answer of `changeLimits` shows a link to that approval request.
10. [unit] A change in `mission.changes` without an outcome is shown with its old and new budget and a link to its approval request.
11. [unit] A change with the outcome `applied` is shown with the names of who asked and who approved, and with the id in place of a name that is not known.
12. [unit] `MissionSteer.vue` disables Resume and shows `fleet.missions.steer.raiseFirst` while `limitReached` is `budget` or `max_phases`, and enables Resume when it is null.
13. [unit] The mission's page shows `fleet.missions.detail.limitRaised` for a `PAUSED` mission with the stop reason `budget` or `max_phases` and a `limitReached` of null, and does not when `limitReached` is absent.
14. [unit] `en.json` and `zh.json` both have a text under `fleet.missions.limits.outcome` for `applied`, `superseded`, `terms_changed`, `mission_ended`, `floor_passed` and `not_approved`.
15. [unit] An error that the form of `MissionLimits.vue` shows changes to the Chinese text after the language changes from English to Chinese.
