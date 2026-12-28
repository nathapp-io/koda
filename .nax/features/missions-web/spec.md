# SPEC: Missions on the web, with notifications

UI impact: changes

## Summary

A mission runs for hours without a person, and today only the CLI shows it. This feature adds two pages to the web: the missions of a project, and one mission with its phases, checkpoints, open items and merges. On the mission's page a person pauses, resumes or stops it and answers its questions. koda also tells the person who started the mission and the person who approved it when it needs them, when it pauses, stops or completes, and when a pull request was merged or waits for a merge.

## Motivation

A paused mission holds its repository and says nothing. The missions guide tells people to look at `koda fleet mission list` now and then, so a question asked at night waits until somebody happens to look. A mission exists to work without a person watching, which only holds when koda calls the person at the moments that need one, and when one click from that call leads to everything needed to decide.

## Design

### Background

Applies to: background.

Approved design: `docs/superpowers/specs/2026-12-27-missions-design.md`, section 8, slice 4 ("mission page, inbox, notifications"). This spec is self-contained. Slices 1 to 3 are on `main` in `apps/api/src/fleet/missions/`.

The pages follow the flow pages (`apps/web/pages/[project]/flows/`), and the notices follow the flow notices (`apps/api/src/notifications/fleet/`).

### The mock (US-005, US-006, US-007)

The mock is `.nax/features/missions-web/mocks/mission.html`: it shows both pages with sample data. Where the mock and this text differ, this text decides.

### The notice (US-001, US-002, US-003, US-008)

One new outbox event in `fleet-notification-events.ts`:

```ts
export const FLEET_MISSION_NOTICE = 'fleet_mission_notice';
export type MissionNotice =
  | { kind: 'items'; count: number; text: string }
  | { kind: 'paused'; reason: string | null; detail: string | null }
  | { kind: 'stopped'; reason: string | null; detail: string | null }
  | { kind: 'completed' }
  | { kind: 'merged'; prNumber: number }
  | { kind: 'to_merge'; prNumber: number; reason: string | null }
  | { kind: 'budget'; spentUsd: string; costCapUsd: string };
export interface FleetMissionNoticePayload {
  /** Names this notice: a redelivered event gives the same notification. */
  noticeId: string;
  missionId: string; projectId: string;
  /** The mission's name. */
  mission: string;
  approvalRequestId: string | null;
  creatorType: 'USER' | 'AGENT'; creatorId: string;
  notice: MissionNotice;
}
export function parseMissionNoticePayload(raw: unknown): FleetMissionNoticePayload | null;
```

The parser answers null for a payload with a missing or wrongly typed field, or with an unknown `notice.kind`, as its neighbours do.

`missionNoticeDraft(p: FleetMissionNoticePayload, slug: string, userId: string): NotificationDraft` in `fleet-notification-drafts.ts` builds the notification. Every draft has the category `FLEET_NEEDS_YOU`, the kind `mission_<notice.kind>`, the link `/<slug>/missions/<missionId>`, the source type `fleet_mission` (new in `NotificationSourceType`), the source id `noticeId` and no actor. The title is cut with `TITLE_MAX` and the body with `BODY_MAX`.

| `notice.kind` | Title (English fallback) | Body | `params` besides `missionId` and `mission` |
|---|---|---|---|
| `items` | `Mission <mission> needs you: <count> new item(s)` | `text` | `count` |
| `paused` | `Mission <mission> is paused` | `detail`, else `reason` | `reason`, `detail` |
| `stopped` | `Mission <mission> stopped` | `detail`, else `reason` | `reason`, `detail` |
| `completed` | `Mission <mission> is complete` | none | none |
| `merged` | `Mission <mission>: koda merged pull request #<prNumber>` | none | `prNumber` |
| `to_merge` | `Mission <mission>: pull request #<prNumber> waits for a person to merge it` | `reason` | `prNumber`, `reason` |
| `budget` | `Mission <mission> has spent $<spentUsd> of $<costCapUsd>` | none | `spentUsd`, `costCapUsd` |

A null `reason` or `detail` is the empty text in `params`. The two amounts have two decimal places.

`FleetMissionNoticeSubscriber` (`fleet-mission-notice.subscriber.ts`, system writer key `system.notification.fleet`) registers on `FLEET_MISSION_NOTICE` and delivers one draft to each recipient: the creator when it is a user, and the user who approved the start. The approver is read by the new method `FleetNotificationReader.approverOf(approvalRequestId: string): Promise<string | null>`: the request's `approverId` when its `approverType` is `USER`, else null. Somebody who is both gets one. `NotificationWriter.deliver` already leaves out disabled users, people who lost access to the project, and people who switched the category off.

### Who writes a notice (US-002, US-003)

New injectable `MissionNotices` in `apps/api/src/fleet/missions/mission-notices.ts`, with `OutboxService` as its only constructor parameter:

```ts
record(mission: MissionRecord, notice: MissionNotice): Promise<void>;
```

