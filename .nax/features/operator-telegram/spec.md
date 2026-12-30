# SPEC: Operator messages on Telegram

UI impact: changes

## Summary

koda can reach a person on Telegram. A user connects a chat on the notification settings page, and from then on the notifications that need them arrive there at once, next to in-app and e-mail. Once a day, at a time and in a time zone the user chooses, koda sends a digest: what needs them, what ran and what the operator found.

## Motivation

koda works unattended, but it only speaks inside its own page and by e-mail. A mission that stops at night, a job that waits for an approval or a runner that goes offline is noticed when somebody opens the page. The operator's findings have no way out at all.

## Design

### Background

Applies to: background.

This is the second slice of the always-on operator. The first one stores findings and shows them on a page. Telegram is a third delivery channel for notifications koda already creates. It follows the e-mail channel: one queued row per notification, written in the transaction that inserts the notification, and a dispatcher that claims due rows. The `@nathapp` packages have no Telegram channel, so koda calls the Bot API over HTTPS itself.

Decided by the owner: the bot's token is an environment variable of the API, not a value in the secret store, so that koda can still send while that store is locked. Once a chat is connected, the categories `FLEET_NEEDS_YOU` and `FLEET_HEALTH` are on by default and the others are off.

### Configuration (US-001, US-010)

`TELEGRAM_BOT_TOKEN` is optional; blank means Telegram is off. A value that does not match `^\d+:[A-Za-z0-9_-]{30,}$` refuses the start, and so does a token without `WEB_PUBLIC_URL`, because every message carries a link. Both errors name the variable and never its value. `env.validation.ts` only declares an optional string that may be blank, because a failed pattern there would print the value; `telegram.config.ts` checks the format. `apps/api/src/config/telegram.config.ts` registers it as `TELEGRAM_CFG` with `{ botToken: string | null }`, next to `emailConfig`.

### The client (US-001)

```ts
export type TelegramFailure =
  | { kind: 'refused' }                             // 403, or 400 with "chat not found"
  | { kind: 'rate_limited'; retryAfterSec: number } // 429
  | { kind: 'rejected' }                            // any other 4xx
  | { kind: 'unavailable' };                        // 5xx, a timeout, no connection, not JSON
export class TelegramError extends Error { constructor(readonly failure: TelegramFailure) }

export interface TelegramUpdate { updateId: number; chatId: string; chatType: string; chatName: string; text: string }

export class TelegramClient {
  get configured(): boolean;
  botUsername(): Promise<string>;                    // getMe, kept for the life of the process after a success
  sendMessage(chatId: string, text: string): Promise<void>;
  updates(offset: number | undefined): Promise<TelegramUpdate[]>;
}
```

- Every call is a `POST` with a JSON body to `https://api.telegram.org/bot<token>/<method>`, with a timeout of 10 seconds and `redirect: 'manual'`. A redirect counts as `unavailable`.
- The token is part of the URL. The message of a `TelegramError` is `telegram <method>: <kind>` and nothing else, and the error carries no `cause`, because the error of `fetch` can hold the URL.
- `sendMessage` sends plain text without a `parse_mode`, so that no title can be read as markup, with `link_preview_options: { is_disabled: true }`. Text over 4096 UTF-16 units loses whole lines from its end until the rest and a last line `…` fit.
- A 429 without a usable `retry_after` counts as 30 seconds.
- `updates` calls `getUpdates` with `timeout: 0` on purpose, because koda asks only while a code waits, and with `limit: 100` and `allowed_updates: ["message"]`. An update without a text message is answered with an empty `text`, so that its id still counts. `chatName` is the chat's `username` with a leading `@`, or else its first and last name.

`TelegramClient` is provided by a new `@Global()` `TelegramCoreModule` in `apps/api/src/telegram/telegram-core.module.ts`, like `EmailCoreModule`. `app.module.ts` imports it. The module exports the client and, as later stories add them, its services; a repository token is never exported.

### Tables (US-002)

One migration, `20270301100000_operator_telegram`, adds three tables. All three hang on `User` with a cascade.

- `TelegramLink`: `userId String @id`, `chatId String`, `chatName String`, `linkedAt DateTime`, `blockedAt DateTime?`, `minimalText Boolean @default(false)`, `digestEnabled Boolean @default(true)`, `digestTime String @default("08:00")`, `timezone String`, `digestNextAt DateTime?`, `digestLastAt DateTime?`. Index `[digestNextAt]`.
- `TelegramLinkCode`: `userId String @id`, `codeHash String @unique`, `timezone String`, `expiresAt DateTime`. A user has one code at most.
- `TelegramDelivery`: `id` (cuid), `userId`, `kind String` (`NOTIFICATION` or `DIGEST`), `notificationId String? @unique` (relation to `Notification`, cascade), `periodStart DateTime?`, `periodEnd DateTime?`, `status String @default("PENDING")` (`PENDING`, `SENDING`, `SENT`, `SKIPPED`, `FAILED`), `skipReason String?`, `attempts Int @default(0)`, `dueAt DateTime`, `lockedUntil DateTime?`, `lastError String?`, `sentAt DateTime?`, `createdAt DateTime @default(now())`. Indexes `[status, dueAt]` and `[userId, kind, createdAt]`.

### Repositories (US-002)

Two repositories behind the tokens `TELEGRAM_LINK_REPOSITORY` and `TELEGRAM_DELIVERY_REPOSITORY`, private to `TelegramCoreModule`. They are a deliberate exception to the rule that a new repository extends `AbstractPrismaRepository`, like `EmailScheduleRepository`, because each method is a filtered write or raw SQL.

```ts
export interface ITelegramLinkRepository {
  find(userId: string): Promise<TelegramLinkRecord | null>;
  /** Unblocked links among these users. */
  connectedUserIds(userIds: readonly string[]): Promise<ReadonlySet<string>>;
  /** Replaces the user's code. */
  saveCode(input: { userId: string; codeHash: string; timezone: string; expiresAt: Date }): Promise<void>;
  /** The expiry of the user's code, null when there is none or it has expired. */
  pendingCode(userId: string, now: Date): Promise<Date | null>;
  hasPendingCode(now: Date): Promise<boolean>;
  /** Deletes the unexpired code with this hash and answers whose it was. Only one caller gets the answer. */
  takeCode(codeHash: string, now: Date): Promise<{ userId: string; timezone: string } | null>;
  /** Creates the link, or gives an existing one the new chat, clears `blockedAt` and keeps its settings. */
  connect(input: { userId: string; chatId: string; chatName: string; timezone: string; digestNextAt: Date; now: Date }): Promise<void>;
  /** Deletes the link and the code. False when there was neither. */
  disconnect(userId: string): Promise<boolean>;
  /** Only while the link still has this chat. */
  block(userId: string, chatId: string, now: Date): Promise<boolean>;
}
export interface ITelegramDeliveryRepository {
  /** One row per notification; a repeat is ignored. */
  queueNotifications(rows: ReadonlyArray<{ notificationId: string; userId: string; dueAt: Date }>): Promise<void>;
  claimDue(now: Date, limit: number, kinds: ReadonlyArray<'NOTIFICATION' | 'DIGEST'>): Promise<TelegramDeliveryRow[]>;
  settle(id: string, end: { status: 'SENT' | 'SKIPPED' | 'FAILED'; reason?: string }, now: Date): Promise<void>;
  retryAt(id: string, dueAt: Date, error: string): Promise<void>;
}
```

