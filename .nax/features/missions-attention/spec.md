# SPEC: Missions that need you

UI impact: changes

## Summary

A mission that needs a person shows in "Needs you" on the home page. Its notifications clear once the need is gone. After each checkpoint koda posts what the review found as a comment on the mission's pull request.

## Motivation

A mission waits silently today unless the person reads its notification or opens the Missions page. A notification stays unread after the question was answered or the mission resumed, so the bell counts needs that no longer exist. Whoever reads the pull request on GitHub does not see that koda reviewed it or what it found: the findings are only on the mission's page.

## Design

### Background

Applies to: background.

Approved design: `docs/superpowers/specs/2026-12-29-missions-from-web-design.md`, sections 4.3, 4.4 and 4.5. This spec is self-contained. The API's missions live in `apps/api/src/fleet/missions/`, the home route in `apps/api/src/home/`, notifications in `apps/api/src/notifications/`, the home page's card list in `apps/web/components/home/HomeNeedsYou.vue`. The runner, the fleet protocol and the CLI are not changed.

### Which missions need you (US-001)

An **open item** is a mission item, a question or a "needs a person" one, whose `answer` is null.

A mission needs a person when one of these holds:

1. It is `RUNNING` or `PAUSED` and has at least one open item.
2. It is `PAUSED` by koda: its `stopReason` or its `stopDetail` is not null. A pause by a person, and one that follows a person's cancel of a phase job, stores null in both.

A mission that was paused at a limit stays in the group after its limit was raised, because somebody still has to resume it. A `PENDING` mission is not in it: its start request is already among the approvals.

`HomeService.snapshot` reads these missions for the caller's projects in which the caller holds `fleet.mission.read`, which it asks from `PermissionService.effectiveKeys({ type: 'USER', id }, { projectId })` for each project of `findProjects`. `IHomeRepository` gains:

```ts
/** PAUSED before RUNNING, then newest created first, then by id descending. */
findMissionsNeedingYou(projectIds: string[], take: number): Promise<HomeMissionRow[]>;
countMissionsNeedingYou(projectIds: string[]): Promise<number>;
```

`HOME_LIMITS` gains `missions: 8`. In `home.types.ts`:

```ts
export interface HomeMissionRow {
  id: string; projectId: string; name: string; state: 'RUNNING' | 'PAUSED';
  stopReason: string | null; stopDetail: string | null; openItems: number; createdAt: Date;
  project: { slug: string };
}
export interface HomeMissionView {
  id: string; projectId: string; projectSlug: string; name: string; state: 'RUNNING' | 'PAUSED';
  /** Why koda paused it; both null for a mission that only has open items. */
  reason: string | null; detail: string | null; openItems: number;
}
```

`HomeView.needsYou` and `HomeNeedsYouDto` gain `missions: HomeMissionView[]` and `missionsTotal: number`, the exact count behind the cap. `attentionJobs` of a project does not count missions.

### The card on the home page (US-002)

The mock is `.nax/features/missions-attention/mocks/home.html`. Where the mock and this text differ, this text decides.

`HomeNeedsYou.vue` gains a fourth card, Missions, after Attention jobs, built like the others: title with the total, an empty text, one row per mission. A row links to `/<projectSlug>/missions/<id>` and shows the name, the project's slug, the state as `MissionChip`, and why it is there:

- the reason in words, `fleet.missions.stopReason.<reason>`, or `humanizeCode(reason)` when that text does not exist;
- without a reason, the `detail` when there is one;
- `home.missions.openItems` with the number, when `openItems` is above 0. A row can show a reason and open items together.

The four cards stand in one column on a phone and in two from the `lg` width on. The text `home.needsYouEmpty` shows only when all four totals are 0.

`HomeNeedsYou` in `lib/home-types.ts` gains `missions` and `missionsTotal` as optional fields, because a newer web can read an older API. Absent, they count as an empty list and 0.

### Which notices clear (US-003, US-004)

An open item is a mission item of either kind whose `answer` is null. Three kinds of notices of a mission ask something of a person, and clear when that is over:

| Kind | Over when |
|---|---|
| `items` | every item it announced has an answer, or the mission is `STOPPED` or `COMPLETED` |
| `paused` | the mission is not `PAUSED` |
| `budget` | the mission is `STOPPED` or `COMPLETED` |

