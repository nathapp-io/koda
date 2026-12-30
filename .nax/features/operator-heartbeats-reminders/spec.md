# SPEC: Heartbeats and reminders

UI impact: changes

## Summary

koda learns that something outside it ran, and reminds people of dates. A backup script or cron job calls koda when it finishes; koda warns the global admins when a call is late or reports a failure. Every user can keep reminders of their own, once or repeated, and is told on the day in the app, by e-mail, on Telegram and in the daily digest.

## Motivation

A nightly backup that stopped weeks ago is noticed when it is needed. koda sees its own jobs and runners only, so nothing tells anybody about work that runs elsewhere. Dated follow-ups, such as a review that is due or a monthly refresh, live in people's heads.

## Design

### Background

Applies to: background.

This is the third slice of the always-on operator: rules on a schedule, no model, no cost. The first stores findings, the second sends messages on Telegram. The owner decided that heartbeats and reminders ship as one feature, and that a reminder belongs to the user who made it. Because findings are for global admins, a due reminder is not a finding; it notifies its owner.

### Heartbeat records and their state (US-001, US-002, US-003, US-004, US-005)

New module `HeartbeatsModule` in `apps/api/src/fleet/heartbeats/`. One migration, `20270301120000_heartbeats`, adds the table `Heartbeat`: `id` (cuid), `name String @unique`, `tokenHash String @unique`, `intervalSec Int`, `graceSec Int`, `expectedFrom DateTime`, `lastPingAt DateTime?`, `lastPingOk Boolean?`, `createdAt`, `updatedAt`.

The domain file `domain/heartbeat.domain.ts` holds the record type, the token `HEARTBEAT_REPOSITORY`, `HEARTBEATS_MAX = 100` and:

```ts
export type HeartbeatState = 'waiting' | 'ok' | 'failed' | 'late';
export interface HeartbeatStatus { state: HeartbeatState; dueAt: Date; since: Date | null }
export function heartbeatStatus(h: HeartbeatRecord, now: Date): HeartbeatStatus;
```

- `dueAt` is the later of `lastPingAt` and `expectedFrom`, plus `intervalSec` and `graceSec`.
- The rules apply in this order. `late`: `now` is after `dueAt`; `since` is `dueAt`. `failed`: the last ping reported a failure; `since` is `lastPingAt`. `waiting`: there was never a ping; `since` is null. Otherwise `ok`, with `since` null.

`IHeartbeatRepository`, implemented by `PrismaHeartbeatRepository`: `list()` (by name, at most `HEARTBEATS_MAX`), `find(id)`, `count()`, `create(data)`, `update(id, patch)`, `delete(id)`, `hasTokenHash(tokenHash)`, and `ping(tokenHash, ok, now)`, which sets `lastPingAt` and `lastPingOk` in one statement and answers whether a row had that hash.

The repository is a deliberate exception to the rule that a new one extends `AbstractPrismaRepository`, like `PrismaOperatorRepository`, because its methods are filtered writes over a small list.

`HeartbeatReader.list()` is the public read for other modules; the module exports it and never the repository.

### Reporting a run (US-002)

`POST /heartbeats/ping`, a public route with the new public permission key `heartbeat.ping.ingest`. The token arrives in the header `X-Heartbeat-Token`, never in the address, because addresses end up in logs. The optional query value `exit` is the exit code of the script, a whole number from 0 to 255; 0, or no value, is a success and any other number a failure.

- The token is `kh_` and 64 hexadecimal characters, made by `generateHeartbeatToken` in `fleet-keys.ts` beside `generateRunnerKey`. Only `hashSecret` of it is stored.
- The token is looked at first, with `hasTokenHash`, and `exit` after it, so a caller without a token learns nothing and a wrong `exit` stores nothing. A missing and an unknown token get the same 401, whose words are in `fleet.json` of both API languages, under `heartbeat`.
- A ping answers 204. It writes through `runAsSystem('heartbeat', …)`, as bookkeeping under the new reason `fleet.heartbeat-ping`: a ping per run would fill the audit log. No `system.` key family gives that id, so it joins `KEYLESS_SYSTEM_ACTOR_IDS`.
- At most 60 calls a minute from one address, through `@Throttle`.

### Managing heartbeats (US-003, US-010)

`HeartbeatsController`, `fleet/heartbeats`, with new global permission keys. The writes go through the approval gate as the enrollment routes do, with `HeartbeatRouteCommands`; the two that answer a token can be redeemed.

| Route | Key | Answers |
|---|---|---|
| `GET /fleet/heartbeats` | `fleet.heartbeat.read` | `{ generatedAt, heartbeats: HeartbeatDto[] }`, by name |
| `POST /fleet/heartbeats` | `fleet.heartbeat.create` | 201, `{ heartbeat, token }` |
| `PATCH /fleet/heartbeats/:id` | `fleet.heartbeat.update` | the `HeartbeatDto` |
| `POST /fleet/heartbeats/:id/token` | `fleet.heartbeat.token.rotate` | 201, `{ heartbeat, token }` |
| `DELETE /fleet/heartbeats/:id` | `fleet.heartbeat.delete` | 204 |

- `HeartbeatDto`: `id`, `name`, `intervalSec`, `graceSec`, `state`, `dueAt`, `lastPingAt`, `lastPingOk`, `createdAt`. It never holds the token or its hash.
- `name` has 1 to 80 characters after trimming. `intervalSec` is 300 to 31622400 (366 days), `graceSec` 60 to 604800 (7 days).
- Creating sets `expectedFrom` to now. So does a change of `intervalSec` or `graceSec`, so that a shorter interval is not late at once. A field changes only when its value differs from the stored one: a `PATCH` with a new name and the same interval and grace period leaves `expectedFrom` as it was.
- A new token replaces the old one at once.
- The refusals 401, 404 and 409 have their words in `fleet.json` of both API languages, under `heartbeat`.
- Each write records one audit entry with its key, the resource type `heartbeat`, the id, and the summary `created`, `fields: <names>`, `token rotated` or `deleted`. No entry holds a token.

### The check (US-004, US-010, US-012)

`ATTENTION_KINDS` gains `heartbeat_late` at its end, and with it the operator gains a seventh check, because `OPERATOR_CHECK_IDS` is that list. `SUBJECT_TYPES` gains `heartbeat`, and `AttentionItem` and `AttentionItemDto` gain `heartbeat?: 'late' | 'failed'` and `lastPingAt?: string | null`.

New `attention-heartbeats.ts` with `heartbeatItems(heartbeats, now): AttentionItem[]`: one item for each heartbeat whose state is `late` or `failed`, with the key `heartbeat_late:<id>`, the severity `error`, the subject type `heartbeat`, the heartbeat's id as subject id, its name as subject name, `projectSlug` null, its `lastPingAt`, and `since` from `heartbeatStatus`. The key stays the same when a failed heartbeat becomes late, so it stays one finding.