`claimDue` is one statement with `FOR UPDATE SKIP LOCKED` that takes, of the given kinds, due `PENDING` rows and `SENDING` rows whose lock ran out, oldest `dueAt` first, sets `SENDING`, a lock of two minutes and one more attempt. `connect` for an existing link sets `digestNextAt` only when its digest is on.

### Connecting a chat (US-003, US-011, US-012)

A new `TelegramSettingsController` under `me/telegram`, for users only like `MeNotificationsController`, in a new `TelegramModule` in `apps/api/src/telegram/telegram.module.ts`. It uses `TelegramSettingsService`, which `TelegramCoreModule` provides and exports. Two new implicit permission keys: `notification.telegram.read` for the read and `notification.telegram.update` for the writes.

| Route | Answers |
|---|---|
| `GET /me/telegram` | `TelegramSettingsDto` |
| `POST /me/telegram/link` with `{ timezone }` | 201 with `{ url, command, expiresAt }` |
| `DELETE /me/telegram` | 204, also when nothing was connected |

- `TelegramSettingsDto`: `available` (a token is configured), `pendingUntil` (the expiry of an unexpired code, or null) and `link`, null or `{ chatName, linkedAt, blocked, minimalText, digestEnabled, digestTime, timezone, digestNextAt }`. The chat id is never answered.
- A code is 24 random bytes from `node:crypto` in base64url. Only its SHA-256 in hex is stored. It expires after 10 minutes and works once. A new code replaces the user's earlier one.
- `url` is `https://t.me/<bot>?start=<code>` and `command` is `/start <code>`. Both appear in this one answer only and never in a log or an audit entry.
- `timezone` goes through `canonicalTimezone` of `fleet/schedules/cron-schedule.ts`; an unknown one is 400.
- `POST` answers 409 (`telegram`) without a configured token, and 503 (`telegram`) when `botUsername` fails, and then no code is stored. It is limited to 5 calls a minute.
- `POST` and `DELETE` each record one audit entry with the key `notification.telegram.update`, the resource type `user`, the user's id and the summary `connect started` or `disconnected`. A `DELETE` with nothing to delete records nothing.

### Taking the code from Telegram (US-004)

New `TelegramLinkPoller` with `@SystemWriter('system.telegram.link')`, provided by `TelegramModule`. `TelegramSettingsService` gains `connectChat(input: { code: string; chatId: string; chatName: string }, now: Date): Promise<boolean>`, false for a code that is unknown, used or expired, and `hasPendingCode(now: Date): Promise<boolean>`. With a configured token and `sweepEnabled` it starts a timer of 3 seconds in `onModuleInit` and clears it in `onModuleDestroy`. A tick that starts while an earlier one runs ends at once.

A tick, `poll(now)`:

1. Ends when `hasPendingCode` is false. Telegram is asked only while somebody waits.
2. Calls `updates(offset)`. The offset is kept in memory: the highest `updateId` seen plus one, undefined after a start.
3. Handles each update in order. Only a text that is exactly `/start <code>` from a chat of the type `private` counts. Everything else is ignored and never answered, so the bot tells a stranger nothing.
4. Calls `connectChat`, which does this in one transaction: `takeCode` with the hash of the code; when it answers a user, `connect` with `digestNextAt` as the next 08:00 in the code's time zone, or the next `digestTime` in the zone of an existing link; and one audit entry with the key `system.telegram.link`, the resource type `user`, the user's id and the summary `connected`.
5. When that answered true, it sends `This chat is connected to koda.` to the chat.

### Categories (US-005)

The channel value `telegram` joins `NotificationChannelValue` and `NOTIFICATION_CHANNELS`. `TELEGRAM_CATEGORY_DEFAULTS` in `notification.types.ts` is true for `FLEET_NEEDS_YOU` and `FLEET_HEALTH` and false for the other three. A missing row means the default.

`PreferencesView` gains `telegramConnected: boolean`, true for a user with an unblocked link while a token is configured, and each item gains `telegram: boolean`. `PreferencesChange` and the `PUT` body gain the optional `telegram` per item. `NotificationPreferencesService` gains `telegramAllowedUserIds(userIds, category)`: those of the users who are in `connectedUserIds` and have the category on for Telegram. As with e-mail, a category that is off in-app creates no notification, so nothing goes to Telegram either.

### Queueing (US-006)

`TelegramDeliveryService`, provided and exported by `TelegramCoreModule`, is the public face of the delivery repository, with the same methods; its `queueNotifications` is a no-op without a configured token. `NotificationWriter` calls it inside the transaction that inserts the notifications, after the e-mail rows, for each inserted row whose user `telegramAllowedUserIds` answers. `dueAt` is the notification's `createdAt`: there is no delay. No new kind of notification is added. A failure rolls the insert back, as with e-mail, and the outbox tries again.

### Sending (US-007)

New `TelegramDispatcher` with `@SystemWriter('system.telegram.dispatch')`, provided by `TelegramModule`. With a configured token and `sweepEnabled` it runs `tick(now)` every 5 seconds, never two at once. `writer:TelegramDispatcher` joins `UNAUDITED_SURFACES`, like the e-mail dispatcher.

`tick` claims up to 20 rows of the kind `NOTIFICATION` and handles them one after the other. The chat comes from `TelegramConnections`, which gains `find(userId)` and `block(userId, chatId, now)`. The delivery repository gains `content(row): Promise<{ userDisabled: boolean; notification: { category: NotificationCategory; title: string; body: string | null; link: string; readAt: Date | null } | null }>`, with `userDisabled` true for a missing user and a null `notification` for a `DIGEST` row, and `TelegramDeliveryService` passes it on. The dispatcher itself does not use Prisma. For a `NOTIFICATION` row it skips, with the first reason that holds: `USER_DISABLED` for a missing or disabled user, `NOT_CONNECTED` for no link or a blocked one, `READ` for a notification that was read, `CATEGORY_OFF`. Otherwise it sends:

```
<title>
<body, when there is one>
<WEB_PUBLIC_URL><link>
```

With `minimalText` the message is `koda needs you: 1 notification` and, on the next line, `<WEB_PUBLIC_URL>/notifications`.

| Failure | What happens to the row |
|---|---|
| `refused` | `FAILED`, and the link is blocked for that chat |
| `rejected` | `FAILED` |
| `rate_limited` | tried again after `retryAfterSec`; the tick ends, and its other claimed rows go back to `PENDING` for the same time |
| `unavailable` | tried again after `2^attempts` minutes, so 2 minutes after the first attempt |

A row that fails on its fifth attempt or a later one is `FAILED`, whatever the failure. Each claim counts as an attempt, also one that a `rate_limited` row before it cut short. A blocked link sends nothing until the user connects again.

### The next digest time (US-004, US-008)