It writes one outbox event of the type `FLEET_MISSION_NOTICE`, with `metadata` `{ projectId, eventId: noticeId }`. `noticeId` is `<mission id>:budget` for a `budget` notice and a new random UUID for every other one. It opens no transaction: the caller calls it in the transaction that changes the mission, so that a notice exists exactly when its change does.

The count and the texts of an `items` notice are those of the items that `addNewItems` stored, not of the phase's report: a question that is already open is not asked twice. So the private `addNewItems` answers the items it stored.

Only koda's own steps give a notice. What a person does through a route gives none: pause, resume, stop, a rejected start, and a cancelled phase job. That cancel pauses the mission through `end` without a `stop`, so an `end` without a `stop` gives no notice. A start request that expired or was cancelled is not such a step: `stopUnapproved` ends the mission with `approval_rejected`, and that gives a `stopped` notice.

`MissionAdvanceService` takes `notices: MissionNotices` as its ninth constructor parameter, and `MissionCheckpointService` as its tenth.

| Where | When | Notice |
|---|---|---|
| `MissionAdvanceService.end` | the state has changed to `PAUSED` and a `stop` was given | `paused` with the stop's reason and detail |
| `MissionAdvanceService.end` | the state has changed to `STOPPED` | `stopped` with the stop's reason and detail |
| `MissionAdvanceService.end` | the state has changed to `COMPLETED` | `completed` |
| `MissionAdvanceService.settle` | a finished phase stored new items, the mission is `RUNNING` or `PAUSED`, and `settle` does not stop it in the same step | `items` with the number of stored items and their texts, joined by a space and passed through `agentLine` with 500 characters |
| `MissionAdvanceService.lockRefreshed` | the spend it stores is the first at or above 80% of the cap, is below the cap, and the mission is `RUNNING` or `PAUSED` | `budget` |
| `MissionCheckpointService.changeState` | the state has changed | `paused` or `stopped`, as above |
| `MissionCheckpointService.end` | a `failed` checkpoint paused the mission | `paused` with `checkpoint_failed` and the checkpoint's detail |
| `MissionCheckpointService.end` | the checkpoint ended with `mergeOutcome` `merged` | `merged` |
| `MissionCheckpointService.end` | the checkpoint ended `clean`, is not merged and has a pull request | `to_merge`; `reason` is the detail when `mergeOutcome` is `blocked`, else null |

"The first at or above 80%" means that the stored spend was below 80% of the cap and the new one is not, compared with `Prisma.Decimal`, because a floating-point product misses the boundary.

`lockRefreshed` writes no audit entry today, and an outbox event is a write that the audit guard counts. So it records an audit entry with the key `system.mission.advance` and the summary `mission reached 80% of its budget` in the same transaction as the `budget` notice, and only then.

One pass can give two notices: `items` and then `paused` with `waiting_for_answers`, or `items` and then `completed`. Both are sent, because they say different things.

### What the pages read (US-004, US-005)

The routes for list, detail, pause, resume, stop and answer exist. They keep their paths, permissions and approval behaviour. The list and the detail need three facts that no DTO holds yet:

- `createdAt`: when the mission was created.
- `repository`: `owner/name` of its repository.
- `openItems`: how many of its items have no answer. It is 0 for a mission that is `STOPPED` or `COMPLETED`, because nothing can be answered there.

New repository method, one read for a whole page:

```ts
export interface MissionOverview { createdAt: Date; repository: string; openItems: number }
overviews(missionIds: readonly string[]): Promise<ReadonlyMap<string, MissionOverview>>;
```

New `MissionListItemDto extends MissionDto` with the three fields. `MissionPageDto.records` becomes `MissionListItemDto[]`, and `MissionDetailDto` extends `MissionListItemDto`. `MissionDto` itself, the answer of create, pause, resume and stop, stays as it is. `MissionRecord` stays as it is.

### The client and the list page (US-005)

`apps/web/lib/fleet-missions.ts` holds hand-written mirrors of the API's DTOs (`MissionDto`, `MissionListItemDto`, `MissionDetailDto`, `MissionPhaseDto`, `MissionItemDto`, `MissionCheckpointDto`, `MissionPage`), and:

```ts
export function isLiveMission(state: string): boolean;          // PENDING, RUNNING, PAUSED
export function missionStateKey(state: string): string | null;  // fleet.missions.state.<STATE>, null when unknown
export function missionStateDotClass(state: string): string;
```

`apps/web/composables/useFleetMissions.ts`:

```ts
export type MissionWrite<T> = { kind: 'done'; value: T } | { kind: 'pending'; request: ApprovalRequestSummary };
useFleetMissions(slug: string): {
  list(page: number): Promise<MissionPage>;                       // GET /projects/<slug>/fleet/missions?current=<page>&size=20
  get(id: string): Promise<MissionDetailDto>;                     // GET .../missions/<id>
  pause(id: string): Promise<MissionWrite<MissionDto>>;           // POST .../missions/<id>/pause
  resume(id: string): Promise<MissionWrite<MissionDto>>;
  stop(id: string): Promise<MissionWrite<MissionDto>>;
  answer(id: string, itemId: string, answer: string): Promise<MissionWrite<MissionItemDto>>; // POST .../missions/<id>/items/<itemId>/answer { answer }
}
```