`FleetDashboardService` reads the heartbeats through `HeartbeatReader` for the global scope only, and `buildAttention` adds their items there. So the fleet overview shows them as well, a project's overview does not, and `heartbeat_late` is never partial, because at most `HEARTBEATS_MAX` exist. The digest calls the check `Heartbeats`.

### The message (US-005)

`HEALTH_ALERT_KINDS` gains `heartbeat_missed`. `planHealthChanges` takes the heartbeats as well: one that is `late` or `failed` wants an open alert with its id as `subjectKey`, and during the boot grace such an alert is held, because a ping that was sent while koda was down never arrived. The alert closes when the state is `ok` or `waiting` again, or the heartbeat is gone. A failed heartbeat that becomes late stays one alert and sends no second message.

The payload gains `heartbeat: { name: string; state: 'late' | 'failed' } | null`, and `runner` is the empty string for this kind. `parseHealthAlertPayload` asks for a `runner` only for the two kinds about a runner, and for a `heartbeat` only for this one. A stored event without the field parses as before, with null. The notification goes to every global admin in the category `FLEET_HEALTH`, with the link `/admin/operator` and the parameter `name`: the kind `heartbeat_late` with the title `Heartbeat <name> is late`, or the kind `heartbeat_failed` with the title `Heartbeat <name> reported a failure`. As for a runner that is offline, it does not depend on the switch of the operator's check.

### Reminders and their dates (US-006, US-007, US-008, US-009)

New module `RemindersModule` in `apps/api/src/reminders/`. One migration, `20270301130000_reminders`, adds the table `Reminder`: `id` (cuid), `userId` (relation to `User`, cascade), `projectId String?` (relation to `Project`, set to null on delete), `text String`, `date String` (`YYYY-MM-DD`), `time String` (`HH:MM`), `timezone String`, `repeat String` (`none`, `monthly` or `quarterly`), `nextAt DateTime?`, `dueAt DateTime?`, `doneAt DateTime?`, `createdAt`, `updatedAt`. Indexes: `[nextAt]` and `[userId, doneAt]`.

New `reminder-dates.ts`, pure:

```ts
export interface ReminderSchedule { date: string; time: string; timezone: string; repeat: ReminderRepeat }
/** The first occurrence strictly after `after`, or null when there is none. */
export function nextOccurrence(schedule: ReminderSchedule, after: Date): Date | null;
```

The occurrences are the date itself and, for `monthly` and `quarterly`, the same day 1, 2, 3 or 3, 6, 9 months later and so on, always counted from `date`. A month that is too short uses its last day, so the 31st of January is followed by the 28th or 29th of February and then the 31st of March. Each is at `time` in `timezone`, turned into an instant with `nextFireAfter` and a cron of that day and month (`<minute> <hour> <day> <month> *`), asked from 48 hours before that date. When a change of the clocks skips the local time, that call can answer a day of a later year. So the local date of the answer is compared with the wanted one, and when they differ the occurrence is the first minute of the wanted date from that hour on (`* <hour>-23 <day> <month> *`, asked in the same way). A local time that occurs twice counts once, the first time.

`IReminderRepository` behind `REMINDER_REPOSITORY`, implemented by `PrismaReminderRepository`, which is the same exception as the repository of the heartbeats. Its writes that depend on a date take the value that was read and answer whether the row still had it: `markDue(id, expectedNextAt, dueAt, nextAt)` and `acknowledge(id, expectedDueAt, doneAt)`. The domain file also has `reminderSourceId(id, dueAt)`, `<id>:<dueAt as ISO text>`. An open reminder has no `doneAt`; a due one also has a `dueAt`. It pages the reminders of one user: open ones with the due ones first, then the earliest `nextAt`, then by id; done ones with the newest `doneAt` first, then by id. A user has at most `REMINDERS_MAX_OPEN = 200` open ones.

### A user's own reminders (US-007, US-011)

`MeRemindersController`, `me/reminders`, for users only, as `me/telegram` is: the implicit keys `reminder.read` and `reminder.manage`, and 403 for an agent. A reminder of another user answers 404, like one that does not exist.

| Route | Answers |
|---|---|
| `GET /me/reminders` with `state` (`open`, the default, or `done`) | a page of `ReminderDto` |
| `POST /me/reminders` | 201, the `ReminderDto` |
| `PATCH /me/reminders/:id` | the `ReminderDto` |
| `POST /me/reminders/:id/acknowledge` | 200, the `ReminderDto` |
| `DELETE /me/reminders/:id` | 204 |

- `ReminderDto`: `id`, `text`, `date`, `time`, `timezone`, `repeat`, `project` (`{ id, slug }` or null), `nextAt`, `dueAt`, `doneAt`. `project` is null when the project is deleted or the user can no longer read it.
- A new reminder has `text` (1 to 500 characters after trimming), `date`, `time` (`09:00` when absent), `timezone`, `repeat` (`none` when absent) and an optional `projectId`, which must be a project the user can read.
- `nextAt` is `nextOccurrence` after now. A schedule without one, such as a past date without a repeat, is refused with 400, also in a `PATCH`.
- Open ones: due first, then the earliest `nextAt`, then by id. Done ones: the newest `doneAt` first, then by id.
- `PATCH` changes only the fields whose value differs from the stored one. `projectId: null` takes the project away, an absent one keeps it, and a project that stays the same is not checked again. A change of `date`, `time`, `timezone` or `repeat` works out `nextAt` again and clears `dueAt` and `doneAt`, so a done reminder opens again. A new text or project changes neither, also when the body carries the unchanged schedule.
- Acknowledging clears `dueAt`. A reminder without a next occurrence also gets its `doneAt`; a repeated one stays open. One that is not due answers 409, and so does one that became due for a later date while it was being acknowledged.
- Acknowledging, deleting and changing the schedule of a due reminder resolve its notification. `PATCH` and `DELETE` lock the row first (`SELECT … FOR UPDATE`) and take `dueAt` from it, in the transaction that writes, so that a run of the ticker cannot come between. The notification has the source type `reminder` and the id of `reminderSourceId`, through the new `NotificationWriter.resolve(sourceType, sourceIds, now)`.
- Each write records one audit entry with the key `reminder.manage`, the resource type `reminder`, the id and the summary `created`, `fields: <names>`, `acknowledged` or `deleted`. The text of a reminder is in no audit entry and no log line.

### When a reminder is due (US-008)

New `ReminderTicker` with `@SystemWriter('system.reminder.due')`, every 60 seconds while `sweepEnabled` is true, wired like `OperatorTicker`, with a `poll()` that answers at once while an earlier one runs. `run(now)` takes at most 100 reminders whose `nextAt` is not after `now`, the oldest first. For each, in a transaction of its own:

1. It sets `dueAt` to the `nextAt` it read and `nextAt` to `nextOccurrence` after `now`, only while `nextAt` is still the value it read. When it is not, the steps below are skipped.
2. When the reminder was due already, it resolves the notification of the earlier date with `NotificationWriter.resolve(sourceType, sourceIds, now)`.
3. It records the outbox event `reminder_due` with `{ reminderId, dueAt }`, and one audit entry with the key `system.reminder.due`, the resource type `reminder`, the id and the summary `due`.

So after a time in which koda was down a repeated reminder is due once, not once for each missed date.

`ReminderDueSubscriber` with `@SystemWriter('system.reminder.notify')`, built like `FleetHealthAlertSubscriber`, which leaves the action context to the outbox, turns the event into one notification for the owner through `NotificationWriter`: the new category `REMINDERS`, the kind `reminder_due`, the text of the reminder as title, cut with `truncate` to `TITLE_MAX`, no project, the link `/reminders`, the source type `reminder` and the source id of `reminderSourceId`. It sends nothing when the reminder is gone or its `dueAt` is no longer that of the event, and after delivering it reads `dueAt` once more under a share lock, in a transaction, and resolves the notification when that changed or the reminder is gone.

`NOTIFICATION_CATEGORIES` gains `REMINDERS` at its end, on by default for e-mail and for Telegram.

### The digest (US-009)

After Operator, the digest gains the section `Reminders due`: one line `- <text>` for each reminder of the user that is due, the oldest `dueAt` first, at most five, then `- and <n> more`. Line breaks in a text become spaces, and a text longer than 120 characters is cut with `…`, through `truncate`. Without a due reminder the section is left out. With minimal text the digest stays as it is. The read is a new method of `ITelegramDigestRepository`, `dueReminders(userId, limit): Promise<{ texts: string[]; total: number }>`.

### Heartbeats on the Operator page (US-010)

The mock is `.nax/features/operator-heartbeats-reminders/mocks/screens.html`. Where the mock and this text differ, this text decides.

`/admin/operator` gains a third section, Heartbeats, for whoever holds `fleet.heartbeat.read`. A row shows the name, the state in words (`waiting`, `ok`, `failed` or `late`, each with its own words in both locales), when the last ping came and whether it failed, the interval and the grace period, and *Edit*, *New token* and *Delete*, each only with its own key. The section is the component `HeartbeatList`, which holds `useHeartbeats` with a poll of its own, so nothing is read without the key. It reads when it opens, every 15 seconds while the tab is visible, and after a write. Ages run from `generatedAt`, never from the browser's clock.

*Add heartbeat* opens a form with the name, the interval as a number and a unit (minutes, hours or days), and the grace period in the same way. After creating, and after *New token*, a dialog shows the token once, inside the line to add to a script:

```text
your-command; curl -fsS -m 10 --retry 5 --retry-connrefused -X POST -H 'X-Heartbeat-Token: <token>' "<origin>/api/heartbeats/ping?exit=$?"
```

`<origin>` is the address of the page. The dialog says that the token is not shown again, that in a script with `set -e` the line belongs where that script is started, such as in the crontab, because a failing command would end the script before the call, and has a button to copy the line. Making a new token and deleting ask first through `useConfirm`. A write that answers a pending approval is shown as on the check switch.

The web's own `ATTENTION_KINDS` and `AttentionItem` in `lib/fleet-dashboard-types.ts` gain the kind and its fields, and the check gets its name and sentence. `attentionMessage` words the new kind for the Operator page and the fleet overview: late since, or a failure reported. `attentionLink` leads to `/admin/operator` in the global scope.

### The reminders page (US-011)

`/reminders`, for every signed-in user, linked in the sidebar below the inbox. It shows open or done reminders, with *Add reminder*, and for each its text, date and time in its own time zone, the repeat, the project, and *Edit* and *Delete*. *No project* in the form sends `projectId: null` when the reminder had one. A due one is marked and has *Done*. Deleting asks first. The form has the fields of the route, starts with the browser's time zone and 09:00, and offers the projects the user can read. The list is read again after each write, and every 60 seconds while the tab is visible.

The notification settings show the category `REMINDERS` with its three boxes, and the inbox words the kinds `heartbeat_late` and `heartbeat_failed`. It shows the title of `reminder_due`, as for each kind without words of its own.

### Failure Handling

Applies to: US-002, US-004, US-005, US-008, US-009, US-010, US-011.

- When storing a ping fails the route answers 500, so that `curl` fails and tries again (US-002).
- When the heartbeats cannot be read, the overview fails like for any other read, and the operator's run saves `failed` for every check that is on (US-004).
- When the heartbeats cannot be read, the health detector changes nothing in that run (US-005).
- When one reminder fails to become due, its transaction is rolled back, the error is logged without its text, and the others go on (US-008).
- When the reminders cannot be read, the digest is not sent and is tried again, as for its other reads (US-009).
- When a write fails in the browser, a toast shows `extractApiError` of the error and the form keeps what was typed (US-010, US-011).

### Integration

Applies to: US-001, US-002, US-003, US-004, US-005, US-006, US-007, US-008, US-009.

Symbols this feature changes. The baselines only locate the code:

- **`fleet-keys.ts`**. Target: also `generateHeartbeatToken` (US-002).
- **`BOOKKEEPING_REASONS`**. Target: also `fleet.heartbeat-ping` (US-002).
- **`KEYLESS_SYSTEM_ACTOR_IDS`** in `action-context.ts`. Target: also `heartbeat` (US-002).
- **`PUBLIC_KEYS`** and **`IMPLICIT_KEYS`** in `permissions/catalog.ts`. Target: `heartbeat.ping.ingest` is public (US-002); `reminder.read` and `reminder.manage` are implicit (US-007).
- **`NEW_KEY_SCOPES`**. Target: also `heartbeat.ping.ingest` with `any` (US-002); the five `fleet.heartbeat.` keys with `global` (US-003); `reminder.read` and `reminder.manage` with `any` (US-007); `system.reminder.due` and `system.reminder.notify` with `any` (US-008).
- **`FleetModule`** imports `HeartbeatsModule` (US-002). **`DashboardModule`** imports it (US-004), and so does **`NotificationsModule`** (US-005). **`app.module.ts`** imports `RemindersModule` (US-007).
- **`FleetDashboardService`**. Baseline: seven constructor parameters. Target: `HeartbeatReader` as the eighth (US-004).
- **`AttentionInput`**. Target: also `heartbeats: readonly HeartbeatRecord[]`, empty for a project (US-004).
- **`FleetHealthDetector`**. Baseline: six constructor parameters. Target: `HeartbeatReader` as the seventh (US-005).
- **`planHealthChanges`**. Target: its input also has `heartbeats: readonly { id: string; name: string; state: HeartbeatState }[]` (US-005).
- **`HealthOpenRequest`** and **`FleetHealthAlertPayload`**. Target: both also have `heartbeat` (US-005).
- **`NotificationWriter`**. Target: also `resolve` (US-007).
- **`NotificationSourceType`**. Target: also `reminder` (US-007).