US-004 adds `nextDigestAt(digestTime: string, timezone: string, after: Date): Date` in `apps/api/src/telegram/next-digest-at.ts`: `nextFireAfter` with the cron `<minute> <hour> * * *` in the zone, so that it follows daylight saving.

### Digest settings and time (US-008)

`PATCH /me/telegram` with any of `{ minimalText, digestEnabled, digestTime, timezone }` answers the `TelegramSettingsDto`. `digestTime` is `HH:MM` on a 24-hour clock. A change of the switch, the time or the zone sets `digestNextAt` to the next such time after now, or to null when the digest is off. It answers 404 (`telegram`) without a link. It records one audit entry with the key `notification.telegram.update` and the summary `fields: <names, sorted>`.

`tick` of the dispatcher first calls `TelegramDigestScheduler.scheduleDue(now)`, which `TelegramCoreModule` provides and exports; the link repository gains the read of due links, at most 100 in one call and oldest first, and the guarded move, and the delivery repository gains `queueDigest` and `deleteOldDigests`. When `scheduleDue` rejects, that is logged and the tick goes on. For each unblocked link whose `digestNextAt` is not after now, in a transaction of its own, it moves `digestNextAt` to the next time after now, sets `digestLastAt` to now and adds a `DIGEST` row due now. The link is changed only while it still has the `digestNextAt` that was read, so two ticks add one row. `periodEnd` is now. `periodStart` is the earlier `digestLastAt`, or 24 hours before now when there is none, and never more than 7 days before now. After a time in which koda was down there is one digest, not one per missed day. The same transaction deletes the user's `DIGEST` rows older than 30 days. The next time comes from `nextDigestAt`.

### What a digest says (US-009)

The reads of jobs, missions and findings are in `PrismaTelegramDigestRepository`, behind a token private to `TelegramModule`, which also provides the builder. Like `PrismaHomeRepository` it is a read model over several tables: a deliberate exception to the rules that a repository extends `AbstractPrismaRepository` and that a module asks another module's service.

`TelegramDigestBuilder.build(link: { userId: string; timezone: string; minimalText: boolean }, period: { start: Date; end: Date }): Promise<string>` answers the text; "now" is `period.end`. The dispatcher now claims both kinds and sends this text for a `DIGEST` row, with the skip reasons `USER_DISABLED`, `NOT_CONNECTED` and `DIGEST_OFF`, and with the same handling of failures.

```
koda digest, 2026-12-30

Needs you
- Approvals: 2
- Mission search (acme): paused, budget
- Failed or blocked jobs: 1

What ran
- Jobs: 5, 4 completed, 1 failed, $0.42
- Mission search (acme): 3 phases, $1.20 of $5.00

Operator
- Open findings: 2, 1 error. Opened: 3, closed: 1
- Runner health: wk-mac

https://koda.example/
```

- The date is `periodEnd` in the link's time zone. Amounts have two decimals. The last line is `WEB_PUBLIC_URL` and `/`.
- **Needs you** comes from `HomeService.snapshot` for that user: `approvalsTotal`, each mission of `needsYou.missions` with its state in lower case and its reason or, without a reason, `<n> open items`, and `jobsTotal`. Tickets are left out: an assigned ticket is work, not a question. `globalAdmin` is `project.read` held globally.
- **What ran** counts the jobs that finished in the period, in the projects where the user holds `fleet.job.read`. Jobs of the kind `THREAD` and jobs of a mission are left out of that line. Its states are named in lower case in the order `completed`, `failed`, `escalated`, `crashed`, `cancelled`, and a state without a job is left out. Cost is `costSpentUsd` plus `costCarriedUsd`. Each mission with a phase job that finished in the period has a line, in the projects where the user holds `fleet.mission.read`: the number of those phases, `spentUsd` and `costCapUsd`.
- **Operator** is only for a user who holds `fleet.operator.read` globally. It counts the findings that are open now, with the number of errors among them, and those that opened and closed in the period. Then one line per open finding: the check's English name and the subject's name, errors first, then the oldest.
- Jobs, missions and findings of a deleted project are left out everywhere.
- The period is `periodStart` (included) to `periodEnd` (not included).
- Missions and findings show at most 5 lines each, then `- and <n> more`. For the missions that need the user, `<n>` comes from `missionsTotal`, since the list itself is capped.
- A line whose number is zero is left out. The line of the findings is left out only when open, opened and closed are all zero, and its number of errors when that is zero. A section without lines is left out, and a digest without sections says `Nothing to report.` instead.
- With `minimalText` the digest is `koda digest: <n> need you` and, on the next line, the same last line. `<n>` is `approvalsTotal + missionsTotal + jobsTotal`.

The English names of the checks are the six of the operator page: Silent jobs, Waiting approvals, Jobs without a runner, Runner health, Secret stores, CI secret copies.

### The settings page (US-011, US-012)

The mock is `.nax/features/operator-telegram/mocks/settings.html`. Where the mock and this text differ, this text decides. All texts are under `notifications.telegram`, in both languages.

**Telegram section** (US-011), a new component `TelegramSettings.vue` between the categories and the browser section of `/settings/notifications`, fed by a new `useTelegramSettings()`:

- Not available: one sentence that Telegram is not set up on this koda.
- Not connected: a sentence and the button *Connect Telegram*, which posts the browser's time zone.
- Waiting: the link *Open Telegram* (a new tab, `rel="noopener noreferrer"`), the command to send by hand, and *Cancel*, which forgets the code on the page only. The page reads the settings every 3 seconds while its tab is visible, until `link` is there and not blocked, or `expiresAt` has passed. After that it is back at *Not connected* with the sentence that the code has expired. After a reload the link and the command are gone, and the page offers *Connect Telegram* again.
- Connected: the chat's name and *Disconnect*, which asks first through `useConfirm`.
- Blocked: a sentence that Telegram refuses messages to this chat, with *Connect again* and *Disconnect*. *Connect again* does what *Connect Telegram* does and leads to *Waiting*; a link that is still blocked does not end the wait, and an expired code leads back to *Blocked*.

**Settings of a connected chat** (US-012), in the same component: a switch for minimal text, a switch for the digest, its time (`<input type="time">`) and its time zone, a select over `timeZoneChoices`. Each change is saved at once. Time and zone are disabled while the digest is off. A failed write shows `extractApiError` in a toast and puts the control back.

**Categories** (US-012): each row gets a third box, *Telegram*, disabled while `telegramConnected` is false. The boxes of a row wrap below its text on a narrow screen. The component emits `connection-changed` when a chat gets connected and when it is disconnected, and the page then reads the preferences again.

### Failure Handling

Applies to: US-003, US-004, US-006, US-007, US-009, US-011.

- When Telegram cannot be reached while a chat is being connected, `POST` answers 503 and stores no code (US-003).
- When `updates` fails, the poller logs a warning without the token and tries again at the next tick (US-004).
- When `connectChat` rejects for one update, that is logged, the updates after it are still handled, and the user connects again with a new code (US-004).
- When the confirmation message cannot be sent, the chat stays connected and a warning is logged (US-004).
- When queueing fails, the notification's insert is rolled back and the outbox tries again (US-006).
- When the text of one row cannot be built, or a row cannot be settled, that is logged, the row is tried again like `unavailable` when it can be, and the rows after it are still handled (US-007).
- When a read of one digest section fails, the whole digest is tried again; a digest never leaves a section out silently (US-009).
- A failed read of the settings keeps the last state on the page. When the first read fails there is none: the section shows `ErrorState` with its retry, and never that Telegram is not set up (US-011).