`stopped`, `completed`, `merged` and `to_merge` are news. They never clear, and koda keeps no row for them.

A new table `FleetMissionNotice` holds one row for each notice of the three kinds: `id` (the `noticeId`), `missionId` (foreign key, cascade), `kind`, `itemIds String[]`, `createdAt`, `closedAt DateTime?`, with an index on `missionId` and `closedAt`.

New injectable `MissionNoticeTracker` in `apps/api/src/notifications/fleet/mission-notice-tracker.service.ts`, over a repository `MissionNoticesRepository`. Both live in a small new module, `MissionNoticeStoreModule` in `mission-notice-store.module.ts` beside them, which imports only `PrismaModule`, provides `NotificationsRepository` for itself, and exports `MissionNoticeTracker` alone. `MissionsModule` and `NotificationsModule` both import it. Fleet modules never import `NotificationsModule`, and this keeps it so, as `BudgetStoreModule` does for budgets. The repository is a deliberate exception to the rule that a new repository extends `AbstractPrismaRepository`, like `FleetHealthAlertsRepository` beside it, because each of its methods is a filtered write or raw SQL:

```ts
export type TrackedNoticeKind = 'items' | 'paused' | 'budget';
export interface TrackedNotice { id: string; missionId: string; kind: TrackedNoticeKind; itemIds: string[] }
export interface MissionFacts { state: 'PENDING' | 'RUNNING' | 'PAUSED' | 'STOPPED' | 'COMPLETED'; openItemIds: readonly string[] }

/** The table above. An `items` notice without item ids is over only when the mission has ended. */
export function noticeOver(notice: TrackedNotice, facts: MissionFacts): boolean;

open(notice: TrackedNotice): Promise<void>;
closeOver(missionId: string, facts: MissionFacts, now: Date): Promise<number>;
isClosed(noticeId: string): Promise<boolean>;
```

- `open` changes nothing when a row with that id exists: a budget notice has the same id each time the mission's cap returns to an earlier value.
- `closeOver` first sets `closedAt` on the open rows of the mission that `noticeOver` calls over, then resolves their notifications through `NotificationsRepository.resolveBySource('fleet_mission', ids, now)`, and answers how many rows it closed. The order matters: a delivery that waits for the row must find it closed. It opens no transaction: the caller runs it in the one that changes the mission.
- `isClosed` answers false for an id without a row, which is a notice that never clears or one from before the upgrade.

### Keeping a notice (US-003)

`MissionNotices.record(mission, notice, itemIds?: readonly string[])` also calls `open` for the three kinds, in the caller's transaction, with the ids of the items for an `items` notice. The payload of the outbox event does not change. `IMissionRepository.addItems` answers the stored items with their ids, `Promise<MissionItem[]>`, in the order given, and `MissionAdvanceService.settle` hands those ids to the notice.

A notification can be written after its need is gone, because the outbox delivers later. `FleetMissionNoticeSubscriber` therefore asks `isClosed` after `NotificationWriter.deliver`, in a transaction, and resolves the notification when the answer is true. `isClosed` reads the row `FOR SHARE`, so that a close in flight is waited for. `FleetHealthAlertSubscriber` does the same for health alerts.

### Closing a notice (US-004)

New `MissionNotices.closeOver(missionId: string, now?: Date): Promise<void>`. It reads the mission's state and its open items from `IMissionRepository` and calls `MissionNoticeTracker.closeOver`. It is called inside the transaction that makes the change, after the change is written and before a new notice of that change is recorded:

- `MissionsService.resume`, `stop` and `answer`;
- `MissionAdvanceService.end`, when it moves a mission to `STOPPED` or `COMPLETED`.

`MissionCheckpointService` only ever pauses a mission, which clears nothing, so it does not call it.

Resolving a notification also marks it read, as `resolveBySource` does for health alerts today. The bell and the notifications page already show a resolved notification.

### The comment on the pull request (US-005)

New `apps/api/src/fleet/missions/checkpoint-comment.ts`, pure:

```ts
export const CHECKPOINT_COMMENT_MAX_CHARS = 60_000;
/** `<!-- koda-mission-checkpoint:<id> -->`, invisible on GitHub. */
export function checkpointMarker(checkpointId: string): string;
/** One line of foreign text as a Markdown code span that nothing inside can end. */
export function codeSpan(text: string): string;
export function checkpointComment(mission: Pick<MissionRecord, 'name'>, checkpoint: CheckpointRecord): string;
```