Used as they are: `hashSecret`, `ApprovalRouteGate`, `routeCommand`, `AuditRecorder`, `bookkeeping`, `runAsSystemWriter`, `runAsSystem`, `FanOutPublisher`, `OutboxService`, `canonicalTimezone`, `nextFireAfter`, `ProjectAccessService`, `KodaPageQuery`, `toPageResult`, `truncate`, `useVisiblePolling`, `useConfirm`, `browserTimeZone`, `timeZoneChoices`, `pendingApproval`.

## Out of Scope

- A route into koda from the internet. A heartbeat comes from a machine that can already reach koda, on its network or VPN.
- Heartbeats that belong to a project, and showing them to project members. They are for global admins.
- A cron expression as the expected time of a heartbeat. It has an interval and a grace period.
- A history of pings. Only the last one is kept; closed findings show when a heartbeat was late.
- A ping at the start of a run, the duration of a run, and output or log text sent with a ping.
- Pausing a heartbeat. Switching off the check hides the findings; deleting the heartbeat stops both.
- Pings that were sent while koda was down. The line to add tries again for a short time only.
- Reminders for another user or for a group, and showing a user's reminders to an admin.
- Weekly, yearly and custom repeats, an end date of a repeat, and snoozing.
- Creating or acknowledging from Telegram.
- Any koda tool for reminders, in a thread or over MCP. A thread already carries 32 tools, the most a runner accepts (`KODA_TOOL_LIMITS.maxTools`), so one more needs a higher limit on every runner first.
- CLI commands for heartbeats and reminders.
- Removing done reminders after a time. Their owner deletes them.
- A switch of the operator's page that also stops the notification of a missed heartbeat.
- US-002 only: limiting calls per token. The limit is per address.
- US-002 only: refusing a ping that is sent twice. A replayed ping only repeats what its token may say.
- US-005 only: a second message when a failed heartbeat becomes late.
- US-008 only: running the ticker in more than one API process. The guarded write keeps a reminder from becoming due twice.
- Editing the guides and the changeset file: a person writes them after the run, no story does.

## Stories

Twelve stories, one capability for the user: koda speaks up when something expected did not happen or a date has come. The owner chose one feature over two.

### US-001: Store heartbeats and work out their state

Workdir: `apps/api`

No dependencies.

Add the table with its migration, the domain file with `heartbeatStatus`, the repository, `HeartbeatReader` and `HeartbeatsModule`.

### US-002: Report a run

Workdir: `apps/api`

Depends on US-001.

Add the token, the ping route with its public key, and import the module in `FleetModule`. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the route.

### US-003: Manage heartbeats

Workdir: `apps/api`

Depends on US-002.

Add the service, the controller, the route commands and the five keys. Run `bun run generate:spec` at the repository root.

### US-004: Check heartbeats

Workdir: `apps/api`

Depends on US-001.

Add the attention kind with its rule, the read in `FleetDashboardService` and the name in the digest. Run `bun run generate:spec` at the repository root.

### US-005: Tell the admins about a missed heartbeat

Workdir: `apps/api`

Depends on US-001.

Add the alert kind to the detector, the plan, the payload and the draft.

### US-006: Store reminders and work out their dates

Workdir: `apps/api`

No dependencies.

Add the table with its migration, the domain file, `nextOccurrence` and the repository.

### US-007: Keep one's own reminders

Workdir: `apps/api`

Depends on US-006.

Add `RemindersService`, the controller, both implicit keys, `NotificationWriter.resolve` and `RemindersModule`, which exports the service. The refusals are in both languages in a new `reminders.json` of the API's i18n folders. Run `bun run generate:spec` at the repository root.

### US-008: Notify when a reminder is due

Workdir: `apps/api`

Depends on US-007.

Add the ticker, the event, the subscriber and the notification category. Run `bun run generate:spec` at the repository root.

### US-009: Put due reminders in the digest

Workdir: `apps/api`

Depends on US-006.

Add the read and the section.

### US-010: Show and manage heartbeats on the Operator page

Workdir: `apps/web`

Depends on US-003, US-004.

Add the section, the form, the token dialog, the calls and the words of the new kind in both languages.

### US-011: Show and manage reminders

Workdir: `apps/web`

Depends on US-005, US-008.

Add the page, the form, the calls, the sidebar link, the category and the words of the two heartbeat notifications in both languages.

### US-012: Word the check in the CLI

Workdir: `apps/cli`

Depends on US-004.

`koda fleet status` words the new kind; today an unknown kind has an empty text. `describeAttention` gains a second parameter `now`, the current time when it is absent, which `printStatus` passes on, and words the age with `ago` of `fleet-shared.ts`. Run `bun run generate:cli` at the repository root before the work, so that the types know the new fields.

### Context Files

**US-001**
- `apps/api/src/fleet/operator/domain/operator.domain.ts` — a domain file with its token
- `apps/api/src/fleet/operator/prisma-operator.repository.ts` — a repository of the operator
- `apps/api/src/fleet/ci-sync/ci-sync-failure.reader.ts` — a reader for other modules
- `apps/api/test/integration/fleet/operator/operator-repository.integration.spec.ts` — such a store against PostgreSQL

**US-002**
- `apps/api/src/fleet/common/fleet-keys.ts` — how a token is made and hashed
- `apps/api/src/ci-webhook/ci-webhook.controller.ts` — a public route that authenticates itself
- `apps/api/src/permissions/catalog.ts` — the public keys and the new scopes
- `apps/api/src/action-context/action-context.ts` — the system actor ids
- `apps/api/src/fleet/heartbeats/domain/heartbeat.domain.ts` — created by US-001

**US-003**
- `apps/api/src/fleet/runners/enrollments.controller.ts` — a gated route that answers a token once
- `apps/api/src/fleet/runners/runner-route.commands.ts` — route commands
- `apps/api/src/fleet/operator/operator.service.ts` — a service that records its writes
- `apps/api/src/fleet/heartbeats/domain/heartbeat.domain.ts` — created by US-001
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints

**US-004**
- `apps/api/src/fleet/dashboard/dashboard.service.ts` — the reads of the rules
- `apps/api/src/fleet/dashboard/attention-rules.ts` — where the rules are joined
- `apps/api/src/fleet/dashboard/attention-secret-stores.ts` — a rule of the global scope
- `apps/api/src/fleet/dashboard/dto/fleet-dashboard.dto.ts` — the answer
- `apps/api/src/fleet/heartbeats/domain/heartbeat.domain.ts` — created by US-001

**US-005**
- `apps/api/src/notifications/fleet/fleet-health.detector.ts` — the detector
- `apps/api/src/notifications/fleet/fleet-health-plan.ts` — the plan
- `apps/api/src/notifications/fleet/fleet-notification-events.ts` — the payload and its parser
- `apps/api/src/notifications/fleet/fleet-notification-drafts.ts` — the words
- `apps/api/src/fleet/heartbeats/domain/heartbeat.domain.ts` — created by US-001