### Integration

Applies to: US-003, US-004, US-005, US-006, US-007, US-008, US-009, US-011, US-012.

Symbols this feature changes. The baselines only locate the code:

- **`NotificationWriter`**. Baseline: eight constructor parameters. Target: a ninth and last one, `TelegramDeliveryService` (US-006).
- **`NotificationPreferencesService`**. Baseline: in-app and e-mail. Target: also Telegram, with a last constructor parameter, `TelegramConnections`, a small service of `TelegramCoreModule` that answers `connectedUserIds` and an empty set without a configured token (US-005).
- **`NotificationsModule`**. Target: also exports `NotificationPreferencesService` (US-007).
- **`HomeModule`**. Baseline: exports nothing. Target: exports `HomeService` (US-009).
- **`GlobalStubsModule`** of the module specs. Target: also stubs of `TelegramConnections` (US-005) and `TelegramDeliveryService` (US-006).
- **`IMPLICIT_KEYS`** and **`NEW_KEY_SCOPES`** in `permissions/catalog.ts`. Target: also the two user keys of US-003 in both, with the scope `any`; `system.telegram.link` (US-004) and `system.telegram.dispatch` (US-007) in the second, with `any`.

Used as they are: `EmailAvailability.webUrl`, `AuditRecorder`, `runAsSystemWriter`, `canonicalTimezone`, `nextFireAfter`, `PermissionService.effectiveKeys`, `useVisiblePolling`, `useConfirm`, `browserTimeZone`, `timeZoneChoices`, `extractApiError`.

## Out of Scope

- Reading anything from Telegram except the code: no commands, no answers to approvals or mission questions, no acknowledging.
- Messages about a single operator finding. Findings reach Telegram through the digest; an offline runner and an expiring credential already have a notification.
- Digest sections for unreleased and undeployed work, reminders, leftovers and the operator's own actions. The slices that add those add their sections.
- A digest by e-mail or in the app, or a digest without a connected chat.
- Telegram texts in Chinese. E-mail is English only as well.
- Keeping the bot's token in the secret store, or changing it without a restart of the API.
- Group chats and channels, and more than one chat per user.
- Quiet hours, and grouping several notifications into one message.
- Formatting, buttons and images in messages.
- Showing sent or failed messages in the web app, and sending a test message by hand.
- CLI commands and assistant tools for the Telegram settings.
- More than one API process, or a second program that reads the same bot's updates. Each koda needs a bot of its own; the guide says so.
- An outside uptime check of koda itself.
- Ending a Telegram connection when a password is reset or all sessions are signed out. *Disconnect* ends it, and a disabled account gets nothing.
- US-003 only: asking for a fresh proof of identity before a chat is connected. The audit log records it.
- US-004 only: catching a code that was sent before a restart of the API and read by nobody. Telegram keeps it, and the first tick after the start reads it.
- US-007 only: exactly-once delivery. A stop between the send and the settling of a row can send a message twice.
- Editing the guides and the changeset file: a person writes them after the run, no story does.

## Stories

Twelve stories, one capability: koda reaches a person on Telegram, at once for what needs them and once a day with a digest. The owner chose one feature over two.

### US-001: Talk to the Telegram Bot API

Workdir: `apps/api`

No dependencies.

Add the configuration, `TelegramClient` with `TelegramError`, and `TelegramCoreModule`.

### US-002: Store links, codes and deliveries

Workdir: `apps/api`

Depends on US-001.

Add the three tables with one migration, and the two repositories in `TelegramCoreModule`.

### US-003: Start and end a connection through the API

Workdir: `apps/api`

Depends on US-002.

Add `TelegramSettingsService`, `TelegramSettingsController`, both permission keys and the refusals in both languages, in a new `telegram.json` of the API's i18n folders. `app.module.ts` imports the new `TelegramModule`. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the routes.

### US-004: Take the code from Telegram

Workdir: `apps/api`

Depends on US-003.

Add `connectChat` and `hasPendingCode` of the settings service, `nextDigestAt`, `TelegramLinkPoller` and the permission key of its writes.

### US-005: Switch Telegram per category

Workdir: `apps/api`

Depends on US-002.

Add the channel, its defaults, `TelegramConnections` and the new fields of the preferences. Run `bun run generate:spec` at the repository root.

### US-006: Queue a message with a notification

Workdir: `apps/api`

Depends on US-005.

Add `TelegramDeliveryService` and call it in `NotificationWriter`.

### US-007: Send queued messages

Workdir: `apps/api`

Depends on US-003, US-006.

Add `TelegramDispatcher` for notification rows, its permission key and its place in the audit allowlist.

### US-008: Choose and keep the digest time

Workdir: `apps/api`

Depends on US-004, US-007.

Add the `PATCH` route and `TelegramDigestScheduler`, called by the dispatcher's tick. The dispatcher does not claim `DIGEST` rows yet; US-009 adds that. The tests of US-007 in `telegram-dispatcher.spec.ts` may change for the new constructor parameter; what they say about notifications stays. Run `bun run generate:spec` at the repository root.

### US-009: Write and send the digest

Workdir: `apps/api`

Depends on US-008.

Add `TelegramDigestBuilder` with a read repository of its own for jobs, missions and findings, and let the dispatcher claim and send `DIGEST` rows. The tests of US-007 in `telegram-dispatcher.spec.ts` may change for the new constructor parameter and for the claim, which now asks for both kinds. `telegram-dispatch.integration.spec.ts` of US-007 may switch the digest of its link off, so that a tick sends the notification only.

### US-010: Pass the token through the compose files

Workdir: `.`

Depends on US-001.

Add `TELEGRAM_BOT_TOKEN: ${TELEGRAM_BOT_TOKEN:-}` to the `api` service of both compose files, next to `SMTP_URL`.

### US-011: Connect a chat on the settings page

Workdir: `apps/web`

Depends on US-004.

Add `TelegramSettings.vue` with its five states, `useTelegramSettings`, the wire types and the texts.

### US-012: Choose what arrives and when

Workdir: `apps/web`

Depends on US-005, US-008, US-011.

Add the settings of a connected chat and the third box of each category.

### Context Files

**US-001**
- `apps/api/src/config/email.config.ts` — a configuration whose errors never echo the value
- `apps/api/src/config/app-config.module.ts` — where a configuration is registered
- `apps/api/src/config/env.validation.ts` — the optional variables
- `apps/api/src/fleet/git-broker/fleet-http-client.ts` — a bounded HTTP client
- `apps/api/src/email/email.module.ts` — the global core module to mirror

**US-002**
- `apps/api/src/email/schedule/email-schedule.repository.ts` — the claim statement to mirror
- `apps/api/src/telegram/telegram-core.module.ts` — created by US-001
- `apps/api/test/integration/email/email-schedule.integration.spec.ts` — such a store against PostgreSQL
- `apps/api/prisma/migrations/20270301090000_operator_findings/migration.sql` — the newest migration