The comment is in English:

```
<!-- koda-mission-checkpoint:ck1 -->
**koda checkpoint 2: findings**

- Mission `search`, up to phase 5
- Reviewed commit `3f2a9c1b7d4e...`
- CI: red
- Not merged: `no CI for the reviewed commit`

Findings:

- **blocker** (protected): `Restore the default branch's version of .github/workflows/ci.yml.`
- **major** (review): `src/search.ts: an empty query returns every row`
```

- The CI line says `green`, `red` or `none`, and is left out while `ciState` is null.
- The merge line reads ``Merged as `<sha>` `` for `merged`, `Merged` without a stored commit, ``Not merged: `<detail>` `` for `blocked`, and is left out when `mergeOutcome` is null.
- Findings stand in the order blocker, major, minor, and keep their stored order within one severity. Without any, the part reads `No findings.`

**Foreign text.** The text of a finding comes from a model, and the detail of a refused merge from GitHub. Both go through `codeSpan`, and nothing else in the comment is foreign text. GitHub neither notifies an `@name`, links an issue, nor renders HTML or an image inside a code span. `codeSpan` makes the text one line through `agentLine` with at most 300 characters, uses a run of backticks one longer than the longest run inside the text as delimiter, and puts one space inside each delimiter when the text begins or ends with a backtick. An empty text gives `(no text)` as the span's content.

**Length.** Findings are added as whole lines while the comment, with a closing line, stays within `CHECKPOINT_COMMENT_MAX_CHARS`. When some do not fit, the last line reads `<n> more findings are on the mission's page in koda.` The comment holds no link to koda, whose address may be private.

`GitHubAppClient` gains two methods that take a token:

```ts
/** Bodies of the pull request's comments that changed at or after `since`, over at most ten pages of 100, with a logged warning when the tenth is full. */
issueCommentsSince(token: string, owner: string, name: string, number: number, since: Date): Promise<string[]>;
/** Throws `provider_error` unless GitHub answers 201. */
createIssueComment(token: string, owner: string, name: string, number: number, body: string): Promise<void>;
```

### Posting it (US-006)

When a checkpoint ends as `clean` or `findings` and has a `prNumber`, `MissionCheckpointService` records the outbox event `fleet_mission_checkpoint` in the transaction that ends it, through the new `MissionNotices.checkpointEnded(mission: MissionRecord, checkpointId: string)`. Its payload is `{ checkpointId, missionId, projectId }` and its `eventId` the checkpoint's id. The event's name, its payload type and `parseMissionCheckpointPayload`, which answers null for anything else, live in the new `apps/api/src/fleet/missions/mission-checkpoint-event.ts`. A `failed` checkpoint, and a clean one with nothing to review, give no event. There is no setting: every mission posts its checkpoints.

New `MissionCheckpointCommentSubscriber` in `apps/api/src/fleet/missions/mission-checkpoint-comment.subscriber.ts`, registered on `FanOutPublisher` for that event with `@SystemWriter('system.mission.advance')`. Its handler, in this order:

1. skips a malformed payload with a warning;
2. reads the mission and its checkpoint, and ends when either is gone;
3. reads the repository through `FleetReposService.findMissionRepo`, and ends with a warning when it is gone, its project is deleted, or it has no installation;
4. mints a token with `GitHubAppClient.mintReviewToken`, which can write to pull requests and not to contents;
5. reads the comments since ten minutes before the checkpoint's `finishedAt`, and ends when one of them holds the checkpoint's marker;
6. posts the comment.

It opens no transaction and writes nothing in koda, so it cannot change the checkpoint's outcome.

### Failure Handling

Applies to: US-003, US-004, US-006.

- A notification whose need is gone before it is delivered is delivered as resolved (US-003).
- When closing a notice fails, the change of the mission fails with it: both are one transaction (US-004).
- When GitHub does not answer or refuses, the handler throws. The outbox tries the event again and logs each failure. The checkpoint and the mission go on (US-006).
- An event that is delivered again after the comment was posted posts nothing (US-006).

### Integration

Applies to: US-003, US-004, US-006.

Symbols this feature changes. The baselines only locate the code:

- **`IMissionRepository.addItems`**. Baseline: answers nothing. Target: `Promise<MissionItem[]>` (US-003).
- **`MissionNotices`**. Baseline: one constructor parameter, the outbox. Target: a second, `tracker: MissionNoticeTracker` (US-003), and a third, `missions: IMissionRepository` through `MISSION_REPOSITORY` (US-004).
- **`MissionNotices.record`**. Baseline: two parameters. Target: a third, optional `itemIds` (US-003).
- **`FleetMissionNoticeSubscriber`**. Baseline: three constructor parameters. Target: also `MissionNoticeTracker`, `NotificationsRepository` and the transaction manager (US-003).
- **`NotificationsModule`** and **`MissionsModule`**. Target: both import `MissionNoticeStoreModule` (US-003). `MissionsModule` does not import `NotificationsModule`.
- **`MissionsService`**. Target: a last constructor parameter `notices: MissionNotices` (US-004).
- **`MissionsModule`**. Target: provides `MissionCheckpointCommentSubscriber` (US-006).

Used as they are: `NotificationsRepository.resolveBySource`, `NotificationWriter.deliver`, `FanOutPublisher.register`, `FleetReposService.findMissionRepo`, `GitHubAppClient.mintReviewToken`, `agentLine`, `PermissionService.effectiveKeys`, `MissionChip`, `missionStateKey`, `missionStateDotClass`, `humanizeCode`.

## Out of Scope

- Clearing notices that were sent before the upgrade. They stay until a person reads them.
- Clearing `stopped`, `completed`, `merged` and `to_merge` notices. koda does not watch for a merge by a person.
- Clearing a budget notice when the budget is raised. It clears when the mission ends.
- A live update of an open page when a notification clears. The next read shows it.
- A setting that switches the comment off, for a repository or a mission.
- Editing or deleting a comment that koda has posted, and comments for checkpoints that ended before the upgrade.
- Comments for a failed checkpoint, for phases, or as a formal GitHub review with lines.
- A link from the comment to koda.
- US-001 only: a case in `test/e2e/api-endpoint/endpoint.e2e.spec.ts`. That file does not cover the home route today, and `home-api.integration.spec.ts` does.
- A CLI command for the home group. The CLI has no home command today.
- Missions in `attentionJobs` of a project and on the fleet dashboard.
- GitLab missions.
- US-006 only: two handlers that post the same event at the same moment. The outbox runs one at a time, but tries an event again when its lease runs out or when the handler takes longer than the publish timeout, 10 seconds by default. A second comment is then possible.
- US-006 only: a marker that somebody else writes into a comment to keep koda from posting. The findings stay on the mission's page.
- Changes to the runner and to the fleet protocol.
- Editing `docs/guides/missions.md` and the changeset file: a person writes them after the run, no story does.

## Stories

Six stories, one capability: people learn what a mission needs and what it found, where they already look.

### US-001: Missions in the home route

Workdir: `apps/api`

No dependencies.

Add the two reads to the home repository, the permission filter to `HomeService.snapshot`, the rows to `buildHomeView`, and the DTO. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the new fields.

### US-002: The missions card on the home page

Workdir: `apps/web`

Depends on US-001.

Add the card, the optional fields of the type, and the texts under `home.missions` in both languages.

### US-003: Keep the notices that can clear

Workdir: `apps/api`

No dependencies.

Add the table with one migration, `MissionNoticesRepository`, `MissionNoticeTracker` with `noticeOver`, the row that `MissionNotices.record` writes, the ids that `addItems` answers, and the check after a delivery.

### US-004: Clear a notice when its need is gone

Workdir: `apps/api`

Depends on US-003.

Add `MissionNotices.closeOver` and call it at the places the design names.

### US-005: The text of a checkpoint's comment

Workdir: `apps/api`

No dependencies.

Add `checkpoint-comment.ts` and the two methods of `GitHubAppClient`.

### US-006: Post the comment

Workdir: `apps/api`

Depends on US-005.

Add `MissionNotices.checkpointEnded` with the event and its parser, call it where a checkpoint ends, and add and register the subscriber.

### Context Files