A write answers `pending` when the API answers with an approval request, which has a `permissionKey`.

`pages/[project]/missions/index.vue` mirrors the flows list: newest first, 20 a page, with previous and next. A row shows the state, the name, the repository, the spend and cap, the number of open items when it is above 0, and the creation time in the viewer's zone. The row links to `/<slug>/missions/<id>`. An empty list says how a mission is started (`koda fleet mission start`).

The sidebar's fleet group gets a link `nav.missions` after the flows link, the command palette gets the same destination, and the breadcrumbs of both pages follow those of the flows. `projectNavGroup` answers `fleet` and `projectNavParent` answers `missions` for both pages.

### The mission page (US-006)

`pages/[project]/missions/[id].vue` reads the mission with `get`, reads it again every 15 seconds through `useVisiblePolling` while `isLiveMission` holds, and stops polling when the mission has ended. A failed poll keeps the last data on screen. A mission that does not exist shows a not-found text, and any other failed first read shows `fleet.missions.detail.loadFailed`.

From top to bottom:

1. The name, the branch and the state.
2. For a `PENDING` mission, a link to its approval request (`inboxHref` with `approvalRequestId`).
3. For a `PAUSED`, `STOPPED` or `COMPLETED` mission, a section `fleet.missions.detail.why`: the words of `fleet.missions.stopReason.<reason>`, `humanizeCode` for a reason without words, and the detail. A person's pause has neither and shows no such section; a pause by a budget rule has a null reason and shows the detail alone.
4. Open items, then answered ones (`MissionItems.vue`).
5. The terms: repository, plan, both models (a dash for a null `reviewModel`), spend and cap, the most phases, minutes for each phase, and whether koda merges (`mergeAllowed`).
6. Checkpoints, newest first (`MissionCheckpoints.vue`): number, the phase it covers, outcome or "in progress", CI, a link to the pull request, the findings with severity and source, and the merge: `fleet.missions.checkpoints.mergedAs` (`merged as {sha}`) with the first 12 characters of `mergeSha`, or `fleet.missions.checkpoints.notMerged` (`not merged: {detail}`). Any other detail is shown as it is.
7. Phases, newest first (`MissionPhases.vue`): number and attempt, outcome or "in progress", the summary, what is not verified, and a link to its job at `/<slug>/fleet/jobs/<jobId>`.

Summaries, items, findings and details are written by agents or by the forge. They are rendered as text, never as HTML or Markdown. The link to a pull request goes through `safeHref`.

### Steering and answers (US-007)

`MissionSteer.vue` holds the buttons, shown to a viewer with `fleet.mission.steer`: Pause for a `RUNNING` mission, Resume for a `PAUSED` one, and Stop for every live one. Stop asks for confirmation first, with the text `fleet.missions.steer.stopBody`, which says that a stopped mission cannot be resumed. A button is disabled while its request runs. After every answer of the API the page reads the mission again.

A policy can answer a write with an approval request. The button then stays disabled, held under `fleet.mission.<verb>:<mission id>` in `useHeldRequests`, and the page links to the request. A pending answer is held in the same way under `fleet.mission.answer:<mission id>:<item id>`, so that it blocks the form of that item only.

A pause and a resume can be asked again, so a hold must end. After every read of the mission the page releases the hold of a pause when the mission is not `RUNNING`, of a resume when it is not `PAUSED`, of a stop when it is not live, and of an answer when its item has one. For each hold that is left it reads the request with `useApprovalInbox().get(requestId)` and releases the hold when the request is no longer `pending`; a failed read keeps it. `releaseSettledHolds` in `apps/web/pages/[project]/fleet/jobs/[id]/index.vue` is the pattern.

The viewer's keys come from `useProjectPermissions`, the confirmation from `useConfirm`, and the name of the person who answered from `useProjectMemberNames`, with the id for somebody who is no longer a member.

`MissionItems.vue` lists the items. An open item of a live mission has an answer field for a viewer with `fleet.mission.answer`: `vee-validate` with a `zod` schema, 1 to 4000 characters after trimming (`ANSWER_MAX_CHARS` of the API is the limit the schema repeats). Each item is its own form with its own button, because the API takes one answer at a time, and an unsent text survives the page's polling. An answered item shows the answer, the name of the person, and the phase that got it (`deliveredPhase`), or `fleet.missions.items.nextPhase`, which says that the next phase gets it.

A mission paused with `waiting_for_answers` says beside Resume that every open question needs an answer first, while one is open. Resume itself stays enabled: the API decides.

### The words of a notification (US-006, US-008)

US-006 owns `fleet.missions.stopReason`; everything under `notifications` belongs to US-008.

`notifications.kinds` gets a text for each of `mission_items`, `mission_paused`, `mission_stopped`, `mission_completed`, `mission_merged`, `mission_to_merge` and `mission_budget`, in `en.json` and `zh.json`, with the `params` of the notice as placeholders. No text under `notifications` holds `$`, `@` or `|`, so the budget text writes its amounts as `{spentUsd} of {costCapUsd} USD`. `notificationDetail` answers for `mission_paused` and `mission_stopped` with the words of `fleet.missions.stopReason.<reason>`, followed by `: ` and the detail when both exist; with the detail alone when the reason is empty; and with `humanizeCode` for a reason without words. Every other mission kind keeps the body of the API.