**US-006**
- `apps/api/src/fleet/schedules/cron-schedule.ts` — `nextFireAfter` and `canonicalTimezone`
- `apps/api/src/telegram/next-digest-at.ts` — a local time turned into an instant
- `apps/api/src/telegram/domain/telegram.domain.ts` — a domain file of a user's own rows

**US-007**
- `apps/api/src/telegram/telegram-settings.controller.ts` — routes for users only
- `apps/api/src/notifications/notification-writer.ts` — gains `resolve`
- `apps/api/src/projects/project-access.service.ts` — whether a user can read a project
- `apps/api/src/reminders/reminder-dates.ts` — created by US-006
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints

**US-008**
- `apps/api/src/fleet/operator/operator.ticker.ts` — a ticker as a system writer
- `apps/api/src/notifications/fleet/fleet-health-alert.subscriber.ts` — a subscriber that reconciles after delivery
- `apps/api/src/notifications/notification.types.ts` — categories and defaults
- `apps/api/src/reminders/reminders.service.ts` — created by US-007

**US-009**
- `apps/api/src/telegram/telegram-digest.builder.ts` — the sections
- `apps/api/src/telegram/prisma-telegram-digest.repository.ts` — the reads

**US-010**
- `apps/web/pages/admin/operator.vue` — the page
- `apps/web/composables/useFleetOperator.ts` — polling and dropped answers
- `apps/web/lib/fleet-dashboard.ts` — the words and links of a kind
- `apps/web/lib/fleet-dashboard-types.ts` — the kinds and the item of the web
- `.nax/features/operator-heartbeats-reminders/mocks/screens.html` — the mock

**US-011**
- `apps/web/pages/settings/notifications.vue` — the categories
- `apps/web/layouts/default.vue` — the sidebar and the breadcrumbs
- `apps/web/lib/notification-types.ts` — the categories of the web
- `.nax/features/operator-heartbeats-reminders/mocks/screens.html` — the mock

**US-012**
- `apps/cli/src/commands/fleet-status.ts` — the words of a kind

### Creates

**US-001**
- `apps/api/prisma/migrations/20270301120000_heartbeats/migration.sql` — the table
- `apps/api/src/fleet/heartbeats/domain/heartbeat.domain.ts` — records, state and token
- `apps/api/src/fleet/heartbeats/domain/heartbeat.domain.spec.ts` — the tests of the state
- `apps/api/src/fleet/heartbeats/prisma-heartbeat.repository.ts` — the store
- `apps/api/src/fleet/heartbeats/heartbeat.reader.ts` — the public read
- `apps/api/src/fleet/heartbeats/heartbeats.module.ts` — the module
- `apps/api/test/integration/fleet/heartbeats/heartbeat-repository.integration.spec.ts` — the store against PostgreSQL

**US-002**
- `apps/api/src/fleet/heartbeats/heartbeat-ping.controller.ts` — the public route
- `apps/api/src/fleet/heartbeats/heartbeat-ping.service.ts` — what a ping does
- `apps/api/test/integration/fleet/heartbeats/heartbeat-ping.integration.spec.ts` — the route in the started application

**US-003**
- `apps/api/src/fleet/heartbeats/heartbeats.service.ts` — the writes
- `apps/api/src/fleet/heartbeats/heartbeats.controller.ts` — the routes
- `apps/api/src/fleet/heartbeats/heartbeat-route.commands.ts` — the gated writes
- `apps/api/src/fleet/heartbeats/dto/heartbeat.dto.ts` — the answers and bodies
- `apps/api/test/integration/fleet/heartbeats/heartbeats-api.integration.spec.ts` — the routes in the started application

**US-004**
- `apps/api/src/fleet/dashboard/attention-heartbeats.ts` — the rule
- `apps/api/src/fleet/dashboard/attention-heartbeats.spec.ts` — its tests
- `apps/api/test/integration/fleet/heartbeats/heartbeat-check.integration.spec.ts` — a late heartbeat that becomes a finding

**US-005**
- `apps/api/test/integration/fleet/heartbeats/heartbeat-alert.integration.spec.ts` — a late heartbeat that becomes a notification

**US-006**
- `apps/api/prisma/migrations/20270301130000_reminders/migration.sql` — the table
- `apps/api/src/reminders/domain/reminder.domain.ts` — records and token
- `apps/api/src/reminders/reminder-dates.ts` — the dates
- `apps/api/src/reminders/reminder-dates.spec.ts` — their tests
- `apps/api/src/reminders/prisma-reminder.repository.ts` — the store
- `apps/api/test/integration/reminders/reminder-repository.integration.spec.ts` — the store against PostgreSQL

**US-007**
- `apps/api/src/reminders/reminders.service.ts` — the reminders of a user
- `apps/api/src/reminders/me-reminders.controller.ts` — the routes
- `apps/api/src/reminders/dto/reminder.dto.ts` — the answers and bodies
- `apps/api/src/reminders/reminders.module.ts` — the module
- `apps/api/src/i18n/en/reminders.json` — the refusals in English
- `apps/api/src/i18n/zh/reminders.json` — the refusals in Chinese
- `apps/api/test/integration/reminders/reminders-api.integration.spec.ts` — the routes in the started application

**US-008**
- `apps/api/src/reminders/reminder.ticker.ts` — the ticker
- `apps/api/src/reminders/reminder.ticker.spec.ts` — its tests
- `apps/api/src/reminders/reminder-due.subscriber.ts` — the notification
- `apps/api/test/integration/reminders/reminder-due.integration.spec.ts` — a date that becomes a notification

**US-010**
- `apps/web/components/fleet/operator/HeartbeatList.vue` — the section
- `apps/web/components/fleet/operator/HeartbeatForm.vue` — the form
- `apps/web/components/fleet/operator/HeartbeatTokenDialog.vue` — the token, once
- `apps/web/composables/useHeartbeats.ts` — the calls
- `apps/web/lib/heartbeat-types.ts` — the wire types and the line to add
- `apps/web/tests/pages/admin-operator-heartbeats.spec.ts` — the section on the page
- `apps/web/tests/lib/heartbeat-types.spec.ts` — the line to add

**US-011**
- `apps/web/pages/reminders.vue` — the page
- `apps/web/components/reminders/ReminderForm.vue` — the form
- `apps/web/composables/useReminders.ts` — the calls
- `apps/web/lib/reminder-types.ts` — the wire types
- `apps/web/tests/pages/reminders.spec.ts` — the page's tests

### Modifies

**US-002**
- `apps/api/src/permissions/catalog.spec.ts` — its lists of public keys and of `NEW_KEY_SCOPES` are closed. Both gain `heartbeat.ping.ingest`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `heartbeat.ping.ingest`.
- `apps/api/src/action-context/action-context.spec.ts` — it compares the system actor ids with a closed list of ids without a key family. `heartbeat` joins it.
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — `EXPECTED_REASON_IDS` is a closed list. It gains `fleet.heartbeat-ping`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the ping route. It gains one good and one refused case.