**US-001**
- `apps/api/src/home/home.service.ts` — `snapshot`
- `apps/api/src/home/home.types.ts` — `HOME_LIMITS`, `HomeView` and `buildHomeView`
- `apps/api/src/home/prisma-home.repository.ts` — the pattern of a read and its count
- `apps/api/src/home/dto/home-dashboard.dto.ts` — `HomeNeedsYouDto`
- `apps/api/test/integration/home/home-api.integration.spec.ts` — the harness for the route

**US-002**
- `apps/web/components/home/HomeNeedsYou.vue` — the three cards
- `apps/web/lib/home-types.ts` — `HomeNeedsYou`
- `apps/web/lib/fleet-missions.ts` — `missionStateKey` and `missionStateDotClass`
- `apps/web/components/fleet/missions/MissionChip.vue` — the state chip
- `apps/web/tests/components/home-needs-you.spec.ts` — the harness for the card

**US-003**
- `apps/api/src/notifications/fleet/fleet-health-alert.subscriber.ts` — the check after a delivery to mirror
- `apps/api/src/notifications/fleet/fleet-health-alerts.repository.ts` — `isClosed` with `FOR SHARE`
- `apps/api/src/notifications/fleet/fleet-mission-notice.subscriber.ts` — the subscriber to change
- `apps/api/src/fleet/missions/mission-notices.ts` — `record`
- `apps/api/src/fleet/missions/mission-advance.service.ts` — `settle` and `addNewItems`

**US-004**
- `apps/api/src/fleet/missions/mission-notices.ts` — changed by US-003
- `apps/api/src/notifications/fleet/mission-notice-tracker.service.ts` — created by US-003
- `apps/api/src/fleet/missions/missions.service.ts` — `resume`, `stop` and `answer`
- `apps/api/src/fleet/missions/mission-advance.service.ts` — `end` and `stopFailedMission`

**US-005**
- `apps/api/src/fleet/missions/domain/mission.domain.ts` — `CheckpointRecord` and `CheckpointFinding`
- `apps/api/src/fleet/missions/phase-report.ts` — `agentLine`
- `apps/api/src/fleet/git-broker/github-app-client.ts` — `listIssueComments` and `commentOnPullRequest`

**US-006**
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — `end`
- `apps/api/src/fleet/missions/checkpoint-comment.ts` — created by US-005
- `apps/api/src/fleet/git-broker/github-app-client.ts` — `mintReviewToken`, and `issueCommentsSince` and `createIssueComment` from US-005
- `apps/api/src/fleet/missions/mission-notices.ts` — where `checkpointEnded` goes, beside `record`
- `apps/api/test/integration/fleet/missions/mission-review.integration.spec.ts` — a checkpoint against PostgreSQL

### Creates

**US-003**
- `apps/api/src/notifications/fleet/mission-notices.repository.ts` — the rows
- `apps/api/src/notifications/fleet/mission-notice-store.module.ts` — the module both sides import
- `apps/api/src/notifications/fleet/mission-notice-tracker.service.ts` — the rules and the service
- `apps/api/src/notifications/fleet/mission-notice-tracker.service.spec.ts` — their tests
- `apps/api/test/integration/notifications/mission-notices.integration.spec.ts` — the rows and a late delivery against PostgreSQL

**US-004**
- `apps/api/test/integration/fleet/missions/mission-notices-clear.integration.spec.ts` — the routes and the engine against PostgreSQL

**US-005**
- `apps/api/src/fleet/missions/checkpoint-comment.ts` — the text
- `apps/api/src/fleet/missions/checkpoint-comment.spec.ts` — its tests

**US-006**
- `apps/api/src/fleet/missions/mission-checkpoint-event.ts` — the event and its parser
- `apps/api/src/fleet/missions/mission-checkpoint-comment.subscriber.ts` — the handler
- `apps/api/src/fleet/missions/mission-checkpoint-comment.subscriber.spec.ts` — its tests

### Modifies

**US-001**
- `apps/api/src/home/home.service.spec.ts` — its repository double lacks the two new reads and its permission doubles lack `effectiveKeys`. The repository gains both reads, answering no missions and 0, and the permissions an `effectiveKeys` that answers an empty set.
- `apps/api/src/home/home.types.spec.ts` — the input it hands to `buildHomeView` lacks the missions. It gains an empty list and the total 0.