`fleet.missions.stopReason` has words for `plan_complete`, `budget`, `max_phases`, `red_phases`, `review_rounds`, `no_progress`, `gates_unavailable`, `phase_failed`, `engine_failed`, `approval_rejected`, `stopped_by_person`, `creator_lost_access`, `waiting_for_answers` and `checkpoint_failed`.

The description of the category `FLEET_NEEDS_YOU` names missions too.

### Failure Handling

Applies to: US-001, US-005, US-006, US-007.

- A malformed notice event is logged and skipped, and is not retried.
- A notice of a deleted project is dropped.
- A failed read of the list shows the error state without old rows.
- A refused write shows the API's text (`extractApiError`), and the page reads the mission again.

### Integration

Applies to: background.

Symbols this feature changes. The baseline is stated only to locate the code; it is never the shape to implement.

- **`MissionAdvanceService`** in `mission-advance.service.ts`. Baseline: eight constructor parameters, the last is `checkpoints: MissionCheckpointService`. Target: a ninth, `notices: MissionNotices`.
- **`MissionCheckpointService`** in `mission-checkpoint.service.ts`. Baseline: nine constructor parameters, the last is `merger: MissionMergeService`. Target: a tenth, `notices: MissionNotices`.
- **`MissionDetailDto`** and **`MissionPageDto`** in `dto/mission.dto.ts`. Target: as in "What the pages read".

Used as they are, by every story that needs them: `OutboxService.record`, `NotificationWriter.deliver`, `FanOutPublisher.register`, `agentLine`, `useVisiblePolling`, `useHeldRequests`, `useProjectPermissions`, `useProjectMemberNames`, `useLocalDates`, `useConfirm`, `useApprovalInbox`, `inboxHref`, `safeHref`, `humanizeCode` and `formatUsd`.

## Out of Scope

- Starting a mission on the web. The CLI starts it; the approval is on the web already.
- Missions in the "Needs you" part of the home page. The notification reaches the person's inbox, and the mission's page lists what is open.
- Marking a notification as resolved when its question was answered.
- Changing the caps, the models or the merge term of a mission.
- Live updates over the event stream. The page polls every 15 seconds, like the flow page.
- A notification for something a person did through a route: pause, resume, stop, and a rejected start.
- A category or a switch of its own for mission notifications. They belong to `FLEET_NEEDS_YOU`.
- Comments on the pull request.
- Changes to the CLI.
- Editing `docs/guides/missions.md` and the changeset file: a person writes them after the run, no story does.

## Stories

Eight stories, one capability: follow a mission and act on it without the CLI. The notices link to the page, and the page is what makes a notice useful, so they ship together. The count comes from the 15-criteria limit and from the split between two packages.

### US-001: The notice and its delivery

Workdir: `apps/api`

No dependencies.

Add the event, its parser, the draft, `approverOf` and the subscriber, and register the subscriber in `NotificationsModule`.

### US-002: Notices of the engine

Workdir: `apps/api`

Depends on US-001.

Add `MissionNotices`, register it in `MissionsModule` with `OutboxModule` among the imports, and call it from `MissionAdvanceService`.

### US-003: Notices of a checkpoint

Workdir: `apps/api`

Depends on US-002.

Call `MissionNotices` from `MissionCheckpointService`.

### US-004: What the pages read

Workdir: `apps/api`

No dependencies.

Add `overviews` and the three fields to the list and the detail. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds them.

### US-005: The client, the list page and the navigation

Workdir: `apps/web`

Depends on US-004.

Add the types, the composable, the list page, and the links to it. Add the texts this story uses to `en.json` and `zh.json`: `nav.missions`, `fleet.missions.list`, `fleet.missions.state` with all five states, and `fleet.missions.detail.title`.

### US-006: The mission page

Workdir: `apps/web`

Depends on US-005.

Add the page with its read-only parts and the other words of `fleet.missions` that it uses, `stopReason` among them. `MissionItems.vue` shows items and answers here; US-007 adds the answer form.

### US-007: Steering and answers

Workdir: `apps/web`

Depends on US-006.

Add the buttons and the answer form to the page.

### US-008: The words of a notification

Workdir: `apps/web`

Depends on US-001, US-006.

Add the texts of the seven kinds, and the reason in the detail of a pause and a stop.

### Context Files

**US-001**
- `apps/api/src/notifications/fleet/fleet-notification-events.ts` — `parseFlowStoppedPayload` is the pattern
- `apps/api/src/notifications/fleet/fleet-notification-drafts.ts` — `flowStoppedDraft` is the pattern
- `apps/api/src/notifications/fleet/fleet-flow-stopped.subscriber.ts` — the subscriber to mirror
- `apps/api/src/notifications/fleet/fleet-notification.reader.ts` — gains `approverOf`
- `apps/api/src/notifications/notifications.module.ts` — where subscribers are registered