**US-003**
- `apps/api/src/notifications/me-notifications.controller.ts` — routes for users only
- `apps/api/src/telegram/domain/telegram.domain.ts` — created by US-002
- `apps/api/src/telegram/telegram-client.ts` — created by US-001
- `apps/api/src/fleet/schedules/cron-schedule.ts` — `canonicalTimezone`
- `apps/api/src/permissions/catalog.ts` — the implicit keys and the new scopes

**US-004**
- `apps/api/src/fleet/operator/operator.ticker.ts` — a timer with a system writer and an audit entry
- `apps/api/src/telegram/telegram-client.ts` — created by US-001
- `apps/api/src/telegram/domain/telegram.domain.ts` — created by US-002
- `apps/api/src/telegram/telegram-settings.service.ts` — created by US-003, how a code is hashed
- `apps/api/src/fleet/schedules/cron-schedule.ts` — `nextFireAfter`

**US-005**
- `apps/api/src/notifications/notification-preferences.service.ts` — the switches per channel
- `apps/api/src/notifications/notification.types.ts` — channels and defaults
- `apps/api/src/notifications/dto/notification-preferences.dto.ts` — the bodies
- `apps/api/src/common/test-helpers/global-stubs.module.ts` — the stubs of the module specs
- `apps/api/src/telegram/domain/telegram.domain.ts` — created by US-002

**US-006**
- `apps/api/src/notifications/notification-writer.ts` — where the e-mail rows are queued
- `apps/api/src/notifications/notification-writer.spec.ts` — the doubles of the writer
- `apps/api/src/telegram/telegram-core.module.ts` — created by US-001
- `apps/api/src/common/test-helpers/global-stubs.module.ts` — the stubs of the module specs

**US-007**
- `apps/api/src/email/email-dispatcher.ts` — the dispatcher to mirror
- `apps/api/src/email/email-content.builder.ts` — the order of the skip reasons
- `apps/api/src/telegram/telegram-client.ts` — created by US-001
- `apps/api/src/telegram/telegram-delivery.service.ts` — created by US-006
- `apps/api/src/action-context/audit-coverage.allowlist.ts` — the surfaces that only keep books

**US-008**
- `apps/api/src/telegram/telegram-settings.service.ts` — created by US-003
- `apps/api/src/telegram/telegram-dispatcher.ts` — created by US-007
- `apps/api/src/telegram/prisma-telegram-link.repository.ts` — created by US-002
- `apps/api/src/fleet/schedules/cron-schedule.ts` — `nextFireAfter`
- `apps/api/src/fleet/schedules/prisma-schedule.repository.ts` — a guarded move of a next time

**US-009**
- `apps/api/src/home/home.service.ts` — what needs a user
- `apps/api/src/home/home.types.ts` — the shape of its answer
- `apps/api/src/telegram/telegram-dispatcher.ts` — created by US-007
- `apps/api/src/fleet/operator/domain/operator.domain.ts` — the check ids
- `apps/api/src/fleet/common/thread-jobs.ts` — the kind of a chat turn

**US-010**
- `docker-compose.yml` — the `api` service
- `deployments/example/docker-compose.yml` — the example deployment

**US-011**
- `apps/web/pages/settings/notifications.vue` — the page
- `apps/web/composables/useFleetOperator.ts` — reads that drop an outdated answer
- `apps/web/composables/useVisiblePolling.ts` — polling while the tab is visible
- `apps/web/lib/fleet-schedules.ts` — `browserTimeZone`
- `apps/web/tests/pages/notification-settings-page.spec.ts` — the harness of the page

**US-012**
- `apps/web/components/TelegramSettings.vue` — created by US-011
- `apps/web/composables/useTelegramSettings.ts` — created by US-011
- `apps/web/composables/useNotificationPreferences.ts` — the queued writes of the switches
- `apps/web/lib/telegram-types.ts` — created by US-011, the wire types
- `apps/web/tests/pages/notification-settings-page.spec.ts` — the harness of the page

### Creates

**US-001**
- `apps/api/src/config/telegram.config.ts` — the configuration
- `apps/api/src/config/telegram.config.spec.ts` — its tests
- `apps/api/src/telegram/telegram-client.ts` — the client and its error
- `apps/api/src/telegram/telegram-client.spec.ts` — its tests
- `apps/api/src/telegram/telegram-core.module.ts` — the global module

**US-002**
- `apps/api/prisma/migrations/20270301100000_operator_telegram/migration.sql` — the three tables
- `apps/api/src/telegram/domain/telegram.domain.ts` — the records, tokens and interfaces
- `apps/api/src/telegram/prisma-telegram-link.repository.ts` — links and codes
- `apps/api/src/telegram/prisma-telegram-delivery.repository.ts` — deliveries
- `apps/api/test/integration/telegram/telegram-stores.integration.spec.ts` — both against PostgreSQL

**US-003**
- `apps/api/src/telegram/telegram-settings.service.ts` — the settings of a user
- `apps/api/src/telegram/telegram-settings.controller.ts` — the routes
- `apps/api/src/telegram/telegram.module.ts` — the module
- `apps/api/src/telegram/dto/telegram-settings.dto.ts` — the answers and bodies
- `apps/api/src/i18n/en/telegram.json` — the refusals in English
- `apps/api/src/i18n/zh/telegram.json` — the refusals in Chinese
- `apps/api/test/integration/telegram/telegram-settings.integration.spec.ts` — the routes in the started application

**US-004**
- `apps/api/src/telegram/next-digest-at.ts` — the next digest time
- `apps/api/src/telegram/telegram-link.poller.ts` — the poller
- `apps/api/src/telegram/telegram-link.poller.spec.ts` — its tests
- `apps/api/test/integration/telegram/telegram-link.integration.spec.ts` — a code in the started application

**US-005**
- `apps/api/src/telegram/telegram-connections.ts` — who has a chat
- `apps/api/src/telegram/telegram-connections.spec.ts` — its tests

**US-006**
- `apps/api/src/telegram/telegram-delivery.service.ts` — the public face of the deliveries
- `apps/api/test/integration/telegram/telegram-queue.integration.spec.ts` — a notification that queues a message

**US-007**
- `apps/api/src/telegram/telegram-dispatcher.ts` — the dispatcher
- `apps/api/src/telegram/telegram-dispatcher.spec.ts` — its tests
- `apps/api/test/integration/telegram/telegram-dispatch.integration.spec.ts` — a queued row that is sent

**US-008**
- `apps/api/src/telegram/telegram-digest.scheduler.ts` — the due digests
- `apps/api/src/telegram/dto/update-telegram-settings.dto.ts` — the body of the change
- `apps/api/test/integration/telegram/telegram-digest-schedule.integration.spec.ts` — times and rows against PostgreSQL

**US-009**
- `apps/api/src/telegram/telegram-digest.builder.ts` — the text
- `apps/api/src/telegram/telegram-digest.builder.spec.ts` — its tests
- `apps/api/src/telegram/prisma-telegram-digest.repository.ts` — the reads of a digest
- `apps/api/test/integration/telegram/telegram-digest.integration.spec.ts` — the reads against PostgreSQL