**US-003**
- `apps/api/src/fleet/missions/mission-notices.spec.ts` — builds `MissionNotices` with the outbox alone. It gets a tracker double as well.
- `apps/api/src/fleet/missions/mission-advance.notices.spec.ts` — builds `MissionNotices` with the outbox alone, and its `addItems` double answers nothing. It gets a tracker double, and `addItems` answers the stored items.
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — its `addItems` double answers nothing. It answers the stored items.
- `apps/api/src/notifications/fleet/fleet-mission-notice.subscriber.spec.ts` — builds the subscriber with three parameters. It gets the tracker, the repository and the transaction manager as doubles, with a tracker that answers false.

**US-004**
- `apps/api/src/fleet/missions/mission-notices.spec.ts` — builds `MissionNotices` without a mission repository. It gets a double of it.
- `apps/api/src/fleet/missions/mission-advance.notices.spec.ts` — builds `MissionNotices` without a mission repository. It gets the store double it already has, and its tracker double gains `closeOver`.
- `apps/api/src/fleet/missions/missions.service.spec.ts` — builds `MissionsService` without notices. It gets a double with `closeOver`.
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — its notices double has only `record`. It gains `closeOver`.
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — the notices double of its `MissionAdvanceService` has only `record`, and the engine there completes or stops missions. It gains `closeOver`.
- `apps/api/src/fleet/missions/mission-checkpoint.merge.spec.ts` — the notices double of its `MissionAdvanceService` has only `record`, and the engine there completes or stops missions. It gains `closeOver`.
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — the notices double of its `MissionAdvanceService` has only `record`, and the engine there completes or stops missions. It gains `closeOver`.
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — the notices double of its `MissionAdvanceService` has only `record`, and the engine there completes or stops missions. It gains `closeOver`.
- `apps/api/src/fleet/missions/mission-checkpoint.notices.spec.ts` — the notices double of its `MissionAdvanceService` has only `record`, and the engine there completes or stops missions. It gains `closeOver`.

**US-006**
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — its notices doubles lack `checkpointEnded`. They gain it.
- `apps/api/src/fleet/missions/mission-checkpoint.merge.spec.ts` — its notices doubles lack `checkpointEnded`. They gain it.
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — its notices doubles lack `checkpointEnded`. They gain it.
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — its notices doubles lack `checkpointEnded`. They gain it.
- `apps/api/src/fleet/missions/mission-checkpoint.notices.spec.ts` — its notices double lacks `checkpointEnded`. It gains it.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its closed list of system writers lacks the new subscriber. The pair of `MissionCheckpointCommentSubscriber` and `system.mission.advance` joins it, and the pinned number of writers goes from 56 to 57.

### Seams

- US-001 to US-002: `needsYou.missions` and `missionsTotal` of `GET /home` feed the card.
- US-003 to US-004: `MissionNoticeTracker.closeOver` is reached from the resume, stop and answer routes and from the engine's tick.
- US-005 to US-006: the event's handler posts what `checkpointComment` answers through `createIssueComment`.

## Acceptance Criteria

### US-001

1. [integration] `GET /home` answers in `needsYou.missions` a `PAUSED` mission with the stop reason `budget` and no items, with `reason: 'budget'` and `openItems: 0`.
2. [integration] `GET /home` answers a `RUNNING` mission with two open items and one answered item with `openItems: 2`, `reason: null` and its project's slug as `projectSlug`.
3. [integration] `GET /home` answers a `PAUSED` mission whose `stopReason` is null and whose `stopDetail` names a budget rule, with that text as `detail`.
4. [integration] `GET /home` leaves out a `PAUSED` mission with neither stop reason, stop detail nor open item, and holds it once it has an open item.
5. [integration] `GET /home` leaves out a `RUNNING` mission without open items, a `PENDING` one, and `STOPPED` and `COMPLETED` ones with an open item.
6. [integration] `GET /home` for a member of two projects who holds `fleet.mission.read` in one of them, through a custom role in the other that lacks it, answers only the missions of that project, in the list and in `missionsTotal`.
7. [integration] With nine missions that need a person, `GET /home` answers eight of them and `missionsTotal: 9`.
8. [integration] `GET /home` answers a `PAUSED` mission before a `RUNNING` one that was created later, and of two `PAUSED` ones the one created later first.
9. [unit] `HomeService.snapshot` calls `findMissionsNeedingYou` and `countMissionsNeedingYou` with an empty list of projects when the caller holds `fleet.mission.read` in none.
10. [unit] `HomeNeedsYouDto` in `openapi.json` lists `missions` and `missionsTotal` as required.