**US-003**
- `apps/api/src/permissions/catalog.spec.ts` — `NEW_KEY_SCOPES` there is a closed list. It gains the five `fleet.heartbeat.` keys with the scope `global`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of the five keys.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it pins the number of gated routes at 184. The four gated heartbeat routes make it 188, and its title and comment follow.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — its list of gated routes is closed, with a pinned count. It gains the four gated heartbeat routes, the two that answer a token also among the redeemable ones, and the count goes up by four.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the five routes. It gains one good and one refused case for each.

**US-004**
- `apps/api/src/fleet/dashboard/dashboard.service.spec.ts` — it builds the service with seven arguments. The eighth is a double of `HeartbeatReader` that answers an empty list.
- `apps/api/src/fleet/dashboard/attention-rules.spec.ts` — its inputs of `buildAttention` lack the heartbeats. They gain an empty list.
- `apps/api/src/fleet/operator/operator.ticker.spec.ts` — where it counts six checks, there are seven.
- `apps/api/src/fleet/operator/operator.service.spec.ts` — where it lists the six checks, `heartbeat_late` is the seventh.

**US-005**
- `apps/api/src/notifications/fleet/fleet-health.detector.spec.ts` — it builds the detector with six arguments and compares whole payloads. The seventh argument is a double of `HeartbeatReader`, and a payload also holds `heartbeat: null`.
- `apps/api/src/notifications/fleet/fleet-health-plan.spec.ts` — its inputs lack the heartbeats and its open requests lack `heartbeat`. They gain an empty list and null.
- `apps/api/src/notifications/fleet/fleet-notification-events.spec.ts` — it compares whole parsed payloads. They also hold `heartbeat: null`.
- `apps/api/src/notifications/fleet/fleet-notification-drafts.spec.ts` — its payloads lack the new field. They gain `heartbeat: null`.
- `apps/api/src/notifications/fleet/fleet-health-alert.subscriber.spec.ts` — its payloads lack the new field. They gain `heartbeat: null`.

**US-007**
- `apps/api/src/permissions/catalog.spec.ts` — `IMPLICIT_KEY_LIST` and `NEW_KEY_SCOPES` there are closed lists. Both gain `reminder.read` and `reminder.manage`, the second with the scope `any`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of both keys.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the five routes. It gains one good and one refused case for each.

**US-008**
- `apps/api/src/permissions/catalog.spec.ts` — `NEW_KEY_SCOPES` there is a closed list. It gains `system.reminder.due` and `system.reminder.notify` with the scope `any`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of both keys.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its list of system writers is closed, with a pinned number. It gains the ticker and the subscriber, and the number goes up by two.
- `apps/api/src/notifications/notification.types.spec.ts` — it pins the categories and their defaults. `REMINDERS` joins them, on for e-mail and Telegram.
- `apps/api/src/notifications/notification-preferences.service.spec.ts` — it compares whole preference views of five categories. They also hold `REMINDERS`.
- `apps/api/test/integration/notifications/notifications-api.integration.spec.ts` — it compares whole preference views of five categories. They also hold `REMINDERS`.

**US-009**
- `apps/api/src/telegram/telegram-digest.builder.spec.ts` — its double of the digest repository lacks `dueReminders`. It gains one that answers no text and the total 0.

**US-010**
- `apps/web/tests/helpers/mount-sfc.ts` — its table of fleet components is closed. It gains the three heartbeat components.

**US-011**
- `apps/web/tests/lib/notifications.spec.ts` — it compares `NOTIFICATION_CATEGORIES` with exactly five values. `REMINDERS` is the sixth and last.
- `apps/web/tests/composables/useNotificationPreferences.spec.ts` — where its views list all five categories, they also hold `REMINDERS`.
- `apps/web/tests/pages/notification-settings-page.spec.ts` — where its views list all five categories, they also hold `REMINDERS`, and a count of rows goes up by one.
- `apps/web/tests/pages/notification-settings-telegram.spec.ts` — where its views list all five categories, they also hold `REMINDERS`.
- `apps/web/tests/i18n/notifications-locale-parity.spec.ts` — its list of categories is closed. `REMINDERS` joins it.
- `apps/web/tests/i18n/notifications-fleet-kinds-locale-parity.spec.ts` — its map of kinds and parameters is closed. `heartbeat_late` and `heartbeat_failed` join it, each with `name`.

### Seams

- US-001 to US-004: `FleetDashboardService.attentionCheck` reads the heartbeats that the repository holds (US-004, criterion 7).
- US-001 to US-005: a run of the detector reads the heartbeats that the repository holds (US-005, criterion 1).
- US-002 to US-003: the token that `POST /fleet/heartbeats` answers is accepted by the ping route (US-003, criterion 2).
- US-006 to US-009: the digest reads a reminder that is due (US-009, criterion 1).
- US-007 to US-008: a reminder made by the route becomes a notification of the subscriber (US-008, criterion 1).

## Acceptance Criteria

### US-001

1. [unit] `heartbeatStatus` for a heartbeat that was never pinged, before `expectedFrom` plus interval and grace, answers `waiting` with `since` null.
2. [unit] `heartbeatStatus` for a heartbeat that was never pinged, one second after `expectedFrom` plus interval and grace, answers `late` with `since` equal to `dueAt`.
3. [unit] `heartbeatStatus` exactly at `dueAt` after a good ping answers `ok`.
4. [unit] `heartbeatStatus` after a failed ping, before `dueAt`, answers `failed` with `since` equal to `lastPingAt`.
5. [unit] `heartbeatStatus` after a failed ping, after `dueAt`, answers `late`.
6. [unit] `heartbeatStatus` counts `dueAt` from `expectedFrom` when that is later than `lastPingAt`.
7. [integration] `ping` with a stored hash answers true and sets `lastPingAt` and `lastPingOk`.
8. [integration] `ping` with an unknown hash answers false and changes no row.
9. [integration] `create` with a name that exists rejects with a unique violation of the database.
10. [integration] `HeartbeatReader.list` answers the stored heartbeats by name.
11. [integration] `hasTokenHash` answers true for a stored hash and leaves `lastPingAt` as it was.

### US-002