**US-011**
- `apps/web/components/TelegramSettings.vue` — the section
- `apps/web/composables/useTelegramSettings.ts` — its calls and state
- `apps/web/lib/telegram-types.ts` — the wire types
- `apps/web/tests/components/telegram-settings.spec.ts` — the section's tests

### Modifies

**US-003**
- `apps/api/src/permissions/catalog.spec.ts` — `IMPLICIT_KEY_LIST` and its `NEW_KEY_SCOPES` are closed lists. Both gain `notification.telegram.read` and `notification.telegram.update`, the second with the scope `any`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of the two new keys.
- `apps/api/src/notifications/notifications-openapi.contract.spec.ts` — its list of a user's notification routes lacks the new ones. It gains the settings route with `delete` and `get`, and the link route with `post`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the three routes. It gains one good and one refused case for each; without a configured token the good case of the `POST` is its 409.

**US-004**
- `apps/api/src/permissions/catalog.spec.ts` — its `NEW_KEY_SCOPES` is a closed list. It gains `system.telegram.link` with the scope `any`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `system.telegram.link`, all `non-role-key`.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its closed list of system writers lacks the poller. The pair of `TelegramLinkPoller` and `system.telegram.link` joins it, and the pinned number of writers goes up by one.

**US-005**
- `apps/api/src/notifications/notification-preferences.service.spec.ts` — it builds the service with five arguments and compares whole views. The service gets its sixth argument, and a view also holds `telegramConnected` and `telegram` per item.
- `apps/api/src/notifications/me-notifications.controller.spec.ts` — it compares whole preference views. They also hold the new fields.
- `apps/api/src/notifications/notification.types.spec.ts` — where it pins the channels, `telegram` joins them.
- `apps/api/test/integration/notifications/notifications-api.integration.spec.ts` — where it compares whole preference views, they also hold the new fields.

**US-006**
- `apps/api/src/notifications/notification-writer.spec.ts` — it builds the writer with eight arguments. The ninth is a double of `TelegramDeliveryService`; what the tests say about e-mail stays as it is.

**US-007**
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — `EXPECTED_UNAUDITED_SURFACES` is a closed list. It gains `writer:TelegramDispatcher`, and the count in the name of its test goes from seven to eight.
- `apps/api/src/permissions/catalog.spec.ts` — its `NEW_KEY_SCOPES` is a closed list. It gains `system.telegram.dispatch` with the scope `any`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `system.telegram.dispatch`, all `non-role-key`.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its closed list of system writers lacks the dispatcher. The pair of `TelegramDispatcher` and `system.telegram.dispatch` joins it, and the pinned number of writers goes up by one.

**US-008**
- `apps/api/src/notifications/notifications-openapi.contract.spec.ts` — US-003 pinned the methods of the settings route. `patch` joins them.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the `PATCH`. It gains one good and one refused case.

**US-010**
- `apps/api/test/integration/email/compose-email-config.integration.spec.ts` — its `supplied` values lack the token. They gain a synthetic `TELEGRAM_BOT_TOKEN`, which is rendered into `api` only and is blank in the minimal case.

**US-011**
- `apps/web/tests/helpers/mount-sfc.ts` — its closed lists of components and auto-imports lack the new ones. They gain `TelegramSettings` and `useTelegramSettings` where such names are listed.
- `apps/web/tests/pages/notification-settings-page.spec.ts` — it mounts the page without the new section. It gains a stub of it.
- `apps/web/tests/pages/notification-settings-touch-target.spec.ts` — it mounts the page without the new section. It gains a stub of it.
- `apps/web/tests/pages/accessible-names.spec.ts` — it mounts the page without the new section. It gains a stub of it.

**US-012**
- `apps/web/tests/composables/useNotificationPreferences.spec.ts` — its views lack the new fields. They gain `telegramConnected` and `telegram` per item.
- `apps/web/tests/pages/notification-settings-page.spec.ts` — its views lack the new fields. They gain `telegramConnected` and `telegram` per item.
- `apps/web/tests/pages/notification-settings-touch-target.spec.ts` — its views lack the new fields, and each row has a third box, which keeps the same touch target.
- `apps/web/tests/pages/accessible-names.spec.ts` — its views lack the new fields, and each row has a third box, whose accessible name holds the category.

### Seams

- US-003 to US-004: a code made by `POST /me/telegram/link` connects the chat that sends it (US-004, criterion 1).
- US-005 to US-006: `NotificationWriter.deliver` asks `telegramAllowedUserIds` before it queues (US-006, criteria 1 and 2).
- US-006 to US-007: a notification delivered by the writer is sent by the dispatcher's tick (US-007, criterion 1).
- US-008 to US-009: a digest that is due is scheduled, built and sent by one tick (US-009, criterion 1).

## Acceptance Criteria

### US-001

1. [unit] `telegramConfig()` with a blank `TELEGRAM_BOT_TOKEN` answers `{ botToken: null }`.
2. [unit] `telegramConfig()` with a malformed token throws an error that names `TELEGRAM_BOT_TOKEN` and does not hold the value.
3. [unit] `telegramConfig()` with a well-formed token and no `WEB_PUBLIC_URL` throws an error that names `WEB_PUBLIC_URL`.
4. [unit] `TelegramClient.sendMessage('42', 'hi')` posts `chat_id` `42`, `text` `hi` and `link_preview_options: { is_disabled: true }`, without a `parse_mode`, to the `sendMessage` method of the bot.
5. [unit] `sendMessage` with 5000 characters in lines of 100 posts at most 4096, made of whole lines and a last line `…`.
6. [unit] `sendMessage` rejects with the failure `refused` on a 403.
7. [unit] `sendMessage` rejects with `refused` on a 400 whose description says `chat not found`, and with `rejected` on another 400.
8. [unit] `sendMessage` rejects with `rate_limited` and `retryAfterSec: 7` on a 429 with `retry_after` 7.
9. [unit] `sendMessage` rejects with `retryAfterSec: 30` on a 429 without a `retry_after`.
10. [unit] `sendMessage` rejects with `unavailable` when `fetch` rejects with an error whose message holds the URL, and neither the message nor the `cause` of the `TelegramError` holds the token.
11. [unit] `updates(5)` calls `getUpdates` with `offset` 5, `timeout` 0 and `allowed_updates` `["message"]`.
12. [unit] `updates` answers an update without a message with its `updateId` and an empty `text`.
13. [unit] `botUsername` calls `getMe` again after a failure, and not again after a success.
14. [unit] `sendMessage` calls `fetch` with `redirect: 'manual'` and rejects with `unavailable` on a 302.
15. [unit] `sendMessage` rejects with `unavailable` when no answer has come after 10 seconds.

### US-002