### US-002

1. [unit] `HomeNeedsYou.vue` shows a mission's name in a link to `/acme/missions/m1` for a mission `m1` of the project `acme`.
2. [unit] A mission with the reason `budget` shows the text of `fleet.missions.stopReason.budget`.
3. [unit] A mission with a reason that has no text shows `humanizeCode` of it.
4. [unit] A mission without a reason and with a `detail` shows that detail.
5. [unit] A mission with a reason and two open items shows the reason and the text of `home.missions.openItems` with 2, and one with no open item does not show that text.
6. [unit] The Missions card shows `missionsTotal` beside its title when it is above the number of rows.
7. [unit] With missions as the only thing that needs the person, `HomeNeedsYou.vue` shows the cards and not `home.needsYouEmpty`.
8. [unit] Without `missions` and `missionsTotal` in its data, `HomeNeedsYou.vue` shows the text of `home.missions.empty` in the Missions card.
9. [unit] `en.json` and `zh.json` both have a text for `title`, `empty` and `openItems` under `home.missions`.
10. [unit] The row of a `PAUSED` mission of the project `acme` shows `acme` and a `MissionChip` with the text of the paused state and the class of `missionStateDotClass('PAUSED')`.
11. [unit] The element that holds the four cards has the class `lg:grid-cols-2` and not `lg:grid-cols-3`.

### US-003

1. [unit] `noticeOver` for an `items` notice with two item ids answers false while one of them is open, and true when none of them is, for a `RUNNING` mission with another open item.
2. [unit] `noticeOver` for a `paused` notice answers false for the state `PAUSED` and true for `RUNNING`.
3. [unit] `noticeOver` for a `budget` notice answers false for `RUNNING` and `PAUSED`, and true for `STOPPED` and `COMPLETED`.
4. [unit] `noticeOver` for an `items` notice without item ids answers false for a `RUNNING` mission without open items, and true for a `STOPPED` one.
5. [unit] `MissionNotices.record` of an `items` notice with the ids `i1` and `i2`, of a `paused` and of a `budget` notice calls `MissionNoticeTracker.open` with the `noticeId` of the outbox event as `id` and the kind, with those `itemIds` for the first and none for the others.
6. [unit] `MissionNotices.record` of a `stopped`, a `completed`, a `merged` and a `to_merge` notice does not call `MissionNoticeTracker.open`.
7. [unit] `MissionTicker.tick` that settles a phase with two questions, one of which is already open, records an `items` notice whose row holds only the id of the stored one.
8. [integration] `MissionNoticeTracker.open` twice with one id keeps one row and does not throw.
9. [integration] `MissionNoticeTracker.closeOver` for a `RUNNING` mission closes its `paused` row, sets `resolvedAt` and `readAt` of that notification, answers 1, and leaves an open `items` row and the rows of another mission as they are.
10. [integration] `FleetMissionNoticeSubscriber.handle` for a notice whose row is closed leaves one notification with a `resolvedAt`.
11. [integration] `FleetMissionNoticeSubscriber.handle` for a `completed` notice, which has no row, leaves a notification whose `resolvedAt` is null.
12. [integration] `FleetMissionNoticeSubscriber.handle` for a notice whose row is open leaves a notification whose `resolvedAt` and `readAt` are null.
13. [integration] `FleetMissionNoticeSubscriber.handle` that starts while another transaction has run `closeOver` for that notice and not committed waits for it, and leaves a notification with a `resolvedAt` after the commit.
14. [integration] `IMissionRepository.addItems` answers the stored items with their ids, in the order they were given.

### US-004