1. [unit] `generateHeartbeatToken('secret')` answers a `raw` of `kh_` and 64 hexadecimal characters, and a `hash` equal to `hashSecret('secret', raw)`.
2. [integration] `POST /heartbeats/ping` with a stored token and no `exit` answers 204 and stores a good ping.
3. [integration] `POST /heartbeats/ping?exit=1` with a stored token answers 204 and stores a failed ping.
4. [integration] `POST /heartbeats/ping?exit=0` with a stored token stores a good ping.
5. [integration] `POST /heartbeats/ping` without the header answers 401.
6. [integration] `POST /heartbeats/ping` with an unknown token answers 401 with the same body as without the header.
7. [integration] `POST /heartbeats/ping?exit=abc` with an unknown token answers 401.
8. [integration] `POST /heartbeats/ping?exit=abc` with a stored token answers 400 and stores no ping.
9. [integration] `POST /heartbeats/ping?exit=256` with a stored token answers 400.
10. [integration] A stored ping leaves no audit entry.
11. [integration] `POST /heartbeats/ping` answers 500 when the repository's `ping` rejects.
12. [integration] The 61st `POST /heartbeats/ping` within a minute from one address answers 429.

### US-003

1. [integration] `POST /fleet/heartbeats` as a global admin answers 201 with a `heartbeat` in the state `waiting` and a `token` that starts with `kh_`.
2. [integration] The `token` of that answer makes `POST /heartbeats/ping` answer 204, and `GET /fleet/heartbeats` then answers that heartbeat with the state `ok`.
3. [integration] The heartbeats that `GET /fleet/heartbeats` answers have neither `token` nor `tokenHash`.
4. [integration] `POST /fleet/heartbeats` with `intervalSec` 299 answers 400.
5. [integration] `POST /fleet/heartbeats` and `PATCH /fleet/heartbeats/:id` with the name of another heartbeat answer 409.
6. [integration] `POST /fleet/heartbeats` answers 409 when 100 heartbeats exist.
7. [integration] `PATCH /fleet/heartbeats/:id` with a new `intervalSec` moves `dueAt` to now plus the new interval and the grace period.
8. [integration] `PATCH /fleet/heartbeats/:id` with a new name and the stored `intervalSec` and `graceSec` leaves `dueAt` as it was.
9. [integration] After `POST /fleet/heartbeats/:id/token` a ping with the earlier token answers 401.
10. [integration] After `POST /fleet/heartbeats/:id/token` a ping with the new token answers 204.
11. [integration] `DELETE /fleet/heartbeats/:id` answers 204, and `GET /fleet/heartbeats` no longer answers it.
12. [integration] `PATCH`, `DELETE` and the token route answer 404 for an unknown id.
13. [integration] Each of the five routes answers 403 to a user without its key.
14. [integration] The audit entry of `POST /fleet/heartbeats` has the summary `created` and does not hold the token.
15. [integration] `DELETE /fleet/heartbeats/:id` by an agent that holds `fleet.heartbeat.delete`, under a policy for agents with the mode `human`, answers 202 and the heartbeat stays.

### US-004

1. [unit] `heartbeatItems` answers an item with the key `heartbeat_late:<id>`, the kind `heartbeat_late`, the severity `error`, `heartbeat: 'late'`, the heartbeat's name as `subjectName`, its `lastPingAt` and `since` equal to its `dueAt` for a late heartbeat.
2. [unit] `heartbeatItems` answers an item with `heartbeat: 'failed'` and the same key form for a failed one.
3. [unit] `heartbeatItems` answers nothing for a heartbeat that is `ok` or `waiting`.
4. [unit] `buildAttention` for the scope of a project answers no item of the kind `heartbeat_late`.
5. [unit] `OPERATOR_CHECK_IDS` has `heartbeat_late` as its last of seven entries.
6. [unit] `snapshot` for a project does not call `HeartbeatReader.list`.
7. [integration] `OperatorTicker.run` with a stored late heartbeat opens a finding with the key `heartbeat_late:<id>` that `GET /fleet/operator/findings` answers.
8. [integration] After a good ping the next `OperatorTicker.run` closes that finding with the reason `cleared`.
9. [integration] A failed heartbeat that becomes late keeps its one open finding.
10. [unit] When `HeartbeatReader.list` rejects, `attentionCheck` rejects.
11. [unit] A digest with an open finding of the check `heartbeat_late` names it `Heartbeats`.

### US-005

1. [integration] `FleetHealthDetector.detect` with a stored late heartbeat leads to one notification for each global admin, with the category `FLEET_HEALTH`, the kind `heartbeat_late` and the link `/admin/operator`.
2. [unit] `healthDrafts` for a late heartbeat has the kind `heartbeat_late` and the title `Heartbeat <name> is late`.
3. [unit] `healthDrafts` for a failed one has the kind `heartbeat_failed` and the title `Heartbeat <name> reported a failure`.
4. [unit] `planHealthChanges` with an open alert for a late heartbeat opens nothing and closes nothing.
5. [unit] `planHealthChanges` with an open alert whose heartbeat is `ok` closes it.
6. [unit] `planHealthChanges` with an open alert whose heartbeat is gone closes it.
7. [unit] `planHealthChanges` in the boot grace opens nothing for a late heartbeat.
8. [unit] `planHealthChanges` in the boot grace keeps the open alert of a late heartbeat.
9. [unit] `planHealthChanges` keeps one alert when a failed heartbeat becomes late.
10. [unit] `parseHealthAlertPayload` answers `heartbeat: null` for a stored event of a runner without that field.
11. [unit] `parseHealthAlertPayload` answers null for the kind `heartbeat_missed` without a `heartbeat`.
12. [unit] When `HeartbeatReader.list` rejects, `detect` rejects and opens and closes nothing.
13. [unit] `parseHealthAlertPayload` answers the name and the state of a `heartbeat_missed` event whose `runner` is empty.

### US-006

1. [unit] `nextOccurrence` for `2027-01-15`, `09:00`, `Asia/Kuala_Lumpur`, `none`, after `2027-01-01T00:00:00Z` answers `2027-01-15T01:00:00Z`.
2. [unit] `nextOccurrence` for the same schedule after `2027-01-15T01:00:00Z` answers null.
3. [unit] `nextOccurrence` for `2027-01-31` `monthly` in `UTC` after that date's time answers the 28th of February 2027.
4. [unit] `nextOccurrence` for `2027-01-31` `09:00` `monthly` in `UTC` after `2027-02-28T09:00:00Z` answers `2027-03-31T09:00:00Z`.
5. [unit] `nextOccurrence` for `2027-01-31` `quarterly` in `UTC` after that date's time answers the 30th of April 2027.
6. [unit] `nextOccurrence` for a `monthly` schedule that started 26 months before `after` answers one occurrence later than `after` and at most 31 days later.
7. [unit] `nextOccurrence` for a `monthly` schedule at `09:00` in `Europe/Berlin` answers 08:00 UTC in January and 07:00 UTC in July.
8. [unit] `nextOccurrence` rejects the date `2027-02-30` with an error that names the date.
9. [integration] The repository's page of open reminders lists a due one before one with an earlier `nextAt`.
10. [integration] The repository's page of open reminders of one user holds none of another user.
11. [integration] Deleting a user deletes the reminders of that user.
12. [integration] The repository's `acknowledge` with a `dueAt` that differs from the stored one answers false and changes nothing.
13. [integration] The repository's `markDue` with a `nextAt` that differs from the stored one answers false and changes nothing.
14. [unit] `nextOccurrence` for `2027-03-28`, `00:00`, `Asia/Beirut`, `none`, after `2027-01-01T00:00:00Z` answers `2027-03-27T22:00:00Z`, the first minute of that local date.