**US-002**
- `apps/api/src/fleet/missions/mission-advance.service.ts` — `end`, `settle`, `addNewItems` and `lockRefreshed`
- `apps/api/src/notifications/fleet/fleet-notification-events.ts` — the notice, extended by US-001
- `apps/api/src/fleet/flows/fleet-flow-advance.service.ts` — `writeDecision` records outbox events in its transaction
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — the harness to follow
- `apps/api/test/integration/fleet/missions/mission-engine.integration.spec.ts` — the engine against PostgreSQL

**US-003**
- `apps/api/src/fleet/missions/mission-checkpoint.service.ts` — `end` and `changeState`
- `apps/api/src/fleet/missions/mission-notices.ts` — created by US-002, called here
- `apps/api/src/notifications/fleet/fleet-notification-events.ts` — the notice, extended by US-001
- `apps/api/src/fleet/missions/mission-checkpoint.merge.spec.ts` — the harness to follow

**US-004**
- `apps/api/src/fleet/missions/dto/mission.dto.ts` — the DTOs
- `apps/api/src/fleet/missions/domain/mission.domain.ts` — `IMissionRepository`
- `apps/api/src/fleet/missions/prisma-mission.repository.ts` — `list`
- `apps/api/src/fleet/missions/missions.service.ts` — `list` and `detail`
- `apps/api/src/fleet/missions/project-missions.controller.ts` — the two GET routes

**US-005**
- `apps/web/pages/[project]/flows/index.vue` — the page to mirror
- `apps/web/composables/useFleetFlows.ts` — the composable to mirror
- `apps/web/layouts/default.vue` — the fleet group and `breadcrumbItems`
- `apps/web/components/CommandPalette.vue` — the project destinations
- `apps/web/lib/nav-groups.ts` — `projectNavGroup` and `projectNavParent`

**US-006**
- `.nax/features/missions-web/mocks/mission.html` — the mock of both pages
- `apps/web/pages/[project]/flows/[id].vue` — loading, polling and failures to mirror
- `apps/web/lib/fleet-missions.ts` — created by US-005, used here
- `apps/web/composables/useFleetMissions.ts` — created by US-005, used here
- `apps/web/tests/pages/fleet-flow-detail.spec.ts` — how such a page is tested

**US-007**
- `apps/web/pages/[project]/missions/[id].vue` — created by US-006, extended here
- `apps/web/components/fleet/missions/MissionItems.vue` — created by US-006, extended here
- `apps/web/components/fleet/flows/FlowAnswerForm.vue` — a validated answer form
- `apps/web/composables/useHeldRequests.ts` — how a pending request is held
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue` — `releaseSettledHolds` is the pattern

**US-008**
- `apps/web/lib/notifications.ts` — `notificationText` and `notificationDetail`
- `apps/web/tests/lib/notification-detail.spec.ts` — how they are tested
- `apps/web/i18n/locales/en.json` — `notifications.kinds` and `notifications.categories`

### Creates

**US-001**
- `apps/api/src/notifications/fleet/fleet-mission-notice.subscriber.ts` — the subscriber
- `apps/api/src/notifications/fleet/fleet-mission-notice.subscriber.spec.ts` — tests of the parser, the drafts and the subscriber
- `apps/api/test/integration/notifications/mission-approver.integration.spec.ts` — `approverOf` against PostgreSQL

**US-002**
- `apps/api/src/fleet/missions/mission-notices.ts` — the writer of notices
- `apps/api/src/fleet/missions/mission-notices.spec.ts` — its tests
- `apps/api/src/fleet/missions/mission-advance.notices.spec.ts` — the engine's notices

**US-003**
- `apps/api/src/fleet/missions/mission-checkpoint.notices.spec.ts` — the checkpoint's notices

**US-004**
- `apps/api/test/integration/fleet/missions/mission-overviews.integration.spec.ts` — the three fields against PostgreSQL

**US-005**
- `apps/web/lib/fleet-missions.ts` — types and state helpers
- `apps/web/composables/useFleetMissions.ts` — the client
- `apps/web/pages/[project]/missions/index.vue` — the list
- `apps/web/tests/composables/useFleetMissions.spec.ts` — tests of the client
- `apps/web/tests/pages/fleet-missions-list.spec.ts` — tests of the list
- `apps/web/tests/layouts/missions-nav.spec.ts` — tests of the navigation

**US-006**
- `apps/web/pages/[project]/missions/[id].vue` — the page
- `apps/web/components/fleet/missions/MissionItems.vue` — items and answers
- `apps/web/components/fleet/missions/MissionCheckpoints.vue` — checkpoints
- `apps/web/components/fleet/missions/MissionPhases.vue` — phases
- `apps/web/tests/pages/fleet-mission-detail.spec.ts` — tests of the page

**US-007**
- `apps/web/components/fleet/missions/MissionSteer.vue` — the buttons
- `apps/web/components/fleet/missions/MissionAnswerForm.vue` — the form of one item
- `apps/web/tests/pages/fleet-mission-steer.spec.ts` — tests of both

**US-008**
- `apps/web/tests/lib/notification-missions.spec.ts` — tests of the words

### Modifies

**US-001**
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — it lists every system writer with its key. The list gains `FleetMissionNoticeSubscriber` with `system.notification.fleet`, and the expected number of writers goes from 55 to 56; every other entry stays.
- `apps/api/src/notifications/notifications.module.spec.ts` — it checks which handlers the module registers. It gains a case for the mission notices; every other case stays.

**US-002**
- `apps/api/src/fleet/missions/mission-advance.service.spec.ts` — it builds `MissionAdvanceService` with eight arguments. It passes a ninth, a stub whose `record` resolves; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — it builds `MissionAdvanceService` too and passes the same ninth argument; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — the same ninth argument of `MissionAdvanceService`; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — the same ninth argument of `MissionAdvanceService`; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.merge.spec.ts` — the same ninth argument of `MissionAdvanceService`; every expectation stays.