1. [integration] `POST /projects/:slug/fleet/missions/:id/resume` of a mission that koda paused resolves the notification of that pause.
2. [integration] Answering one of two items of one notice through `POST /projects/:slug/fleet/missions/:id/items/:itemId/answer` leaves its notification unresolved, and answering the second resolves it.
3. [integration] `POST /projects/:slug/fleet/missions/:id/stop` of a paused mission with an open item and a budget notice resolves the notifications of the pause, of the item and of the budget.
4. [integration] A resume leaves the notification of an open item of that mission unresolved.
5. [integration] The tick that completes a mission resolves its budget notification, and the notification of the completion that is delivered after it has a `resolvedAt` of null.
6. [integration] The tick that pauses a mission a second time gives a new notification that is not resolved, while the one of the first pause is.
7. [integration] An answer whose item was answered before gets 409, and no notification is resolved by it.
8. [unit] `MissionAdvanceService.stopFailedMission` for a paused mission calls `MissionNotices.closeOver` before it records the notice `stopped`.
9. [unit] When `MissionNotices.closeOver` throws in `MissionsService.resume`, `resume` rejects with that error.
10. [integration] When the tracker throws during a resume through `POST /projects/:slug/fleet/missions/:id/resume`, the mission is still `PAUSED`.

### US-005

1. [unit] `codeSpan` of `a @bob closes #1 <img src=x>` answers that text between single backticks.
2. [unit] `codeSpan` of a text that holds a run of three backticks uses a delimiter of four.
3. [unit] `codeSpan` of a text that begins with a backtick puts one space inside each delimiter.
4. [unit] `codeSpan` of a text of 400 characters with a line break answers one line that holds at most 300 characters of it.
5. [unit] `codeSpan` of an empty text answers `(no text)` between single backticks.
6. [unit] `checkpointComment` begins with `checkpointMarker` of the checkpoint's id, and names the checkpoint's number, outcome, phase number, `headSha` and CI state.
7. [unit] `checkpointComment` for findings stored as minor, blocker, major and a second major lists them as blocker, major, major, minor, the two majors in their stored order, each with its source.
8. [unit] `checkpointComment` for a checkpoint without findings holds `No findings.`
9. [unit] `checkpointComment` names the commit for the merge outcome `merged`, says `Merged` alone when `mergeSha` is null, and the detail in a code span for `blocked`.
10. [unit] `checkpointComment` holds neither `Merged` nor `Not merged` when `mergeOutcome` is null, and no CI line when `ciState` is null.
11. [unit] `checkpointComment` for 400 findings of 300 characters is at most 60,000 characters long and ends with the number of findings that are left out.
12. [unit] `GitHubAppClient.issueCommentsSince` asks with `since` as an ISO time, reads a second page after a full one of 100, and answers the bodies of both.
13. [unit] `GitHubAppClient.issueCommentsSince` stops after ten full pages with a logged warning, and throws `provider_error` for an answer that is not 200.
14. [unit] `GitHubAppClient.createIssueComment` posts `{ body }` to `/repos/o/r/issues/7/comments`, and throws `provider_error` for the status 403.

### US-006

1. [integration] A tick that ends a checkpoint with a pull request as `findings` leaves one outbox event `fleet_mission_checkpoint` with the ids of the checkpoint, the mission and the project, and the checkpoint's id as its `eventId`.
2. [unit] A checkpoint that ends as `clean` with a merge calls `MissionNotices.checkpointEnded` once, also when the mission was stopped meanwhile.
3. [unit] A checkpoint with a pull request that ends as `clean` in a mission that may not merge calls `MissionNotices.checkpointEnded` once.
4. [integration] In the started application, `FanOutPublisher.getHandlers('fleet_mission_checkpoint')` holds the handler of `MissionCheckpointCommentSubscriber`.
5. [unit] A checkpoint that ends as `failed`, and one that ends as `clean` with nothing to review, do not call `MissionNotices.checkpointEnded`.
6. [unit] Publishing the event through `FanOutPublisher.publish` calls `GitHubAppClient.createIssueComment` once with the pull request's number and the text of `checkpointComment`, with the token of `mintReviewToken`.
7. [unit] Publishing it again, when `issueCommentsSince` answers a body with that checkpoint's marker, does not call `createIssueComment`.
8. [unit] The handler posts when `issueCommentsSince` answers only a body with the marker of another checkpoint.
9. [unit] The handler asks `issueCommentsSince` for the comments since ten minutes before `finishedAt`.
10. [unit] When `createIssueComment` throws, `FanOutPublisher.publish` rejects, so that the outbox tries the event again.
11. [unit] For a repository that is gone, one of a deleted project and one without an installation, the handler ends without an error and mints no token.
12. [unit] For a malformed payload, a mission that is gone and a checkpoint that is gone, the handler ends without an error and posts nothing.