### US-007

1. [integration] `POST /me/reminders` with `text`, `date` and `timezone` answers 201 with `time` `09:00`, `repeat` `none` and a `nextAt`.
2. [integration] `POST /me/reminders` with a past date and `repeat` `none` answers 400.
3. [integration] `PATCH /me/reminders/:id` of a reminder with `repeat` `none` to a past `date` answers 400 and changes nothing.
4. [integration] `POST /me/reminders` with the time zone `Mars/Base`, the date `2027-02-30` or the time `25:00` answers 400.
5. [integration] `POST /me/reminders` with a project the user cannot read answers 403.
6. [integration] `POST /me/reminders` answers 409 when the user has 200 open reminders.
7. [integration] `PATCH /me/reminders/:id` with a later `date` on a done reminder clears `doneAt` and sets `nextAt`.
8. [integration] `PATCH /me/reminders/:id` of a due reminder with a new `text` and its stored `date`, `time`, `timezone` and `repeat` keeps `nextAt` and `dueAt`.
9. [integration] Acknowledging a due reminder with `repeat` `none` clears `dueAt` and sets `doneAt`.
10. [integration] Acknowledging a due `monthly` reminder clears `dueAt` and leaves `doneAt` null.
11. [integration] Acknowledging a reminder that is not due answers 409.
12. [integration] `PATCH`, `DELETE` and acknowledging answer 404 for a reminder of another user.
13. [integration] Each of the five routes answers 403 to an agent's API key.
14. [integration] The audit entry of `POST /me/reminders` has the key `reminder.manage` and the summary `created` and does not hold the text.
15. [integration] For a reminder whose `dueAt` and notification were stored by the test, acknowledging, deleting and a later `date` each set `resolvedAt` of that notification.

### US-008

1. [integration] After `POST /me/reminders`, a `ReminderTicker.run` at its `nextAt` and the delivery of the outbox, `GET /me/notifications` answers one notification with the category `REMINDERS`, the kind `reminder_due`, the reminder's text as title and the link `/reminders`.
2. [integration] `run` one second before `nextAt` makes nothing due.
3. [integration] `run` for a `monthly` reminder three months after its `nextAt` makes it due once and sets `nextAt` after that `now`.
4. [integration] A second `run` at the same `now` creates no second event.
5. [integration] When a repeated reminder becomes due again before it was acknowledged, the notification of the earlier date is resolved.
6. [unit] When the transaction of one reminder rejects, `run` goes on with the next one.
7. [unit] The error that is logged then does not hold the text of the reminder.
8. [unit] The subscriber delivers nothing when the reminder is gone.
9. [unit] The subscriber delivers nothing when `dueAt` differs from that of the event.
10. [unit] The subscriber resolves the notification when `dueAt` changed or the reminder was deleted while it was delivering.
11. [unit] `poll` answers at once while an earlier `poll` runs.
12. [unit] The ticker starts no timer when `sweepEnabled` is false.
13. [unit] `REMINDERS` is on by default for e-mail and for Telegram.
14. [unit] A text of 500 characters gives a title of at most `TITLE_MAX` characters.

### US-009

1. [integration] A digest for a user with one due reminder has the section `Reminders due` with the line `- <text>`.
2. [integration] That digest holds no due reminder of another user.
3. [unit] A digest with seven due reminders has five lines and then `- and 2 more`.
4. [unit] A digest without a due reminder has no section `Reminders due`.
5. [unit] A text with a line break is one line of the digest.
6. [unit] A text of 300 characters is cut to 120 characters that end with `…`.
7. [unit] A digest with minimal text does not call `dueReminders`.
8. [unit] When `dueReminders` rejects, `build` rejects.

### US-010

1. [unit] The Operator page shows a heartbeat's name, its state in words and the age of its last ping, counted from `generatedAt`.
2. [unit] Without `fleet.heartbeat.read` the page shows no Heartbeats section and does not call `/fleet/heartbeats`.
3. [unit] Submitting the form with 1 day and 2 hours posts `intervalSec` 86400 and `graceSec` 7200.
4. [unit] The form shows an error and posts nothing for an interval of 4 minutes.
5. [unit] After creating, a dialog shows the line that `heartbeatLine(origin, token)` answers.
6. [unit] `heartbeatLine('https://koda.example.com', 'kh_x')` ends with `"https://koda.example.com/api/heartbeats/ping?exit=$?"` and sends the token in the header `X-Heartbeat-Token`.
7. [unit] After closing the dialog the token is in no text of the page.
8. [unit] *New token* posts only after the confirmation.
9. [unit] *Delete* sends `DELETE` only after the confirmation.
10. [unit] Without `fleet.heartbeat.update` the row has no *Edit*.
11. [unit] A pending approval shows the toast of `fleet.operator.checks.pending` and opens no dialog.
12. [unit] A write that fails shows a toast and keeps the values of the form.
13. [unit] `attentionMessage` for `heartbeat: 'failed'` and for `heartbeat: 'late'` answers two different keys that both locales hold.
14. [unit] `attentionLink` for a heartbeat answers `/admin/operator` in the global scope.
15. [unit] Both locales have `fleet.operator.checks.heartbeat_late.name` and `.description`.

### US-011

1. [unit] `/reminders` shows an open reminder with its text, its date and time in its own time zone and its repeat.
2. [unit] A due reminder has *Done*, which posts to `/me/reminders/<id>/acknowledge` and reads the list again.
3. [unit] A reminder that is not due has no *Done*.
4. [unit] The form of a new reminder starts with the browser's time zone and `09:00`.
5. [unit] Submitting the form posts `text`, `date`, `time`, `timezone` and `repeat`.
6. [unit] The form shows an error and posts nothing for an empty text.
7. [unit] *Delete* sends `DELETE` only after the confirmation.
8. [unit] A write that fails shows a toast and keeps the values of the form.
9. [unit] Choosing done reads `/me/reminders` with `state` `done`.
10. [unit] The sidebar has a link to `/reminders` for a user without any global permission.
11. [unit] The notification settings show the category `REMINDERS` with its label in both locales.
12. [unit] The inbox shows a `reminder_due` notification with its title.
13. [unit] The inbox words `heartbeat_late` and `heartbeat_failed` with the name of the heartbeat in both locales.

### US-012

1. [unit] `describeAttention` for a late heartbeat whose last ping was 31 hours before `now` answers `Heartbeat is late, last ping 1d ago`.
2. [unit] `describeAttention` for a late heartbeat without a ping answers `Heartbeat is late, never pinged`.
3. [unit] `describeAttention` for a failed heartbeat answers `Heartbeat reported a failure`.
