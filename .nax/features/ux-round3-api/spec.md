# SPEC: Round 3 UI audit, deferred API items

## Summary

The Round 3 UI audit (`docs/ux/redesign/AUDIT-2026-11.md`, section "Round 3") left twelve items whose web half shipped in #560 but which need an API field, filter or route before the web can finish them: R3-6, R3-8, R3-18, R3-22, R3-23, R3-27, R3-30, R3-42, R3-44, R3-45, R3-52 and R3-54. This feature adds the API halves (a ticket `type` on PATCH, a deleted flag on dashboard activity, status from/to on timeline rows, `threadId` on fleet jobs, a cron preview route, an Active/Closed split of the thread list, a code-intel index status route, SLO targets, role member counts, and resolving a runner-offline notification when its health alert closes) and the web changes that consume them.

## Motivation

Each item is a visible defect on a live page today:

- R3-8: dashboard activity rows for a deleted ticket link to "Ticket not found".
- R3-18: ticket edit mode cannot change the ticket type; a `type` in the PATCH body is silently dropped.
- R3-22: the schedule dialog has no next-run preview; the web app has no cron library and the API computes `nextFireAt` only after saving.
- R3-23: the threads "Active" tab lists threads whose runner session has closed, because Active means only "not archived".
- R3-27: the workspace New thread page has no first-message field (the project page has one since #560).
- R3-30: the job detail names the thread as plain text; the job DTO carries `threadTitle` but no `threadId` to link.
- R3-42: Code Intel's empty state cannot say which repo is indexed or when; the index route is POST-only.
- R3-44: timeline rows say "Status changed" without from/to; the `TicketEvent.data` column is never mapped.
- R3-45: the SLO page shows values with no target.
- R3-52: "Runner wk-mac is offline" stays in the notification list after the runner is back, because closing the health alert never touches its notifications.
- R3-54: the roles list has no member count.
- R3-6: KB search for "negate" misses an open ticket because only closed tickets are indexed; the page does not say so.

## Design

### Owner decisions (2026-12-02)

- R3-23: on both thread lists (project and workspace), "Active" means not archived and the session has not ended (no session yet, or session state `live`). A new "Closed" tab lists not-archived threads whose session state is `closed` or `failed`. "Archived" is unchanged.
- R3-6: KB indexing stays close-only (`project.autoIndexOnClose`). The KB page says it covers closed tickets and documents; no indexing change.
- R3-52: when a fleet health alert closes, its notifications are marked read and get a `resolvedAt`; they stay in the list as history, shown as resolved.
- R3-8: a deleted ticket's activity row shows the ref and title as plain text with a "deleted" label, not a link.
- R3-18: `type` is editable through the existing `PATCH /projects/:slug/tickets/:ref` and its existing `ticket.update` key; no new permission.
- R3-22: a preview route in the API returns the next three fires; the web adds no cron dependency.
- R3-42: a new status route reports the AST symbol index (the index Code Intel search reads), per repo.
- R3-45: targets are API constants taken from SPEC-005 and returned in the SLO response.
- R3-54: `memberCount` counts distinct principals bound to the role in any scope, on `GET /roles` only.

### Integration

Symbols read only (verified 2026-12-02):

- `TicketType` in `apps/api/src/common/enums.ts`: `BUG | ENHANCEMENT | TASK | QUESTION`.
- `fieldsSummary(patch)` in `apps/api/src/audit/audit-summary.ts`: `"fields: a, b"` over the defined keys, sorted.
- `CronInputError` (`failure: 'syntax' | 'timezone' | 'too_frequent'`), `assertCronAllowed(cron, timezone, now): { cron; timezone }` and `nextFireAfter(cron, timezone, after): Date` in `apps/api/src/fleet/schedules/cron-schedule.ts`; `cronProblem(error)` in `schedules.service.ts` maps a `CronInputError` to `ValidationAppException` (`fleet.scheduleCronTooFrequent` for `too_frequent`, else `fleet.scheduleInput`).
- `ThreadSession.state: 'live' | 'closed' | 'failed'` in `apps/api/src/fleet/threads/domain/chat-thread.domain.ts`; `ChatThread.session` is `Json?` (null until a session starts).
- `recordStatusChangedEvent` in `ticket-transitions.service.ts` writes a `TicketEvent` with action `status_changed` and data `{ fromStatus, newStatus }`; `PrismaEventsRepository.createTicketEvent` stores `data` as a JSON string.
- `AuditRecorder.audited(fn, entriesOf)` runs `fn` and the audit entries inside one `txManager.run`.
- `Notification` has `@@unique([userId, sourceType, sourceId, kind])`; fleet health notifications use `sourceType` `fleet_health_alert` and `sourceId` = the alert id (`fleet-notification-drafts.ts`, `healthDrafts`).
- `RoleBinding(principalType, principalId, roleId, projectId?)` in `apps/api/prisma/schema.prisma`.
- Web: `useApi()` / `$api`, `apiPath`, `extractApiError`, `useAppToast()` (`success`, `error`), `pendingApproval(answer, key)` in `apps/web/lib/approval-requests.ts`, `firstMessageBody(value)` in `apps/web/lib/thread-create.ts`.

Symbols this feature changes. The baseline only locates the code; implement the target.

- `UpdateTicketDto` (`apps/api/src/tickets/dto/update-ticket.dto.ts`) and `UpdateTicketData` (`tickets/domain/ticket.domain.ts`). Baseline: `title`, `description`, `priority`, `status`. Target: also `type?: TicketType`, validated with `@IsEnum(TicketType, { message: 'common.validation.isEnum' })`.
- `TicketsService.toUpdateData(dto)`. Baseline: copies `title`, `description`, `priority`. Target: also copies `type` when defined; both the direct path (`applyUpdate`) and the with-status path (`fieldPatch`) use it, so the `TICKET_UPDATED` event data and the `ticket.update` audit summary include `type`.
- `TicketLabel` and `readTicketLabels` (`apps/api/src/common/utils/event-labels.ts`). Baseline: `{ ref, title }`, select without `deletedAt`. Target: `{ ref, title, deleted: boolean }`, `deleted` true when the ticket's `deletedAt` is set.
- `HomeActivityRow`, `HomeActivityView` (`apps/api/src/home/home.types.ts`) and `HomeActivityDto` (`home/dto/home-dashboard.dto.ts`). Target: add `ticketDeleted: boolean` (false for agent and decision events and for an unknown ticket), set in `PrismaHomeRepository.findRecentActivity` and carried by `buildHomeView`.
- `TimelineEvent` (`apps/api/src/memory/timeline.service.ts`) and `TicketEventRow` (`memory/prisma-timeline.repository.ts`). Target: the row carries `data: string`; the event gains `statusChange: { from: string; to: string } | null`, set from `data.fromStatus` / `data.newStatus` when `action` is `status_changed` and both are non-empty strings, else null. Every mapper that builds a `TimelineEvent` (ticket, agent and decision events in `getProjectTimeline`, and `getTicketHistory`) sets it: null except on `status_changed` ticket events.
- `FleetJobDto` (`apps/api/src/fleet/jobs/dto/fleet-job.dto.ts`). Target: adds `threadId: string | null`, set wherever `threadTitle` is set (`FleetJobsService` list and `get`) and null exactly when `threadTitle` is null.
- `SchedulesService` gains `preview(cron: string, timezone: string, now: Date): { cron: string; timezone: string; nextFires: string[] }`; `ProjectFleetSchedulesController` gains `POST /projects/:slug/fleet/schedules/preview`.
- `ChatThreadRepository.list(scope, status, skip, take)` (`prisma-chat-thread.repository.ts`) and the two list routes (`threads.controller.ts`, `workspace-threads.controller.ts`). Baseline: `status` is `ACTIVE | ARCHIVED` and filters the column only. Target: `status` is `ACTIVE | CLOSED | ARCHIVED`; `ACTIVE` = column `ACTIVE` and session null or `session.state = 'live'`; `CLOSED` = column `ACTIVE` and `session.state` in `closed`, `failed`; `ARCHIVED` and omitted are unchanged.
- `AstIndexService`, `SymbolStore` and the concrete `PrismaCodeIntelRepository` gain `indexStatus(projectId)` (`ICodeIntelRepository` is unchanged: `SymbolStore` already depends on the concrete class); `CodeIntelController` gains `GET /code-intel/status`.
- `SloMetrics` (`apps/api/src/monitoring/slo-dashboard.service.ts`). Target: adds `targets: SloTargets` from the exported `SLO_TARGETS` in a new `apps/api/src/monitoring/slo-targets.ts`.
- `GET /roles` (`roles.controller.ts`, `RoleAdminService.listRoles`, `PrismaRoleRepository`). Target: answers `RoleListItemDto` (all `RoleDto` fields plus `memberCount: number`); `listRoles` reads the counts through a new repository method `countMembersByRole(): Promise<Map<string, number>>` (role id to distinct principals; a role with no bindings is absent and counts 0), called only after the `role.read` check passes. `RoleDto` itself is unchanged, so every other route keeps its shape.
- `Notification` gains `resolvedAt DateTime?` (migration); `NotificationRow`, `ROW_SELECT` and `NotificationDto` carry `resolvedAt` (`string | null` in the DTO). `NotificationsRepository` gains `resolveBySource(sourceType, sourceIds, now): Promise<number>`. `FleetHealthDetector`'s close path calls it inside the same `audit.audited` callback as `repo.close`, and only when `repo.close` returned a count above 0 (a close another replica already made writes no audit entry here, so it must write no notification either; the audit coverage contract counts that write). Because the notification rows are written later, by `FleetHealthAlertSubscriber` from the outbox, an alert can close before its notifications exist: `FleetHealthAlertsRepository` gains `isClosed(id): Promise<boolean>`, which reads the alert row with `SELECT "closedAt" ... FOR SHARE` (so it waits for an in-flight close transaction and sees its committed state) and answers true for a closed row and for an absent row (closed alerts are purged by retention). The subscriber, after `writer.deliver` commits, runs `isClosed` and, when true, `resolveBySource('fleet_health_alert', [alertId], new Date())` inside one `txManager.run`. `resolveBySource` is two `updateMany` calls: `resolvedAt` where `resolvedAt` is null, then `readAt` where `readAt` is null.

### API shapes

`POST /projects/:slug/fleet/schedules/preview` (key `fleet.schedule.read`, guards `ProjectMembershipGuard, RequiresGuard`, not approval-gated). Body `PreviewScheduleDto { cron: string; timezone: string }` with the same validators as `CreateScheduleDto`'s `cron` and `timezone`. Answer `JsonResponse.Ok(SchedulePreviewDto)`:

```json
{ "cron": "0 9 * * 1-5", "timezone": "Asia/Singapore", "nextFires": ["2026-12-03T01:00:00.000Z", "2026-12-04T01:00:00.000Z", "2026-12-07T01:00:00.000Z"] }
```

`preview` runs `assertCronAllowed(cron, timezone, now)` and then three chained `nextFireAfter` calls from `now` on the normalized values; a `CronInputError` maps through `cronProblem` to the same 400s as create.

`GET /code-intel/status?projectSlug=<slug>` (key `codeintel.read`, guards `ProjectMembershipGuard, RequiresGuard`, slug from the query as on `GET /code-intel/symbols`). Answer `JsonResponse.Ok(CodeIntelStatusDto)`:

```json
{ "symbolCount": 412, "repos": [ { "repoId": "repo_1", "symbolCount": 412, "lastIndexedAt": "2026-12-01T09:12:00.000Z", "commitHash": "4eb5539c2" } ] }
```

`repos` has one entry per `repoId` with symbols in the project, ordered by `lastIndexedAt` descending; `lastIndexedAt` is the latest `Symbol.updatedAt` of that repo and `commitHash` is the `commitHash` of that latest row, ties on `updatedAt` broken by `id` descending (a grouped count plus one `DISTINCT ON ("repoId")` raw read, or a second read per repo, both fit). A project with no symbols answers `{ "symbolCount": 0, "repos": [] }`.

`SLO_TARGETS`:

```ts
export interface SloTargets { retrievalLatencyP95MaxMs: number; staleHitRateMax: number; provenanceCoverageMin: number; leakageIncidentsMax: number }
export const SLO_TARGETS: SloTargets = { retrievalLatencyP95MaxMs: 500, staleHitRateMax: 0.05, provenanceCoverageMin: 0.99, leakageIncidentsMax: 0 };
```

### Web

- Ticket page (`TicketHeader.vue` edit mode, saved by `pages/[project]/tickets/[ref].vue`): a type select (the four `TicketType` values, labels from the existing ticket type i18n keys) next to priority; save sends `type` in the PATCH body.
- `HomeActivityList.vue`: when `ticketDeleted` is true the ref and title render as plain text followed by a `home.activity.deleted` label, and no link.
- Timeline (`pages/[project]/timeline.vue`, `useTimelineEvents` type): a row with `statusChange` shows `t('timeline.statusChange', { from, to })` with humanized status names instead of the bare action.
- Job detail (`pages/[project]/fleet/jobs/[id]/index.vue`): the thread row links to `/<slug>/threads/<threadId>` when `threadId` is set; it stays plain text when only `threadTitle` is set. Mutation responses (cancel, requeue, config) send `threadId` null like `threadTitle`, so `preserveJobLabels` (`lib/fleet-job-labels.ts`) carries `threadId` over too.
- `ScheduleEditDialog.vue`: after the cron and timezone inputs settle (debounced 400 ms) the dialog posts to the preview route and lists the three fires in the browser's local time; a 400 shows the API error under the cron field; the preview never blocks Save.
- Thread lists (`pages/[project]/threads/index.vue`, `pages/threads/index.vue`, `components/fleet/threads/ThreadListTable.vue`): tabs Active, Closed, Archived, each sending its `status`; the table's `status` prop gains `CLOSED` with its own empty state. New keys `fleet.threads.list.closed` and `fleet.threads.list.emptyClosed`.
- Workspace New thread (`pages/threads/new.vue`): an optional first-message textarea; after a create that returns a thread the page posts the message to `POST /threads/:id/messages` (body from `firstMessageBody`) before navigating; a 202 approval answer to the create shows `fleet.threads.new.createApproval` and navigates to `/approvals?id=<id>`, and sends no message.
- Code Intel (`pages/[project]/code-intel.vue`): the empty state lists each indexed repo with its symbol count and last indexed time, or says nothing is indexed yet.
- SLOs (`pages/admin/slos.vue`): each targeted metric shows its target and a met / missed marker. Met means p95 latency `<` `retrievalLatencyP95MaxMs`, stale hit rate `<` `staleHitRateMax`, provenance coverage `>=` `provenanceCoverageMin`, leakage incidents `<=` `leakageIncidentsMax` (SPEC-005). With `sampleCount` 0 every marker reads "no data" instead. `memoryGrowthRate` has no target and shows none.
- Roles (`pages/admin/roles.vue`): a Members column with `memberCount`.
- KB (`pages/[project]/kb.vue`): a muted line under the search box: `kb.scopeNote` ("Searches documents and closed tickets.").
- Notifications (`components/NotificationBell.vue`, `pages/notifications.vue`): an item with `resolvedAt` shows a `notifications.resolved` badge.

Every new string has `en` and `zh` keys.

### Failure Handling

| Failure | Behaviour | Owner |
|:---|:---|:---|
| PATCH with `type` not in `TicketType` | 400 `common.validation.isEnum`, nothing written | US-001 |
| Activity or timeline event for a ticket id with no row | `ticketDeleted` false, `ticketRef` null (unchanged) | US-002 |
| `status_changed` event whose `data` is not valid JSON or lacks `fromStatus` / `newStatus` | `statusChange` null; the row still lists | US-002 |
| Preview with a bad cron, unknown zone or too-frequent cron | 400, same codes as create (`fleet.scheduleInput`, `fleet.scheduleCronTooFrequent`) | US-003 |
| Thread list `status` outside `ACTIVE`, `CLOSED`, `ARCHIVED` | 400 `threads.input` (unchanged rule, new value set) | US-004 |
| Code-intel status for a project with no symbols | `{ symbolCount: 0, repos: [] }` | US-005 |
| Health alert close where no notification exists for that alert | close still commits; `resolveBySource` returns 0 | US-006 |
| Alert closes before the subscriber writes its notifications | the subscriber resolves them right after delivering | US-006 |
| `resolveBySource` throws | the close and its audit entry roll back; the next detect tick retries | US-006 |
| Web preview request fails (network or 400) | message under the cron field; Save stays enabled | US-009 |
| Workspace first-message post fails after create | the thread is kept; error toast `fleet.threads.new.firstMessageFailed`; navigation proceeds | US-010 |
| Code-intel status request fails | the empty state keeps its current text; no toast | US-011 |

## Out of Scope

- Indexing open tickets into the KB, or changing `autoIndexOnClose`; R3-6 is only a page note.
- A permission key for changing ticket type separate from `ticket.update`.
- Changing ticket status from edit mode; status changes stay with the workflow.
- Hiding activity rows of deleted tickets; they stay listed, unlinked.
- A cron library in the web app; the preview comes only from the API route.
- Previewing more than three fires, or a preview on the schedule list rows.
- Moving a thread between Active and Closed by a new THREAD job that is still queued after its session closed; the tab follows `session.state` only.
- Thread list counts per tab.
- A per-repo knowledge-index status (`KnowledgeRepoIndex`) on the Code Intel page; it reports the AST symbol index only.
- Configurable SLO targets (env or admin setting); they are constants.
- Per-scope (per-project) role member counts; `memberCount` counts principals across all scopes.
- A live push (`notification` bus event) when notifications are resolved; the bell picks the change up on its next fetch.
- Resolving notifications of anything other than fleet health alerts (`sourceType` `fleet_health_alert`).
- Email or CLI changes for resolved notifications.
- R3-35 (escalation metric definition) and R3-34 (identical looping/expensive lists); ruled no API change.
- R3-32 runner configuration detail on the fleet overview, and the other partly fixed Round 3 rows not named in the Summary.
- Updating the Round 3 rows in `docs/ux/redesign/AUDIT-2026-11.md`; done by hand after merge with the PR number.

## Stories

### US-001: Ticket type is editable through PATCH

No dependencies. Workdir: `apps/api`.

Adds `type?: TicketType` to `UpdateTicketDto` and `UpdateTicketData`, copies it in `TicketsService.toUpdateData`, so both the direct update and a PATCH that also changes status write it, record it in the `TICKET_UPDATED` event data and in the `ticket.update` audit summary. Regenerates `openapi.json` with `bun run api:export-spec`.

### US-002: Deleted flag on dashboard activity and status from/to on timeline rows

No dependencies. Workdir: `apps/api`.

`readTicketLabels` returns `deleted`; `findRecentActivity` sets `ticketDeleted` on every activity row and `buildHomeView` and `HomeActivityDto` carry it. The timeline repository returns `data` for ticket events and `TimelineService` maps `statusChange` for `status_changed` events in both `getProjectTimeline` and `getTicketHistory`. Regenerates `openapi.json`.

### US-003: Fleet job threadId and schedule cron preview

No dependencies. Workdir: `apps/api`.

`FleetJobDto.threadId`, set beside `threadTitle` in the list and detail reads. `SchedulesService.preview`, `PreviewScheduleDto`, `SchedulePreviewDto` and `POST /projects/:slug/fleet/schedules/preview` under `fleet.schedule.read`. Regenerates `openapi.json`.

### US-004: Thread lists split Active and Closed by session state

No dependencies. Workdir: `apps/api`.

`ChatThreadRepository.list` filters `ACTIVE` (session null or live), `CLOSED` (session closed or failed) and `ARCHIVED`; the project and workspace list routes accept `CLOSED`.

### US-005: Code-intel status, SLO targets and role member counts

No dependencies. Workdir: `apps/api`.

`GET /code-intel/status` with `CodeIntelStatusDto` through `AstIndexService.indexStatus`, `SymbolStore.indexStatus` and `PrismaCodeIntelRepository.indexStatus`. `SLO_TARGETS` in `slo-targets.ts` and `SloMetrics.targets`. `RoleListItemDto` with `memberCount` on `GET /roles`, counted by one grouped read in `PrismaRoleRepository`. Regenerates `openapi.json`.

### US-006: A closed fleet health alert resolves its notifications

No dependencies. Workdir: `apps/api`.

`Notification.resolvedAt` and its migration; `NotificationsRepository.resolveBySource`; `FleetHealthDetector`'s close path resolves the closed alerts' notifications in the same transaction; `NotificationDto.resolvedAt`. Regenerates `openapi.json`.

### US-007: Endpoint e2e coverage for the new and changed routes

Depends on US-001, US-003, US-004, US-005, US-006. Workdir: `apps/api`.

Adds a happy path and one error case for `POST /projects/:slug/fleet/schedules/preview`, `GET /code-intel/status` and the `CLOSED` thread list filter, and one case each for the changed shapes (ticket `type` on PATCH, `memberCount` on `GET /roles`, `resolvedAt` on `GET /me/notifications`) to `test/e2e/api-endpoint/endpoint.e2e.spec.ts`, as the api-testing rule requires.

### US-008: Web ticket type edit, deleted activity rows and timeline from/to

Depends on US-001, US-002. Workdir: `apps/web`.

Type select in `TicketHeader.vue` edit mode, sent by the ticket page save; `HomeActivityList.vue` deleted rendering; timeline `statusChange` rendering and the `TimelineEvent` web type. i18n keys `home.activity.deleted`, `timeline.statusChange`, `tickets.fields.type` (if absent) in en and zh.

### US-009: Web job thread link and schedule cron preview

Depends on US-003. Workdir: `apps/web`.

Job detail links the thread by `threadId`. `ScheduleEditDialog.vue` previews the next three fires through a new composable `useSchedulePreview(slug)` that posts to the preview route.

### US-010: Web thread Closed tab and workspace first message

Depends on US-004. Workdir: `apps/web`.

Active / Closed / Archived tabs on both thread list pages; the workspace New thread first-message field and post, with the approval-pending branch.

### US-011: Web Code Intel status, SLO targets, role member counts and KB scope note

Depends on US-005. Workdir: `apps/web`.

Code Intel empty state from `GET /code-intel/status`; SLO page targets and met / missed markers; roles Members column; KB scope note.

### US-012: Web resolved notifications

Depends on US-006. Workdir: `apps/web`.

`resolvedAt` on the web `NotificationDto` type (`lib/notification-types.ts`); a resolved badge in the bell popover and on the notifications page.

### Context Files

**US-001**
- `apps/api/src/tickets/tickets.service.ts`
- `apps/api/src/tickets/dto/update-ticket.dto.ts`
- `apps/api/src/tickets/domain/ticket.domain.ts`
- `apps/api/src/common/enums.ts`
- `apps/api/test/integration/tickets/gated-ticket-write-routes.integration.spec.ts`

**US-002**
- `apps/api/src/common/utils/event-labels.ts`
- `apps/api/src/home/prisma-home.repository.ts`
- `apps/api/src/home/home.types.ts`
- `apps/api/src/memory/timeline.service.ts`
- `apps/api/src/memory/prisma-timeline.repository.ts`

**US-003**
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts`
- `apps/api/src/fleet/jobs/dto/fleet-job.dto.ts`
- `apps/api/src/fleet/schedules/cron-schedule.ts`
- `apps/api/src/fleet/schedules/schedules.service.ts`
- `apps/api/src/fleet/schedules/project-fleet-schedules.controller.ts`

**US-004**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`
- `apps/api/src/fleet/threads/threads.controller.ts`
- `apps/api/src/fleet/threads/workspace-threads.controller.ts`
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts`

**US-005**
- `apps/api/src/code-intel/code-intel.controller.ts`
- `apps/api/src/code-intel/symbol-store.ts`
- `apps/api/src/monitoring/slo-dashboard.service.ts`
- `apps/api/src/permissions/prisma-role.repository.ts`
- `apps/api/src/permissions/dto/role.dto.ts`

**US-006**
- `apps/api/src/notifications/fleet/fleet-health.detector.ts`
- `apps/api/src/notifications/fleet/fleet-health-alerts.repository.ts`
- `apps/api/src/notifications/notifications.repository.ts`
- `apps/api/src/notifications/me-notifications.service.ts`
- `apps/api/src/notifications/fleet/fleet-notification-drafts.ts`

**US-007**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts`
- `apps/api/src/fleet/schedules/project-fleet-schedules.controller.ts`
- `apps/api/src/code-intel/code-intel.controller.ts`
- `apps/api/src/fleet/threads/threads.controller.ts`

**US-008**
- `apps/web/components/TicketHeader.vue`
- `apps/web/pages/[project]/tickets/[ref].vue`
- `apps/web/components/home/HomeActivityList.vue`
- `apps/web/pages/[project]/timeline.vue`
- `apps/web/composables/useTimelineEvents.ts`

**US-009**
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue`
- `apps/web/components/fleet/ScheduleEditDialog.vue`
- `apps/web/composables/useApi.ts`

**US-010**
- `apps/web/pages/[project]/threads/index.vue`
- `apps/web/pages/threads/index.vue`
- `apps/web/pages/threads/new.vue`
- `apps/web/pages/[project]/threads/new.vue`
- `apps/web/lib/thread-create.ts`

**US-011**
- `apps/web/pages/[project]/code-intel.vue`
- `apps/web/pages/admin/slos.vue`
- `apps/web/pages/admin/roles.vue`
- `apps/web/pages/[project]/kb.vue`

**US-012**
- `apps/web/components/NotificationBell.vue`
- `apps/web/pages/notifications.vue`
- `apps/web/lib/notification-types.ts`

### Creates

**US-003**
- `apps/api/src/fleet/schedules/dto/preview-schedule.dto.ts` — `PreviewScheduleDto` and `SchedulePreviewDto`.

**US-005**
- `apps/api/src/code-intel/dto/code-intel-status.dto.ts` — `CodeIntelStatusDto` and `CodeIntelRepoStatusDto`.
- `apps/api/src/monitoring/slo-targets.ts` — `SloTargets` and `SLO_TARGETS`.
- `apps/api/src/permissions/dto/role-list-item.dto.ts` — `RoleListItemDto`.

**US-006**
- `apps/api/prisma/migrations/20261202000000_notification_resolved_at/migration.sql` — adds the nullable `resolvedAt` column to `Notification`.

**US-009**
- `apps/web/composables/useSchedulePreview.ts` — posts to the preview route and returns `nextFires`.

### Modifies

**US-001**
- `apps/api/src/tickets/dto/update-ticket.dto.ts` — adds the optional `type` field with the `TicketType` enum validator.
- `apps/api/src/tickets/domain/ticket.domain.ts` — `UpdateTicketData` gains `type?: TicketType`.
- `apps/api/src/tickets/tickets.service.ts` — `toUpdateData` copies `type`.
- `apps/api/src/tickets/tickets.service.spec.ts` — any expectation that pins the `TICKET_UPDATED` event data or the update data object to exactly `title`, `description`, `priority` may now see `type` when the input sets it; existing inputs without `type` keep their exact expectations.
- `openapi.json` — regenerate with bun run api:export-spec for `UpdateTicketDto.type`.

**US-002**
- `apps/api/src/common/utils/event-labels.ts` — `TicketLabel` gains `deleted`; the select reads `deletedAt`.
- `apps/api/src/common/utils/event-labels.spec.ts` — its AC-8 label map expectation gains `deleted: false` and its AC-9 select literal gains `deletedAt: true`; adds the `deleted` cases; every other assertion stays.
- `apps/api/src/home/prisma-home.repository.ts` — every activity row gets `ticketDeleted`.
- `apps/api/src/home/home.types.ts` — `HomeActivityRow` and `HomeActivityView` gain `ticketDeleted`; `buildHomeView` carries it.
- `apps/api/src/home/dto/home-dashboard.dto.ts` — `HomeActivityDto` gains `ticketDeleted`.
- `apps/api/src/home/home.types.spec.ts` — its activity fixtures and exact view expectations lack `ticketDeleted`; fixtures gain `ticketDeleted: false` and the expectations gain the same field, every other assertion stays.
- `apps/api/src/home/prisma-home.repository.activity.spec.ts` — its mocked ticket label rows and exact activity row expectations lack `deletedAt` / `ticketDeleted`; they gain them, every other assertion stays.
- `apps/api/src/memory/prisma-timeline.repository.ts` — `TicketEventRow` gains `data`.
- `apps/api/src/memory/timeline.service.ts` — `TimelineEvent` gains `statusChange`; both mappers set it.
- `apps/api/src/memory/timeline.service.spec.ts` — adds the `statusChange` cases; existing cases stay.
- `apps/api/src/fleet/assistant/tools/knowledge-tools.spec.ts` — its `event(): TimelineEvent` fixture literal lacks the new required `statusChange`; it gains `statusChange: null`, every assertion stays.
- `openapi.json` — regenerate with bun run api:export-spec for `HomeActivityDto.ticketDeleted`.

**US-003**
- `apps/api/src/fleet/jobs/dto/fleet-job.dto.ts` — `FleetJobDto` gains `threadId`; the summary mapper sets it to null beside `threadTitle`.
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — the list and `get` set `threadId` where they set `threadTitle`.
- `apps/api/src/fleet/jobs/fleet-jobs.labels.spec.ts` — adds the `threadId` cases beside the `threadTitle` ones; existing cases stay.
- `apps/api/src/fleet/schedules/schedules.service.ts` — adds `preview`.
- `apps/api/src/fleet/schedules/project-fleet-schedules.controller.ts` — adds the preview route.
- `openapi.json` — regenerate with bun run api:export-spec for `FleetJobDto.threadId` and the preview route.

**US-004**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `list` filters by session state for `ACTIVE` and `CLOSED`.
- `apps/api/src/fleet/threads/threads.controller.ts` — the list accepts `CLOSED`.
- `apps/api/src/fleet/threads/workspace-threads.controller.ts` — the list accepts `CLOSED`.
- `apps/api/src/fleet/threads/threads.controller.spec.ts` — adds the project list `CLOSED` and `OPEN` cases; existing cases stay.
- `apps/api/src/fleet/threads/workspace-threads.controller.spec.ts` — adds the workspace list `CLOSED` and `OPEN` cases; existing cases stay.

**US-005**
- `apps/api/src/code-intel/code-intel.controller.ts` — adds the status route.
- `apps/api/src/code-intel/ast-index.service.ts` — adds `indexStatus`.
- `apps/api/src/code-intel/symbol-store.ts` — adds `indexStatus`.
- `apps/api/src/code-intel/prisma-code-intel.repository.ts` — adds the grouped symbol read behind `indexStatus`.
- `apps/api/src/monitoring/slo-dashboard.service.ts` — `SloMetrics` gains `targets`.
- `apps/api/src/monitoring/slo-dashboard.service.spec.ts` — adds the `targets` cases; existing cases stay.
- `apps/api/src/monitoring/slo-dashboard.controller.spec.ts` — its `sampleMetrics: SloMetrics` literal lacks the now-required `targets`; it gains `targets: SLO_TARGETS`, every assertion stays.
- `apps/api/src/permissions/roles.controller.ts` — the role list route answers `RoleListItemDto[]`.
- `apps/api/src/permissions/role-admin.service.ts` — `listRoles` returns the roles with member counts.
- `apps/api/src/permissions/prisma-role.repository.ts` — adds the grouped member count read.
- `apps/api/src/permissions/test-helpers/in-memory-permissions.ts` — its `roleRepo()` double has no `countMembersByRole`, so every `listRoles` call in the role admin service spec would throw; it gains `countMembersByRole` answering an empty map and pushing `'count-members'` onto `calls`.
- `openapi.json` — regenerate with bun run api:export-spec for the status route and `RoleListItemDto`.

**US-006**
- `apps/api/prisma/schema.prisma` — `Notification` gains `resolvedAt DateTime?`.
- `apps/api/src/notifications/notifications.repository.ts` — `ROW_SELECT` gains `resolvedAt`; adds `resolveBySource`.
- `apps/api/src/notifications/notification.types.ts` — `NotificationRow` gains `resolvedAt`.
- `apps/api/src/notifications/dto/notification.dto.ts` — `NotificationDto` gains `resolvedAt`.
- `apps/api/src/notifications/me-notifications.service.ts` — `toDto` maps `resolvedAt`.
- `apps/api/src/notifications/fleet/fleet-health.detector.ts` — injects `NotificationsRepository`; the close callback resolves the closed alerts' notifications.
- `apps/api/src/notifications/fleet/fleet-health.detector.spec.ts` — its constructor calls pass the existing collaborators only; they gain a `NotificationsRepository` double, every assertion stays.
- `apps/api/src/notifications/me-notifications.service.spec.ts` — exact DTO expectations lack `resolvedAt`; they gain `resolvedAt: null`, every other assertion stays.
- `apps/api/src/notifications/notifications-openapi.contract.spec.ts` — its sorted `NotificationDto` property list gains `resolvedAt`, every other assertion stays.
- `apps/api/src/notifications/fleet/fleet-health-alerts.repository.ts` — adds `isClosed`.
- `apps/api/src/notifications/fleet/fleet-health-alert.subscriber.ts` — injects `NotificationsRepository` and `FleetHealthAlertsRepository`; resolves after delivering when the alert is already closed.
- `apps/api/src/notifications/fleet/fleet-health-alert.subscriber.spec.ts` — its constructor calls pass the existing collaborators only; they gain the two repository doubles (alert open by default), every assertion stays.
- `openapi.json` — regenerate with bun run api:export-spec for `NotificationDto.resolvedAt`.

**US-007**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — adds cases for the preview route, the code-intel status route, the `CLOSED` thread filter, the ticket `type` patch, the role `memberCount` and the notification `resolvedAt`; existing cases stay.

**US-008**
- `apps/web/components/TicketHeader.vue` — edit mode gains the type select.
- `apps/web/pages/[project]/tickets/[ref].vue` — edit state and save carry `type`.
- `apps/web/components/home/HomeActivityList.vue` — deleted rows render unlinked with the label.
- `apps/web/lib/home-types.ts` — `HomeActivity` gains `ticketDeleted`.
- `apps/web/composables/useTimelineEvents.ts` — `TimelineEvent` gains `statusChange`.
- `apps/web/pages/[project]/timeline.vue` — renders `statusChange`.
- `apps/web/i18n/locales/en.json` — adds the US-008 keys.
- `apps/web/i18n/locales/zh.json` — adds the US-008 keys.

**US-009**
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue` — the thread row links by `threadId`.
- `apps/web/components/fleet/ScheduleEditDialog.vue` — shows the preview.
- `apps/web/lib/fleet-job-labels.ts` — `preserveJobLabels` carries `threadId`.
- `apps/web/lib/fleet-types.ts` — the web `FleetJobDto` type gains `threadId`.
- `apps/web/i18n/locales/en.json` — adds the US-009 keys.
- `apps/web/i18n/locales/zh.json` — adds the US-009 keys.

**US-010**
- `apps/web/pages/[project]/threads/index.vue` — Active, Closed, Archived tabs.
- `apps/web/pages/threads/index.vue` — Active, Closed, Archived tabs.
- `apps/web/components/fleet/threads/ThreadListTable.vue` — the `status` prop gains `CLOSED` and the Closed empty state.
- `apps/web/composables/useThreads.ts` — the list status type gains `CLOSED`.
- `apps/web/composables/useWorkspaceThreads.ts` — the list status type gains `CLOSED`.
- `apps/web/pages/threads/new.vue` — first-message field, post and approval branch.
- `apps/web/lib/workspace-thread-create.ts` — the workspace form schema gains the optional `firstMessage` field.
- `apps/web/i18n/locales/en.json` — adds the US-010 keys.
- `apps/web/i18n/locales/zh.json` — adds the US-010 keys.

**US-011**
- `apps/web/pages/[project]/code-intel.vue` — the empty state reads the status route.
- `apps/web/pages/admin/slos.vue` — targets and markers.
- `apps/web/pages/admin/roles.vue` — Members column.
- `apps/web/composables/useRoles.ts` — `Role` gains optional `memberCount?: number` (create and update answers carry none).
- `apps/web/pages/[project]/kb.vue` — scope note.
- `apps/web/i18n/locales/en.json` — adds the US-011 keys.
- `apps/web/i18n/locales/zh.json` — adds the US-011 keys.

**US-012**
- `apps/web/lib/notification-types.ts` — `NotificationDto` gains `resolvedAt`.
- `apps/web/components/NotificationBell.vue` — resolved badge.
- `apps/web/pages/notifications.vue` — resolved badge.
- `apps/web/i18n/locales/en.json` — adds `notifications.resolved`.
- `apps/web/i18n/locales/zh.json` — adds `notifications.resolved`.

### Seams

- US-008 consumes `UpdateTicketDto.type` (US-001), `HomeActivityDto.ticketDeleted` and `TimelineEvent.statusChange` (US-002). The web tests stub `$api` and assert the PATCH body carries `type` and the rendering of the two fields.
- US-009 consumes `FleetJobDto.threadId` and `POST /projects/:slug/fleet/schedules/preview` answering `{ cron, timezone, nextFires: string[] }` (US-003); the composable test asserts the exact path and the body `{ cron, timezone }`.
- US-010 consumes `status=CLOSED` on `GET /projects/:slug/threads` and `GET /threads` (US-004); the page tests assert the query sent per tab.
- US-011 consumes `GET /code-intel/status` (`CodeIntelStatusDto`), `SloMetrics.targets` and `RoleListItemDto.memberCount` (US-005).
- US-012 consumes `NotificationDto.resolvedAt` (US-006).
- US-006: `FleetHealthDetector.detect` is the outermost entry; its spec drives `detect` with a runner back online and asserts `resolveBySource` is called with `fleet_health_alert` and the closed alert ids.

## Acceptance Criteria

### US-001

1. [unit] Validating an `UpdateTicketDto` built from `{ type: 'BUG' }` with class-validator yields no errors.
2. [unit] Validating an `UpdateTicketDto` built from `{ type: 'EPIC' }` yields one error on `type` whose message is `common.validation.isEnum`.
3. [unit] `TicketsService.update` with body `{ type: 'TASK' }` (no status) calls the ticket repository's `updateTicket` with data `{ type: 'TASK' }`.
4. [unit] `TicketsService.update` with body `{ type: 'TASK' }` records the `ticket.update` audit entry with summary `fields: type`.
5. [unit] `TicketsService.update` with body `{ type: 'TASK' }` records a `TICKET_UPDATED` ticket event whose data is `{ type: 'TASK' }`.
6. [unit] `TicketsService.update` with body `{ status: 'IN_PROGRESS', type: 'QUESTION' }` passes the transition a field patch whose `updateTicket` call carries `{ type: 'QUESTION' }`.
7. [integration] `PATCH /api/projects/<slug>/tickets/<ref>` with `{ type: 'ENHANCEMENT' }` by a user holding `ticket.update` answers 200 and a following `GET` of the ticket returns `type` `ENHANCEMENT`.
8. [integration] `PATCH /api/projects/<slug>/tickets/<ref>` with `{ type: 'EPIC' }` answers 400 and the stored `type` is unchanged.

### US-002

1. [unit] `readTicketLabels` for a ticket row whose `deletedAt` is set returns a label with `deleted` true.
2. [unit] `readTicketLabels` for a ticket row whose `deletedAt` is null returns a label with `deleted` false.
3. [unit] `PrismaHomeRepository.findRecentActivity` sets `ticketDeleted` true on a ticket event whose ticket label is `deleted`.
4. [unit] `PrismaHomeRepository.findRecentActivity` sets `ticketDeleted` false on every agent event and decision event.
5. [unit] `PrismaHomeRepository.findRecentActivity` sets `ticketDeleted` false and `ticketRef` null on a ticket event whose ticket id has no label.
6. [unit] `buildHomeView` copies `ticketDeleted` from an activity row onto the matching `HomeActivityView`.
7. [integration] `GET /api/home` for a user whose project has a soft-deleted ticket with a recent event returns that event's activity item with `ticketDeleted` true and the ticket's `ticketRef`.
8. [unit] `TimelineService.getProjectTimeline` maps a ticket event with action `status_changed` and data `'{"fromStatus":"CREATED","newStatus":"IN_PROGRESS"}'` to `statusChange` `{ from: 'CREATED', to: 'IN_PROGRESS' }`.
9. [unit] `TimelineService.getProjectTimeline` maps a ticket event with action `status_changed` and data `'not json'` to `statusChange` null.
10. [unit] `TimelineService.getProjectTimeline` maps a ticket event with action `status_changed` and data `'{"fromStatus":"CREATED"}'` to `statusChange` null.
11. [unit] `TimelineService.getProjectTimeline` maps a ticket event with action `TICKET_UPDATED` to `statusChange` null.
12. [unit] `TimelineService.getTicketHistory` maps a `status_changed` event with data `'{"fromStatus":"IN_PROGRESS","newStatus":"VERIFIED"}'` to `statusChange` `{ from: 'IN_PROGRESS', to: 'VERIFIED' }`.

### US-003

1. [unit] `FleetJobsService.get` for a job whose `threadId` is `t1` and whose thread label resolves returns `threadId` `t1`.
2. [unit] `FleetJobsService.get` for a job whose thread label does not resolve (thread deleted) returns `threadId` null and `threadTitle` null.
3. [unit] `FleetJobsService.list` sets `threadId` on each record to the job's `threadId` when its thread label resolves, and null otherwise.
4. [unit] `SchedulesService.preview('0 9 * * *', 'UTC', new Date('2026-12-02T10:00:00Z'))` returns `nextFires` `['2026-12-03T09:00:00.000Z', '2026-12-04T09:00:00.000Z', '2026-12-05T09:00:00.000Z']`.
5. [unit] `SchedulesService.preview('0 9 * * *', 'UTC', now)` returns `cron` `'0 9 * * *'` and `timezone` `'UTC'`.
6. [unit] `SchedulesService.preview('0 9 * *', 'UTC', now)` throws a `ValidationAppException` whose i18n key is `fleet.scheduleInput`.
7. [unit] `SchedulesService.preview('0 9 * * *', 'Mars/Base', now)` throws a `ValidationAppException` whose i18n key is `fleet.scheduleInput`.
8. [unit] `SchedulesService.preview('*/5 * * * *', 'UTC', now)` throws a `ValidationAppException` whose i18n key is `fleet.scheduleCronTooFrequent`.
9. [integration] `POST /api/projects/<slug>/fleet/schedules/preview` with `{ cron: '0 9 * * 1-5', timezone: 'Asia/Singapore' }` by a member holding `fleet.schedule.read` answers 200 with `nextFires` of length 3, each an ISO-8601 string later than the previous one.
10. [integration] `POST /api/projects/<slug>/fleet/schedules/preview` by a caller without `fleet.schedule.read` answers 403.
11. [integration] `POST /api/projects/<slug>/fleet/schedules/preview` with a valid body creates no `JobSchedule` row.

### US-004

1. [integration] `ChatThreadRepository.list` with status `ACTIVE` returns a thread whose column status is `ACTIVE` and whose `session` is null.
2. [integration] `ChatThreadRepository.list` with status `ACTIVE` returns a thread whose `session.state` is `live`.
3. [integration] `ChatThreadRepository.list` with status `ACTIVE` does not return a thread whose `session.state` is `closed`.
4. [integration] `ChatThreadRepository.list` with status `CLOSED` returns threads whose column status is `ACTIVE` and whose `session.state` is `closed` or `failed`.
5. [integration] `ChatThreadRepository.list` with status `CLOSED` does not return a thread whose `session` is null.
6. [integration] `ChatThreadRepository.list` with status `CLOSED` does not return an archived thread whose `session.state` is `closed`.
7. [integration] `ChatThreadRepository.list` with status `ARCHIVED` returns an archived thread regardless of its session state.
8. [integration] `ChatThreadRepository.list` with no status returns threads of every column status and session state.
9. [unit] The project thread list handler with query `status=CLOSED` calls `ThreadsService.list` with status `CLOSED`.
10. [unit] The project thread list handler with query `status=OPEN` throws a `ValidationAppException` with i18n key `threads.input`.
11. [unit] The workspace thread list handler with query `status=CLOSED` passes status `CLOSED` to its service list call.
12. [unit] The workspace thread list handler with query `status=OPEN` throws a `ValidationAppException` with i18n key `threads.input`.

### US-005

1. [integration] `PrismaCodeIntelRepository.indexStatus` for a project with symbols in repos `r1` (2 symbols) and `r2` (1 symbol) returns `symbolCount` 3 and two repo entries with symbol counts 2 and 1.
2. [integration] `PrismaCodeIntelRepository.indexStatus` returns, for a repo, `lastIndexedAt` equal to the latest `updatedAt` of its symbols and `commitHash` of that latest symbol.
3. [integration] `PrismaCodeIntelRepository.indexStatus` orders repo entries by `lastIndexedAt` descending.
4. [unit] `AstIndexService.indexStatus` for a project with no symbols returns `{ symbolCount: 0, repos: [] }`.
5. [integration] `GET /api/code-intel/status?projectSlug=<slug>` by a member holding `codeintel.read` answers 200 with a body that has `symbolCount` and a `repos` array.
6. [integration] `GET /api/code-intel/status?projectSlug=<slug>` by a caller without `codeintel.read` answers 403.
7. [unit] `SLO_TARGETS` equals `{ retrievalLatencyP95MaxMs: 500, staleHitRateMax: 0.05, provenanceCoverageMin: 0.99, leakageIncidentsMax: 0 }`.
8. [unit] `SloDashboardService.getSloMetrics` returns `targets` equal to `SLO_TARGETS` when the window has no metric records.
9. [unit] `SloDashboardService.getSloMetrics` returns `targets` equal to `SLO_TARGETS` when the window has metric records.
10. [integration] `GET /api/roles` by a caller holding `role.read` returns each role with a numeric `memberCount`.
11. [integration] `GET /api/roles` returns `memberCount` 2 for a custom role bound to one user in two projects and to one agent globally.
12. [integration] `GET /api/roles` returns `memberCount` 0 for a custom role with no bindings.
13. [unit] `RoleAdminService.listRoles` by a principal without `role.read` throws `ForbiddenAppException` and the role repository's `countMembersByRole` is not called.

### US-006

1. [integration] `NotificationsRepository.resolveBySource('fleet_health_alert', ['a1'], now)` sets `resolvedAt` to `now` on every notification with that source type and source id whose `resolvedAt` is null.
2. [integration] `NotificationsRepository.resolveBySource('fleet_health_alert', ['a1'], now)` sets `readAt` to `now` on those notifications whose `readAt` is null.
3. [integration] `NotificationsRepository.resolveBySource` keeps the earlier `readAt` of a notification that was already read.
4. [integration] `NotificationsRepository.resolveBySource('fleet_health_alert', ['a1'], now)` leaves a notification with source id `a2` unchanged.
5. [integration] `NotificationsRepository.resolveBySource('fleet_health_alert', [], now)` returns 0 and writes nothing.
6. [unit] `FleetHealthDetector.detect` with an open runner-offline alert `a1` whose runner is online again calls `NotificationsRepository.resolveBySource` with `'fleet_health_alert'`, `['a1']` and the detect's `now`.
7. [unit] `FleetHealthDetector.detect` with no alert to close does not call `resolveBySource`.
8. [unit] `FleetHealthDetector.detect` rejects when `resolveBySource` rejects inside the close callback.
9. [integration] After `FleetHealthDetector.detect` closes alert `a1`, `GET /api/me/notifications` for an admin who had its runner-offline notification returns that item with a non-null `resolvedAt` and a non-null `readAt`.
10. [unit] `MeNotificationsService` maps a row with `resolvedAt` null to a DTO with `resolvedAt` null, and a row with a date to its ISO string.
11. [unit] `FleetHealthAlertSubscriber.handle` for an alert payload whose alert `isClosed` answers true calls `isClosed` and then `resolveBySource` with `'fleet_health_alert'` and `[alertId]` inside one `txManager.run`, after `writer.deliver`.
12. [unit] `FleetHealthAlertSubscriber.handle` for an alert whose `isClosed` answers false does not call `resolveBySource`.
13. [unit] `FleetHealthDetector.detect` with a planned close whose `repo.close` returns 0 does not call `resolveBySource`.
14. [integration] `FleetHealthAlertsRepository.isClosed` answers true for an alert id with no row.
15. [integration] `FleetHealthDetector.detect` closing an alert that has no notification rows commits the close (`closedAt` set) and writes no notification.

Verification note: from `apps/api`, `bunx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url <test database url>` reports no difference.

### US-007

1. [integration] In the endpoint e2e suite, `POST /api/projects/<suite project>/fleet/schedules/preview` with `{ cron: '0 9 * * *', timezone: 'UTC' }` and the suite's user token answers 200 with three `nextFires`.
2. [integration] In the endpoint e2e suite, `POST /api/projects/<suite project>/fleet/schedules/preview` with `{ cron: 'bad', timezone: 'UTC' }` answers 400.
3. [integration] In the endpoint e2e suite, `GET /api/code-intel/status?projectSlug=<suite project>` with the suite's user token answers 200.
4. [integration] In the endpoint e2e suite, `GET /api/code-intel/status?projectSlug=<suite project>` without an `Authorization` header answers 401.
5. [integration] In the endpoint e2e suite, `GET /api/projects/<suite project>/threads?status=CLOSED` with the suite's user token answers 200.
6. [integration] In the endpoint e2e suite, `GET /api/projects/<suite project>/threads?status=OPEN` answers 400.
7. [integration] In the endpoint e2e suite, `PATCH /api/projects/<suite project>/tickets/<a suite ticket>` with `{ type: 'QUESTION' }` answers 200 with `type` `QUESTION`.
8. [integration] In the endpoint e2e suite, `GET /api/roles` with the suite's admin token answers 200 and every item has a numeric `memberCount`.
9. [integration] In the endpoint e2e suite, `GET /api/me/notifications` with the suite's user token answers 200 and every item has a `resolvedAt` key.

### US-008

1. [unit] `TicketHeader` in edit mode renders a type select whose options are `BUG`, `ENHANCEMENT`, `TASK` and `QUESTION`, selected to the ticket's current type.
2. [unit] Saving the ticket page after choosing type `QUESTION` sends `PATCH` to the ticket path with a body whose `type` is `QUESTION`.
3. [unit] Saving the ticket page without changing the type sends a body whose `type` equals the ticket's current type.
4. [unit] `HomeActivityList` renders an item with `ticketDeleted` true and `ticketRef` `KODA-7` as text containing `KODA-7` with no link to `/<slug>/tickets/KODA-7`.
5. [unit] `HomeActivityList` renders the `home.activity.deleted` label on an item with `ticketDeleted` true.
6. [unit] `HomeActivityList` renders a link to `/<slug>/tickets/KODA-7` for an item with `ticketDeleted` false and `ticketRef` `KODA-7`.
7. [unit] The timeline page renders a row with `statusChange` `{ from: 'CREATED', to: 'IN_PROGRESS' }` using `timeline.statusChange` with the humanized `from` and `to`.
8. [unit] The timeline page renders a row with `statusChange` null using the humanized action, as before.
9. [unit] The en and zh locale files both define `home.activity.deleted` and `timeline.statusChange`.

### US-009

1. [unit] The job detail page renders the thread row as a link to `/<slug>/threads/t1` when the job has `threadId` `t1` and a `threadTitle`.
2. [unit] The job detail page renders the thread row as plain text when the job has a `threadTitle` and `threadId` null.
3. [unit] `preserveJobLabels(next, previous)` for the same job id with `next.threadId` null and `previous.threadId` `t1` returns `threadId` `t1`.
4. [unit] `useSchedulePreview(slug).preview('0 9 * * *', 'UTC')` posts to `/projects/<slug>/fleet/schedules/preview` with body `{ cron: '0 9 * * *', timezone: 'UTC' }` and resolves to the answer's `nextFires`.
5. [unit] `ScheduleEditDialog` with a cron and timezone entered lists three preview fires from the stubbed preview answer.
6. [unit] `ScheduleEditDialog` sends one preview request for several cron edits made within 400 ms.
7. [unit] `ScheduleEditDialog` shows the extracted API error under the cron field when the preview request rejects with a 400.
8. [unit] `ScheduleEditDialog` keeps the Save button enabled while the preview request is pending or has failed.
9. [unit] The en and zh locale files both define the preview heading and preview error keys the dialog uses.

### US-010

1. [unit] The project threads page renders three tabs whose labels are the Active, Closed and Archived keys.
2. [unit] Selecting the Closed tab on the project threads page requests the thread list with `status` `CLOSED`.
3. [unit] Selecting the Active tab on the project threads page requests the thread list with `status` `ACTIVE`.
4. [unit] Selecting the Closed tab on the workspace threads page requests `/threads` with `status` `CLOSED`.
5. [unit] Opening the project threads page with route query `status=CLOSED` loads the Closed tab first.
6. [unit] The workspace New thread form renders an optional first-message textarea.
7. [unit] Submitting the workspace New thread form with first message `hello` after a create that answers `{ id: 't9' }` posts to `/threads/t9/messages` with a body whose `text` is `hello`.
8. [unit] Submitting the workspace New thread form with an empty first message posts no message.
9. [unit] Submitting the workspace New thread form after a create that answers an approval request for `thread.create` posts no message and navigates to `/approvals?id=<request id>`.
10. [unit] Submitting the workspace New thread form when the message post rejects shows the `fleet.threads.new.firstMessageFailed` toast and still navigates to `/threads/t9`.
11. [unit] The en and zh locale files both define `fleet.threads.list.closed` and `fleet.threads.list.emptyClosed`.
12. [unit] `ThreadListTable` with `status` `CLOSED` and no threads renders the `fleet.threads.list.emptyClosed` text.

### US-011

1. [unit] The Code Intel page with no search results and a status answer of one repo `r1` with 12 symbols renders `r1`, `12` and that repo's last indexed time.
2. [unit] The Code Intel page with a status answer `{ symbolCount: 0, repos: [] }` renders the not-indexed message.
3. [unit] The Code Intel page requests `/code-intel/status` with query `projectSlug` set to the route's project slug.
4. [unit] The Code Intel page keeps its current empty-state text and shows no toast when the status request rejects.
5. [unit] The SLO page renders the target `500 ms` beside the p95 latency.
6. [unit] The SLO page marks p95 latency `620` as missed against target `retrievalLatencyP95MaxMs` 500.
7. [unit] The SLO page marks provenance coverage `0.995` as met against target `provenanceCoverageMin` 0.99.
8. [unit] The SLO page marks p95 latency exactly `500` as missed against `retrievalLatencyP95MaxMs` 500.
9. [unit] The SLO page with `sampleCount` 0 renders the no-data marker instead of met or missed for every targeted metric.
10. [unit] The roles page renders a Members column with the `memberCount` of each role.
11. [unit] The KB page renders the `kb.scopeNote` text under the search box.
12. [unit] The en and zh locale files both define the US-011 keys (`kb.scopeNote`, the Code Intel status keys, the SLO target keys and the roles Members key).

### US-012

1. [unit] `NotificationBell` renders the `notifications.resolved` badge on an item with a non-null `resolvedAt`.
2. [unit] `NotificationBell` renders no resolved badge on an item with `resolvedAt` null.
3. [unit] The notifications page renders the `notifications.resolved` badge on an item with a non-null `resolvedAt`.
4. [unit] The en and zh locale files both define `notifications.resolved`.