**US-003**
- `apps/api/src/fleet/missions/mission-checkpoint.prepare.spec.ts` — it builds `MissionCheckpointService` with nine arguments. It passes a tenth, a stub whose `record` resolves; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.review.spec.ts` — the same tenth argument; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.ending.spec.ts` — the same tenth argument; every expectation stays.
- `apps/api/src/fleet/missions/mission-checkpoint.merge.spec.ts` — the same tenth argument; every expectation stays.

**US-004**
- `openapi.json` — generated from the API; it gains `MissionListItemDto` and its three fields. Regenerated, never edited by hand.

### Seams

- S1 (US-001 to US-002, US-003): the event that `MissionNotices.record` writes is accepted by `parseMissionNoticePayload`.
- S2 (US-002): `MissionTicker.tick` calls `MissionNotices.record` when it ends a mission, and not again on the next tick.
- S3 (US-002 to US-003): `MissionTicker.tick` calls `MissionNotices.record` when a checkpoint ends.
- S4 (US-004 to US-005, US-006): the list page and the mission page read `repository` from the two GET routes, and the list page also `createdAt` and `openItems`.
- S5 (US-005 to US-006, US-007): the mission page calls `get`, `pause`, `resume`, `stop` and `answer` of `useFleetMissions`.

## Acceptance Criteria

### US-001

1. [unit] `parseMissionNoticePayload` returns an equal payload for a valid payload of each of the seven notice kinds.
2. [unit] `parseMissionNoticePayload` returns null for each of: a `notice.kind` of `other`, a payload without `noticeId`, and a `merged` notice whose `prNumber` is the text `7`.
3. [unit] After `NotificationsModule` is initialised, `FanOutPublisher.getHandlers('fleet_mission_notice')` holds the handler of `FleetMissionNoticeSubscriber`.
4. [unit] `missionNoticeDraft` for an `items` notice returns the kind `mission_items`, the category `FLEET_NEEDS_YOU`, the link `/sandbox/missions/m1`, the source type `fleet_mission`, the source id of the payload's `noticeId`, and the notice's `text` as body.
5. [unit] `missionNoticeDraft` for a `paused` notice with the reason `checkpoint_failed` and the detail `ci did not finish` returns the body `ci did not finish` and `params` with both.
6. [unit] `missionNoticeDraft` for a `stopped` notice with the reason `red_phases` and a null detail returns the body `red_phases` and the empty text as `params.detail`.
7. [unit] `missionNoticeDraft` for a `to_merge` notice for pull request 7 with a null reason returns the title `Mission demo: pull request #7 waits for a person to merge it` and a null body.
8. [unit] `missionNoticeDraft` for a `budget` notice with `4.1000` and `5.0000` returns the title `Mission demo has spent $4.10 of $5.00`.
9. [unit] The handler that `FleetMissionNoticeSubscriber` registers on `FLEET_MISSION_NOTICE` delivers one draft to the creator and one to the approver when they are two users.
10. [unit] That handler delivers one draft when the creator is also the approver.
11. [unit] That handler delivers one draft, to the approver, when the creator is an agent.
12. [unit] That handler delivers nothing for a malformed payload and resolves.
13. [unit] That handler delivers nothing when `projectSlug` answers null.
14. [integration] `FleetNotificationReader.approverOf` returns the `approverId` of a request whose `approverType` is `USER`, and null for a request that nobody decided.

### US-002