1. [integration] `takeCode` answers the user and time zone of an unexpired code.
2. [integration] A second `takeCode` with the same hash answers null.
3. [integration] `takeCode` answers null for a code that has expired.
4. [integration] `saveCode` for a user with a code makes the earlier hash answer null in `takeCode`.
5. [integration] `connect` for a user without a link stores `minimalText: false`, `digestEnabled: true` and `digestTime: '08:00'`.
6. [integration] `connect` for a blocked link stores the new chat, clears `blockedAt` and keeps its `digestTime` and `minimalText`, and a null `digestNextAt` when its digest is off.
7. [integration] `connectedUserIds` leaves out a user with a blocked link and one without a link.
8. [integration] `block` with another chat id than the link's answers false and leaves the link unblocked.
9. [integration] `queueNotifications` twice for one notification leaves one `TelegramDelivery` row.
10. [integration] `claimDue` answers a due `PENDING` row as `SENDING` with `attempts` 1, and a second `claimDue` right after answers nothing.
11. [integration] `claimDue` answers a `SENDING` row whose `lockedUntil` has passed.
12. [integration] `claimDue` with the limit 2 over three due rows answers the two with the oldest `dueAt`.
13. [integration] `retryAt` sets a claimed row to `PENDING` with the given `dueAt` and an error of at most 500 characters.
14. [integration] Deleting a notification deletes its `TelegramDelivery` row.
15. [integration] `claimDue(now, 20, ['NOTIFICATION'])` leaves a due `DIGEST` row `PENDING`.

### US-003

1. [integration] `GET /me/telegram` for a user without a chat answers `link: null` and `pendingUntil: null`, with `available: true` when a token is configured and `false` without one.
2. [integration] `POST /me/telegram/link` with a stubbed `botUsername` of `koda_bot` answers 201 with a `url` that starts with `https://t.me/koda_bot?start=` the matching `command` and an `expiresAt` 10 minutes after the call.
3. [integration] After that call `TelegramLinkCode` holds the SHA-256 of the code of the answer, and not the code.
4. [integration] After that call `GET /me/telegram` answers a `pendingUntil` 10 minutes after the call.
5. [integration] `POST /me/telegram/link` leaves one audit entry with the key `notification.telegram.update` and the summary `connect started`.
6. [integration] `POST /me/telegram/link` with the time zone `Mars/Base` answers 400.
7. [integration] `POST /me/telegram/link` without a configured token answers 409.
8. [integration] `POST /me/telegram/link` answers 503 when `botUsername` rejects, and no `TelegramLinkCode` row exists.
9. [integration] `DELETE /me/telegram` for a connected user answers 204, and `GET` then answers `link: null`.
10. [integration] `DELETE /me/telegram` without a link and code answers 204 and leaves no audit entry.
11. [integration] `GET /me/telegram` with an agent's API key answers 403.
12. [integration] The link that `GET /me/telegram` answers has no `chatId`, and `blocked` is false for a connected user and true once `blockedAt` is set.
13. [integration] The sixth `POST /me/telegram/link` within a minute answers 429.

### US-004

1. [integration] After `POST /me/telegram/link`, `TelegramLinkPoller.poll` with a stubbed update `/start <code>` from a private chat makes `GET /me/telegram` answer that chat's name.
2. [integration] That `poll` leaves one audit entry with the key `system.telegram.link` and the summary `connected`.
3. [integration] The new link's `digestNextAt` is the next 08:00 in the time zone of the `POST`.
4. [unit] `poll` without a pending code does not call `updates`.
5. [unit] An update with a right code from a chat of the type `group` does not call `connectChat`.
6. [unit] An update with the text `hello` leads to no `sendMessage`.
7. [unit] When `connectChat` answers false, there is no `sendMessage`.
8. [unit] After updates with the ids 7 and 9 the next `poll` calls `updates(10)`.
9. [unit] When `connectChat` answers true, `sendMessage` is called once with the chat's id and `This chat is connected to koda.`.
10. [unit] When that `sendMessage` rejects, `poll` resolves.
11. [unit] When `updates` rejects, `poll` resolves and logs a warning, and the next `poll` calls `updates` again.
12. [unit] A second `poll` while the first waits for `updates` does not call `updates` again.
13. [unit] `onModuleInit` with a configured token and `sweepEnabled: true` calls `hasPendingCode` after 3 seconds, and without a token it never does.
14. [unit] When `connectChat` rejects for the first of two updates, it is still called for the second, and `poll` resolves.

### US-005

1. [unit] `NotificationPreferencesService.list` for a user without rows answers `telegram: true` for `FLEET_NEEDS_YOU` and `FLEET_HEALTH` and `telegram: false` for the other categories.
2. [unit] `list` answers `telegramConnected: true` for a user in `connectedUserIds`.
3. [unit] `list` answers `telegramConnected: false` for a user who is not in it.
4. [integration] `PUT /me/notification-preferences` with `telegram: false` for `FLEET_HEALTH` is answered by the next `GET`, and `inApp` and `email` of the category stay as they were.
5. [unit] `telegramAllowedUserIds` for `FLEET_HEALTH` leaves out a connected user with a stored `telegram` row that is off.
6. [unit] `telegramAllowedUserIds` for `ASSIGNED` answers, of the connected users, only one with a stored `telegram` row that is on.
7. [unit] The audit entry of a change of `telegram` for `ASSIGNED` has the summary `fields: ASSIGNED.telegram`.
8. [unit] `TelegramConnections.connectedUserIds` without a configured token answers an empty set and does not call the repository.
9. [unit] `telegramAllowedUserIds` for `FLEET_HEALTH` leaves out a user who is not in `connectedUserIds`.

### US-006

1. [integration] `NotificationWriter.deliver` of a `FLEET_NEEDS_YOU` draft for a connected user leaves one `PENDING` `TelegramDelivery` row whose `dueAt` is the notification's `createdAt`.
2. [integration] `deliver` of an `ASSIGNED` draft for that user leaves no `TelegramDelivery` row.
3. [unit] `deliver` for a user who is not connected does not queue a message.
4. [unit] `deliver` calls `queueNotifications` before the transaction ends.
5. [unit] `deliver` rejects when `queueNotifications` rejects, and publishes no live event.
6. [unit] `deliver` of a draft that inserts no row does not queue a message.
7. [unit] `TelegramDeliveryService.queueNotifications` without a configured token does not call the repository.
8. [unit] `deliver` queues a message for a connected user while e-mail is not configured.

### US-007

1. [integration] After `NotificationWriter.deliver` for a connected user, one `TelegramDispatcher.tick` calls `sendMessage` once with the chat's id and the title, the body and the absolute link on three lines, and the row is `SENT`.
2. [integration] A second `tick` does not call `sendMessage` again.
3. [unit] A notification without a body is sent as two lines.
4. [unit] With `minimalText` the text is `koda needs you: 1 notification` and the address of `/notifications`, and does not hold the title.
5. [unit] A row of a read notification is `SKIPPED` with the reason `READ`.
6. [unit] A row of a disabled user whose notification was read is `SKIPPED` with the reason `USER_DISABLED`.
7. [unit] A row of a user whose link was blocked is `SKIPPED` with the reason `NOT_CONNECTED`.
8. [unit] A row whose category was switched off for Telegram since is `SKIPPED` with the reason `CATEGORY_OFF`.
9. [unit] The failure `refused` settles the row as `FAILED` and calls `block` with the user and the chat.
10. [unit] The failure `rate_limited` with 7 seconds on the first of two claimed rows calls `retryAt` for both with 7 seconds after now, and `sendMessage` once.
11. [unit] The failure `unavailable` on the first attempt calls `retryAt` with 2 minutes after now.
12. [unit] The failure `unavailable` on the fifth attempt settles the row as `FAILED`.
13. [unit] When the notification of the first row cannot be read, the second row is still sent.
14. [unit] When `settle` rejects for the first row, the second row is still sent.
15. [unit] `onModuleInit` with a configured token and `sweepEnabled: true` claims rows after 5 seconds and not again while that tick still waits for `sendMessage`; without a token it never claims.