1. [unit] `MissionNotices.record` records one outbox event of the type `fleet_mission_notice` whose payload `parseMissionNoticePayload` accepts, with the mission's name, `approvalRequestId` and creator.
2. [unit] Two calls of `MissionNotices.record` with a `paused` notice give two different `noticeId` values.
3. [unit] `MissionNotices.record` gives a `budget` notice the `noticeId` `m1:budget` for the mission `m1`.
4. [unit] `MissionTicker.tick` records a `stopped` notice with the reason `red_phases` when it stops a mission after three red phases.
5. [unit] A second `MissionTicker.tick` after that stop records no further notice.
6. [unit] `MissionTicker.tick` records a `completed` notice when it completes a mission.
7. [unit] `MissionTicker.tick` records a `paused` notice with the reason `waiting_for_answers` when it pauses a mission for that reason.
8. [unit] `MissionTicker.tick` records an `items` notice with `count` 2 and both texts when a finished phase asked two new questions.
9. [unit] `MissionTicker.tick` records no `items` notice when a finished phase asked only a question that is already open.
10. [unit] `MissionTicker.tick` records no `items` notice for a phase with a new question that finished after its mission was stopped, nor for one that ends the mission with `gates_unavailable`.
11. [unit] `MissionTicker.tick` records a `budget` notice when the stored spend goes from 2.3000 to 2.4000 of a cap of 3.0000.
12. [unit] `MissionTicker.tick` records no `budget` notice when the stored spend goes from 2.4000 to 2.7000 of a cap of 3.0000, nor when it goes from 2.0000 to 3.0000.
13. [unit] `MissionTicker.tick` records no notice when it pauses a mission because a person cancelled its phase job.
14. [integration] `MissionTicker.tick` leaves one outbox event of the type `fleet_mission_notice` and one audit entry `mission reached 80% of its budget` for a mission whose spend passes 80% of its cap while its phase job is still running.
15. [integration] A mission that a person stops through `POST /projects/:slug/fleet/missions/:id/stop` leaves no outbox event of that type.

### US-003

1. [unit] `MissionTicker.tick` records a `merged` notice with the checkpoint's `prNumber` when a checkpoint ends with `mergeOutcome` `merged`.
2. [unit] `MissionTicker.tick` records that `merged` notice also for a mission that a person stopped while the merge ran.
3. [unit] `MissionTicker.tick` records a `to_merge` notice with the reason `the default branch is not protected` when a checkpoint ends with `mergeOutcome` `blocked` and that detail.
4. [unit] `MissionTicker.tick` records a `to_merge` notice with a null reason when a checkpoint of a mission without `mergeAllowed` ends `clean`.
5. [unit] `MissionTicker.tick` records no notice when a checkpoint ends `clean` with the detail `nothing to review`.
6. [unit] `MissionTicker.tick` records no notice when a checkpoint ends with `findings`.
7. [unit] `MissionTicker.tick` records one `paused` notice with the reason `checkpoint_failed` and the checkpoint's detail when a checkpoint ends `failed`.
8. [unit] `MissionTicker.tick` records a `stopped` notice with the reason `budget` when a review cannot be dispatched because the cap is reached.
9. [unit] `MissionTicker.tick` records a `paused` notice with the refusal as detail when a budget rule refuses the review job.
10. [unit] `MissionTicker.tick` records no notice when `updateCheckpoint` answers false for the end of a checkpoint.

### US-004

1. [integration] `GET /projects/:slug/fleet/missions` answers each mission with its `createdAt`.
2. [integration] `GET /projects/:slug/fleet/missions` answers each mission with `repository` as `owner/name` of its own repository.
3. [integration] `GET /projects/:slug/fleet/missions` answers `openItems` 2 for a `RUNNING` mission with one open question, one open `needs_person` item and one answered question.
4. [integration] `GET /projects/:slug/fleet/missions` answers `openItems` 0 for a `STOPPED` mission with an open question.
5. [integration] `GET /projects/:slug/fleet/missions/:id` answers with `createdAt`, `repository` and `openItems`.
6. [integration] `overviews` with an empty list answers an empty map.
7. [integration] `POST /projects/:slug/fleet/missions/:id/pause` answers without `openItems`.

### US-005

1. [unit] `useFleetMissions('web').list(2)` gets `/projects/web/fleet/missions?current=2&size=20`.
2. [unit] `useFleetMissions('web').answer('m1', 'i1', 'yes')` posts `{ answer: 'yes' }` to `/projects/web/fleet/missions/m1/items/i1/answer`.
3. [unit] `useFleetMissions('web').stop('m1')` answers `{ kind: 'pending', request }` when the API answers with an object that has a `permissionKey`.
4. [unit] `useFleetMissions('web').pause('m1')` answers `{ kind: 'done', value }` with the mission that the API answers.
5. [unit] `isLiveMission` returns true for `PENDING`, `RUNNING` and `PAUSED`, and false for `STOPPED` and `COMPLETED`.
6. [unit] The list page shows a row with the name, the repository and the state of a mission, linked to `/web/missions/m1`.
7. [unit] The list page shows the number of open items in the row of a mission with `openItems` 2.
8. [unit] The list page shows no number of open items in the row of a mission with `openItems` 0.
9. [unit] The list page asks for page 2 when the next button is clicked.
10. [unit] The list page shows `fleet.missions.list.empty` for a project without missions.
11. [unit] The list page shows the error state and no row when a later read fails.
12. [unit] The sidebar of a project links to `/web/missions` with the label `nav.missions`.
13. [unit] The breadcrumbs of `/web/missions/m1` are Koda, the project, `nav.missions` with a link to `/web/missions`, and `fleet.missions.detail.title`.
14. [unit] `projectNavGroup('/web/missions/m1')` returns `fleet` and `projectNavParent('/web/missions/m1')` returns `missions`.
15. [unit] The command palette of a project offers a destination `nav.missions` that opens `/web/missions`.