### US-008

1. [integration] `PATCH /me/telegram` with `digestTime: '07:30'` and `timezone: 'Asia/Singapore'` answers both and a `digestNextAt` at the next 23:30 UTC.
2. [integration] `PATCH /me/telegram` with `digestEnabled: false` answers `digestNextAt: null`, and a later one with `true` answers the next `digestTime`.
3. [integration] `PATCH /me/telegram` with `minimalText: true` leaves `digestNextAt` as it was.
4. [integration] `PATCH /me/telegram` with `digestTime: '24:00'` answers 400.
5. [integration] `PATCH /me/telegram` with an unknown time zone answers 400.
6. [integration] `PATCH /me/telegram` without a link answers 404.
7. [integration] A `PATCH` of `timezone` and `digestTime` leaves one audit entry with the summary `fields: digestTime, timezone`.
8. [integration] `scheduleDue(now)` for a link whose `digestNextAt` has passed adds one `DIGEST` row and moves `digestNextAt` to the next time after now.
9. [integration] A second `scheduleDue` with the same `now` adds no row.
10. [integration] The first digest of a link has a `periodStart` 24 hours before now, and the next one starts at the `periodEnd` of the first.
11. [integration] A link whose `digestLastAt` is 10 days old gets one row with a `periodStart` 7 days before now.
12. [integration] `scheduleDue` adds no row for a blocked link.
13. [integration] `scheduleDue` deletes the user's `DIGEST` rows that are older than 30 days.
14. [unit] `nextDigestAt('08:00', 'Europe/Berlin', …)` for 2027-03-27 12:00 UTC answers 2027-03-28 06:00 UTC, the day the clock changes.
15. [unit] `TelegramDispatcher.tick` calls `scheduleDue` before it claims rows.

### US-009

1. [integration] One `TelegramDispatcher.tick` for a link whose `digestNextAt` has passed calls `sendMessage` once with a text that starts with `koda digest, `.
2. [unit] A digest with two approvals, a paused mission and one failed job has the section `Needs you` with the three lines of the design.
3. [unit] The line of a mission without a reason and with two open items ends with `2 open items`.
4. [unit] A digest over nothing holds `Nothing to report.` and the last line, and no section title.
5. [unit] Seven open findings are shown as five lines and `- and 2 more`.
6. [integration] The jobs line counts a completed and a failed job that finished in the period with the sum of `costSpentUsd` and `costCarriedUsd`.
7. [integration] The jobs line leaves out a `THREAD` job, a job of a mission and a job that finished at `periodEnd`.
8. [integration] The jobs line leaves out a job of a deleted project and one of a project where the user does not hold `fleet.job.read`.
9. [integration] A mission with two phase jobs that finished in the period has a line with `2 phases` and `spentUsd` of `costCapUsd`, and none for a user without `fleet.mission.read` in its project.
10. [integration] The `Operator` section counts open findings, errors among them, and findings opened and closed in the period.
11. [unit] A user without `fleet.operator.read` gets no `Operator` section, and the findings are not read.
12. [unit] With `minimalText` the text is `koda digest: 4 need you` and the last line for two approvals, one mission and one job.
13. [unit] The date of the first line is the date of `periodEnd` in the link's time zone.
14. [unit] A `DIGEST` row is `SKIPPED`, without a call of `build`, as `USER_DISABLED` for a disabled user, as `NOT_CONNECTED` for a blocked link and as `DIGEST_OFF` for a digest that was switched off since.
15. [unit] When `HomeService.snapshot` rejects, the row is tried again and `sendMessage` is not called.

### US-010

1. [integration] Each compose file rendered with a `TELEGRAM_BOT_TOKEN` has it in the environment of `api`.
2. [integration] Each compose file rendered with a `TELEGRAM_BOT_TOKEN` has it in the environment of neither `web` nor `postgres`.
3. [integration] Each compose file renders without a `TELEGRAM_BOT_TOKEN`, and the value in `api` is blank.

### US-011

1. [unit] With `available: false` the section shows `notifications.telegram.unavailable` and no button.
2. [unit] Without a link the button *Connect Telegram* posts to `/me/telegram/link` with the time zone of the browser.
3. [unit] After that post the section shows a link with the `url` of the answer, `target="_blank"` and `rel="noopener noreferrer"`, and the `command`.
4. [unit] While it waits, the settings are read again every 3 seconds.
5. [unit] When a read answers a link that is not blocked, the section shows the chat's name and the reads every 3 seconds stop.
6. [unit] When `expiresAt` has passed without a link, the section shows `notifications.telegram.expired` and the button *Connect Telegram*.
7. [unit] *Cancel* hides the link and the command, and the reads every 3 seconds stop.
8. [unit] *Disconnect* asks through `useConfirm`, and sends no `DELETE` when the answer is no.
9. [unit] *Disconnect* sends `DELETE /me/telegram` after a yes and shows the button *Connect Telegram*.
10. [unit] With a blocked link the section shows `notifications.telegram.blocked` and the button *Connect again*.
11. [unit] When the post fails, a toast shows the text of `extractApiError`, and the button stays.
12. [unit] When a read fails while a chat is connected, the section still shows the chat's name.
13. [unit] After *Connect again*, a read that still answers the blocked link does not stop the reads every 3 seconds.
14. [unit] `/settings/notifications` shows the section.
15. [unit] Each key under `notifications.telegram` exists in `en.json` and `zh.json`.

### US-012

1. [unit] Each category row has a *Telegram* box that shows the `telegram` value of the loaded view.
2. [unit] The *Telegram* boxes are disabled while `telegramConnected` is false.
3. [unit] A change of the box of `FLEET_HEALTH` puts `{ items: [{ category: 'FLEET_HEALTH', telegram: false }] }`.
4. [unit] When that write fails, the box goes back and a toast shows the text of `extractApiError`.
5. [unit] The page reads the preferences again when the section emits `connection-changed`.
6. [unit] The section emits `connection-changed` once when a read ends the wait with a connected chat, and once after a disconnect.
7. [unit] A change of the minimal text switch patches `/me/telegram` with `{ minimalText: true }`.
8. [unit] A change of the digest time patches `/me/telegram` with `{ digestTime: '07:30' }`.
9. [unit] A change of the time zone patches `/me/telegram` with `{ timezone: 'Asia/Singapore' }`.
10. [unit] The time and the time zone are disabled while `digestEnabled` is false.
11. [unit] When a patch fails, the control shows the stored value again and a toast shows the text of `extractApiError`.
12. [unit] The accessible name of each *Telegram* box holds the name of its category.