### US-006

1. [unit] The mission page shows the name, the branch, the state and the repository that `get` answers.
2. [unit] The mission page links a `PENDING` mission to `/web/approvals?id=a1` for the approval request `a1`.
3. [unit] The mission page shows the words of `fleet.missions.stopReason.review_rounds` for a mission stopped with that reason.
4. [unit] The mission page shows `stopDetail` of a paused mission whose `stopReason` is null, and no `fleet.missions.detail.why` section for a paused mission without a reason and a detail.
5. [unit] The mission page shows `fleet.missions.checkpoints.mergedAs` with `3f2a9c1b7d4e` for a checkpoint with `mergeOutcome` `merged` and a `mergeSha` that starts with those characters.
6. [unit] The mission page shows `fleet.missions.checkpoints.notMerged` with the detail for a checkpoint with `mergeOutcome` `blocked`.
7. [unit] The mission page shows each finding of a checkpoint with its severity.
8. [unit] The mission page links a checkpoint to its `prUrl`, and to `#` for a `prUrl` that starts with `javascript:`.
9. [unit] The mission page links a phase to `/web/fleet/jobs/j1` for the job `j1`.
10. [unit] The mission page shows the summary `<b>built</b>` of a phase as that text and renders no `b` element for it.
11. [unit] The mission page lists the newest phase first and the newest checkpoint first.
12. [unit] The mission page starts polling every 15 seconds for a `RUNNING` mission and does not for a `COMPLETED` one, and stops polling when a poll answers `COMPLETED`.
13. [unit] The mission page keeps showing the mission when a poll fails.
14. [unit] The mission page shows `fleet.missions.detail.notFound` when `get` fails with 404, and `fleet.missions.detail.loadFailed` when it fails with 500.
15. [unit] Each of `plan_complete`, `budget`, `max_phases`, `red_phases`, `review_rounds`, `no_progress`, `gates_unavailable`, `phase_failed`, `engine_failed`, `approval_rejected`, `stopped_by_person`, `creator_lost_access`, `waiting_for_answers` and `checkpoint_failed` has a text under `fleet.missions.stopReason` in both `en.json` and `zh.json`.

### US-007

1. [unit] To a viewer with `fleet.mission.steer` the mission page shows Pause and Stop, and no Resume, for a `RUNNING` mission, and Resume and Stop, and no Pause, for a `PAUSED` one.
2. [unit] Pause is enabled again after a pending pause when a later read of its approval request answers `rejected`, and stays disabled while that read answers `pending`.
3. [unit] The mission page shows none of the three buttons to a viewer without `fleet.mission.steer`.
4. [unit] Clicking Pause calls `pause` with the mission's id and then reads the mission again.
5. [unit] Clicking Stop calls `stop` only after a confirmation with the body `fleet.missions.steer.stopBody` was accepted.
6. [unit] Stop stays disabled after `stop` answered `pending`, and the page links to `/web/approvals?id=r1` for the request `r1`.
7. [unit] The mission page shows the API's error text when `resume` rejects, and reads the mission again.
8. [unit] The mission page shows an answer form for an open item of a `PAUSED` mission to a viewer with `fleet.mission.answer`.
9. [unit] The mission page shows no answer form for an open item of a `STOPPED` mission.
10. [unit] The mission page shows no answer form to a viewer without `fleet.mission.answer`.
11. [unit] Submitting the form of the item `i1` calls `answer` with the mission's id, `i1` and the trimmed text.
12. [unit] Submitting a form with only spaces shows `fleet.missions.answer.required` and does not call `answer`.
13. [unit] A text typed into the form of an open item is still there after a poll returned the same, still unanswered item.
14. [unit] The mission page shows the answer and the person's name for an answered item, and `fleet.missions.items.nextPhase` when its `deliveredPhase` is null.
15. [unit] A mission paused with `waiting_for_answers` shows `fleet.missions.steer.answerFirst` while a question is open, and not once every question is answered.

**Out of scope:**
- US-007 only: a case for the limit of 4000 characters, and one for a pending answer, which uses `useHeldRequests` like a pending stop.

### US-008

1. [unit] `notificationText` returns a text with the mission's name for each of the seven kinds in both `en.json` and `zh.json`.
2. [unit] `notificationText` for `mission_items` with `count` 2 returns a text that holds `2`.
3. [unit] `notificationDetail` for `mission_paused` with the reason `checkpoint_failed` and the detail `ci did not finish` returns the words of that reason, `: ` and the detail.
4. [unit] `notificationDetail` for `mission_stopped` with the reason `red_phases` and an empty detail returns the words of that reason alone.
5. [unit] `notificationDetail` for `mission_paused` with an empty reason and the detail `daily cap reached` returns `daily cap reached`.
6. [unit] `notificationDetail` for `mission_stopped` with the reason `some_new_reason` returns `humanizeCode('some_new_reason')`.
7. [unit] `notificationDetail` for `mission_items` returns the notification's body.
8. [unit] The description of `notifications.categories.FLEET_NEEDS_YOU` names missions in both `en.json` and `zh.json`.
