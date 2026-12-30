# SPEC: Operator findings

UI impact: changes

## Summary

koda checks its fleet once a minute and keeps what it finds. Each condition is one finding that opens, stays open while the condition lasts, and closes by itself. A new admin page, Operator, lists open and closed findings with their evidence, and lets an admin switch each check on or off.

## Motivation

The fleet overview works out its attention list anew for every request and forgets it. Nobody can see that a runner was down for ten minutes last night, how long a condition has been known, or whether koda looked at all. Later parts of the operator (messages, a daily digest, small fixes) need a stored finding to refer to.

## Design

### Background

Applies to: background.

This is the first of seven slices of an always-on operator: rules on a schedule, no model, no cost. It uses the six conditions koda already detects, the attention kinds of `apps/api/src/fleet/dashboard/`: `job_silent`, `job_waiting_approval`, `job_unplaceable`, `runner_unhealthy`, `secret_store_unavailable` and `ci_sync_failed`. One set of rules feeds both sides: the fleet overview stays live and keeps working out its list per request, and the operator stores what the same rules answer. A finding can therefore lag the overview by about a minute.

### Terms

Applies to: US-002, US-003, US-004, US-005, US-008.

- A **check** is one attention kind. Its id is the kind. `OPERATOR_CHECK_IDS` is `ATTENTION_KINDS`.
- A **finding** is one attention item over time. Its `key` is the item's `key`, for example `runner_unhealthy:<runnerId>`. At most one finding with a key is open. When the condition comes back after it closed, a new finding opens.
- The **evidence** is the `AttentionItem` as the check last answered it.

### Asking the dashboard's rules (US-001)

`FleetDashboardService` gains:

```ts
export interface AttentionCheck {
  /** Every attention item of the global scope, as `snapshot` would answer it. */
  items: AttentionItem[];
  /** Kinds whose evidence was cut short or could not be read: an absent item proves nothing. */
  partialKinds: ReadonlySet<AttentionKind>;
}
attentionCheck(now: Date): Promise<AttentionCheck>;
```

`attentionCheck` and `snapshot` share the code that reads the inputs and calls `buildAttention`. `attentionCheck` has no viewer: it passes the empty string as the viewer id, so the thread of one person's workspace is never named. It does not read recent jobs or the counts per state. What `snapshot` answers does not change.

A kind is partial when:

| Kind | Partial when |
|---|---|
| `job_silent`, `job_waiting_approval` | more than `DASHBOARD_LIMITS.activeJobs` active jobs were found |
| `job_unplaceable` | the queued window came back full, with `QUEUED_SCAN_LIMIT` jobs |
| `ci_sync_failed` | the reader answered `CI_FAILED_TARGETS_MAX` targets |
| `secret_store_unavailable` | the health of the secret stores could not be read |

`runner_unhealthy` is never partial.

### Tables (US-002)

One migration, `20270301090000_operator_findings`, adds both tables.

`OperatorCheck`: `id String @id` (the check id), `enabled Boolean @default(true)`, `lastRunAt DateTime?`, `lastOutcome String?` (`ok`, `partial` or `failed`). A check without a row is on and has never run.

`OperatorFinding`: `id` (cuid), `checkId String`, `key String`, `severity String` (`error` or `warning`), `projectId String?` (relation to `Project`, cascade), `evidence Json`, `openedAt DateTime`, `lastSeenAt DateTime`, `closedAt DateTime?`, `closeReason String?` (`cleared` or `check_off`). Indexes: `[checkId, closedAt]`, `[closedAt]`, `[projectId, closedAt]`. `checkId` is not a foreign key.

One open finding per key is held by a partial unique index, which Prisma cannot express. The migration ships it, and `test/helpers/partial-indexes.ts` lists the same statement:

```sql
CREATE UNIQUE INDEX IF NOT EXISTS "OperatorFinding_open_key" ON "OperatorFinding" ("key") WHERE "closedAt" IS NULL
```

### Planning a check (US-002)

New `apps/api/src/fleet/operator/finding-plan.ts`, pure:

```ts
export interface FindingPlan {
  /** Every item of this check: a new finding, or a refresh of the open one with that key. */
  seen: AttentionItem[];
  /** How many of `seen` have no open finding yet. */
  opened: number;
  /** Ids of open findings whose condition is over. Always empty for a partial check. */
  close: string[];
}
export function planFindings(input: {
  checkId: AttentionKind; items: readonly AttentionItem[];
  open: ReadonlyArray<{ id: string; key: string }>; partial: boolean;
}): FindingPlan;
```

Items of other kinds are ignored.

### Storing findings (US-002)

`IOperatorRepository` in `apps/api/src/fleet/operator/domain/operator.domain.ts`, behind the token `OPERATOR_REPOSITORY`, implemented by `PrismaOperatorRepository`. It is a deliberate exception to the rule that a new repository extends `AbstractPrismaRepository`, like `FleetHealthAlertsRepository`, because each method is a filtered write or raw SQL:

```ts
export interface OperatorCheckRecord { id: string; enabled: boolean; lastRunAt: Date | null; lastOutcome: CheckOutcome | null }
export type CheckOutcome = 'ok' | 'partial' | 'failed';
export type CloseReason = 'cleared' | 'check_off';

listChecks(): Promise<OperatorCheckRecord[]>;
/** Creates the row when it is missing, as bookkeeping, locks it until the transaction ends, and answers it. */
lockCheck(id: AttentionKind): Promise<OperatorCheckRecord>;
/** Creates the row when it is missing. */
saveRun(id: AttentionKind, now: Date, outcome: CheckOutcome): Promise<void>;
setEnabled(id: AttentionKind, enabled: boolean): Promise<void>;
findOpen(id: AttentionKind): Promise<Array<{ id: string; key: string }>>;
/** Opens or refreshes one finding per item, in one statement. */
saveSeen(id: AttentionKind, items: readonly AttentionItem[], now: Date): Promise<void>;
/** Closes those of the ids that are still open and answers how many. */
close(ids: readonly string[], now: Date, reason: CloseReason): Promise<number>;
```

`saveSeen` sets `openedAt` and `lastSeenAt` to `now` on a new finding. On an open one it replaces severity, evidence, `projectId` and `lastSeenAt`, and keeps `id` and `openedAt`. The `projectId` is that of the project whose slug is the item's `projectSlug`, and null without a slug.

### A run (US-003)

New `OperatorTicker` in `apps/api/src/fleet/operator/operator.ticker.ts`, with `@SystemWriter('system.operator.check')`. It starts a timer of 60 seconds in `onModuleInit` when `sweepEnabled` is true, and clears it in `onModuleDestroy`, as `FleetHealthDetector` does. Its `poll()` calls `run(new Date())`, and answers at once while an earlier poll is still running. `run` does its work through `runAsSystemWriter`, as `FleetHealthDetector.detect` does.

`run(now: Date): Promise<{ opened: number; closed: number }>`, in this order:

1. When `now` is earlier than the start of the process plus `runnerOfflineSec` seconds it does nothing: every runner looks offline until it syncs again. It compares the `now` it was given, never the clock.
2. It reads the checks. When all six are off it ends here and asks the dashboard nothing.
3. It calls `FleetDashboardService.attentionCheck(now)` once.
4. For each check that is on, in the order of `OPERATOR_CHECK_IDS`, in a transaction of its own: `lockCheck`; when the check is off by now, nothing more; `findOpen`; `planFindings`; `saveSeen`; `close` with `cleared`; `saveRun` with `partial` for a partial kind and `ok` otherwise.

A transaction that opened or closed something records one audit entry with the key `system.operator.check`, the resource type `operator-check`, the check's id as resource id and the summary `opened <n>, closed <m>`. A transaction that opened and closed nothing makes its writes as bookkeeping under the new reason `fleet.operator-check`: the last run of the check, and the refreshed evidence of findings that were already open. Saving the outcome `failed` and creating a check's row, which `lockCheck` does before anyone knows whether an entry follows, are always bookkeeping under that reason.

### Switching a check (US-005)

`OperatorService.setEnabled(id, enabled)` works in one transaction: `lockCheck`, then `setEnabled`, and when the check goes off, `close` of all its open findings with the reason `check_off`. It records one audit entry with the key `fleet.operator.check.update`, the resource type `operator-check`, the check's id and the summary `on` or `off, closed <n>`. When the check already has that value it changes and records nothing; a missing row may still be created. Because a run takes the same lock and reads `enabled` again after it, a run that is under way cannot open a finding of a check that was just switched off.

A switched-off check stops the operator only. The fleet overview goes on showing the condition.

### Routes (US-004, US-005, US-006, US-007)

`FleetOperatorController`, `fleet/operator`, with two new global permission keys. `fleet.operator.read` guards the reads. `fleet.operator.check.update` guards the write, which goes through the approval gate, wired like the runner routes, with the variant `rest:fleet-operator.check.update` in a new `OperatorRouteCommands`. The key is of medium risk: nobody is asked unless an approval policy says so, and the gate never asks a person about their own write.

| Route | Answers |
|---|---|
| `GET /fleet/operator` | `{ generatedAt, checks: OperatorCheckDto[], projects: { id, slug }[] }` |
| `GET /fleet/operator/findings` | a page of `OperatorFindingDto` |
| `PATCH /fleet/operator/checks/:id` with `{ enabled: boolean }` | the `OperatorCheckDto`, or 202 with the pending approval |

- `OperatorCheckDto`: `id`, `enabled`, `lastRunAt`, `lastOutcome`, `openFindings` (a number). Always all six, in the order of `OPERATOR_CHECK_IDS`.
- `generatedAt` is the server's time of the answer.
- `projects` holds each project that has a stored finding, by slug.
- `OperatorFindingDto`: `id`, `checkId`, `severity`, `openedAt`, `lastSeenAt`, `closedAt`, `closeReason` and `item`, an `AttentionItemDto`. The `projectSlug` in `item` is the project's slug of today, not the stored one.
- `PATCH` answers 404 for an id that is not in `OPERATOR_CHECK_IDS`.
- The query of the findings extends `KodaPageQuery` with `state` (`open`, the default, or `closed`) and an optional `projectId`.
- Open findings: errors before warnings, then the oldest `openedAt` first, then by id. Closed ones: the newest `closedAt` first, then by id.
- A finding without a project, such as one about a runner, is in the list and in `openFindings`, and is left out when a `projectId` is asked for.
- Findings of a deleted project are in neither the list, nor `projects`, nor `openFindings`.

### The page (US-006, US-007)

The mock is `.nax/features/operator-findings/mocks/operator.html`. Where the mock and this text differ, this text decides.

`/admin/operator`, titled by `fleet.operator.title`, with two sections: Findings, then Checks.

**Findings.** A choice between open and closed, a project filter with "All projects" first, and the list. A row shows the severity, the subject as a link where `attentionLink` gives one for the global scope, the project's slug, when it opened, and the words of `attentionMessage`: title, summary, details and the number of further reasons. Ages inside the words run up to now for an open finding and stop at `closedAt` for a closed one, both measured from `lastSeenAt`. Now is `serverNow` of the last `generatedAt`, so that the browser's clock is never compared with the server's. A closed row also shows when it closed and why. Newer and older pages are reached with two buttons.

**Checks.** One row per check: its name, one sentence on what it looks at, the number of open findings, when it last ran and how that ended, and a switch. Names and sentences are `fleet.operator.checks.<id>.name` and `.description`; a check this web does not know shows `humanizeCode(id)`. The last run reads `fleet.operator.checks.outcome.ok`, `.partial` or `.failed` with its age, or `fleet.operator.checks.neverRan`; a check that is off shows `fleet.operator.checks.off` before it. Switching off asks first through `useConfirm`, because it closes the check's open findings; the dialog uses `fleet.operator.checks.confirmTitle`, `.confirmBody` and `.confirmAction`, and its body says that the fleet overview still shows the condition. Switching on does not ask. When the write answers a pending approval, which `pendingApproval` of `lib/approval-requests.ts` recognises, a toast shows `fleet.operator.checks.pending` and the switch keeps its old value. When the write fails, a toast shows `extractApiError` of the error and the switch keeps its old value.

New `useFleetOperator()` in `apps/web/composables/useFleetOperator.ts` holds the calls. The page reads both routes when it opens, when a filter or page changes, after a switch, and every 15 seconds while the tab is visible, through `useVisiblePolling`. A read after a filter, a page or a switch starts at once, also while a poll is under way, so it does not go through `runNow`, which skips a run then. An answer that belongs to an earlier filter or page is dropped, and so is one to a read that started before a later read of the same route. A failed refresh keeps the last data and says that it is out of date.

The sidebar's Admin group gets a link to the page after the fleet overview, and the command palette one before model access, both for whoever holds `fleet.operator.read` globally. All use the text `nav.operator`, and so does the page's breadcrumb, whose map in `layouts/default.vue` gains `operator`. The switch is disabled without `fleet.operator.check.update`.

### Removing old findings (US-008)

New `OperatorRetentionProcessor` with `@SystemWriter('system.operator.retention')`, every night at 04:40. It deletes findings that closed more than 30 days ago, through the new repository method `purgeClosed(before: Date): Promise<number>`, and records one audit entry with that key, the resource type `operator-finding`, the resource id `all` and the summary `purged <n> closed findings` when it deleted any. Open findings are kept however old they are.

### Failure Handling

Applies to: US-003, US-006, US-007, US-008.

- When `attentionCheck` throws, the run opens and closes nothing, saves the outcome `failed` for every check that is on, and logs the error (US-003).
- When the transaction of one check throws, it is rolled back, that check gets the outcome `failed`, the error is logged, and the other checks go on (US-003).
- A 403 from a read shows the page's admin-only note and stops the polling (US-006).
- When switching a check fails, a toast says why and the switch stays as it was (US-007).
- A failed nightly removal is logged, and the next night tries again (US-008).

### Integration

Applies to: US-001, US-002, US-003, US-004, US-005, US-008.

Symbols this feature changes. The baselines only locate the code:

- **`FleetDashboardService`**. Baseline: `snapshot` alone. Target: also `attentionCheck`; the constructor stays as it is (US-001).
- **`DashboardModule`**. Baseline: exports nothing. Target: exports `FleetDashboardService` (US-003).
- **`FleetModule`**. Target: imports the new `OperatorModule` (US-003).
- **`BOOKKEEPING_REASONS`**. Target: also `fleet.operator-check` (US-002).
- **`NEW_KEY_SCOPES`** in `permissions/catalog.ts`. Target: also `system.operator.check` with `any` (US-003), `fleet.operator.read` with `global` (US-004), `fleet.operator.check.update` with `global` (US-005), and `system.operator.retention` with `any` (US-008).

Used as they are: `buildAttention`, `AttentionItemDto`, `runAsSystemWriter`, `bookkeeping`, `AuditRecorder`, `ApprovalRouteGate`, `routeCommand`, `parseQuery`, `toPageResult`, `attentionMessage`, `attentionLink`, `severityOf`, `pendingApproval`, `humanizeCode`, `serverNow`, `useVisiblePolling`, `useConfirm`.

## Out of Scope

- Messages of any kind about a finding: Telegram, a digest, e-mail or an in-app notification. A later slice adds them.
- Actions by the operator, such as a rerun, a restart or a cancel, and a log of actions.
- New kinds of checks: heartbeats, reminders, leftovers, CI timeouts, unreleased or undeployed work.
- Changing or replacing `FleetHealthAlert`, `FleetHealthDetector` and their notifications. They go on beside the findings.
- Changing what the fleet overview, a project's overview or the home page shows, or making them read stored findings.
- An Operator page inside a project. Project members keep the attention list of their project's fleet overview.
- Thresholds or intervals that can be set on the page. The checks use the thresholds of the fleet configuration.
- Closing, acknowledging or commenting on a finding by hand.
- A live update of the page through server-sent events. It polls.
- CLI commands and assistant tools for the operator.
- US-001 only: marking `runner_unhealthy` partial for a runner whose capabilities cannot be read. The overview shows no condition for it either.
- US-003 only: closing findings of a partial check whose condition is over. They close with the first run that is not partial.
- US-003 only: running the checks in more than one API process at a time. koda runs one API process; the row lock keeps the data right if there are two.
- A rate limit on the operator's routes. They need a global admin key, like the other admin routes.
- Editing the guides and the changeset file: a person writes them after the run, no story does.

## Stories

Eight stories, one capability: koda remembers what its checks find, and an admin can see it and switch the checks.

### US-001: Let the operator ask the dashboard's rules

Workdir: `apps/api`

No dependencies.

Add `attentionCheck` to `FleetDashboardService`, sharing the reads with `snapshot`.

### US-002: Store and plan findings

Workdir: `apps/api`

No dependencies.

Add the two tables with one migration, the partial index, `planFindings`, the repository and the bookkeeping reason.

### US-003: Run the checks every minute

Workdir: `apps/api`

Depends on US-001, US-002.

Add `OperatorTicker`, `OperatorModule` and the permission key of the run.

### US-004: Read findings and checks through the API

Workdir: `apps/api`

Depends on US-003.

Add `OperatorService` with its reads, the list reads of the repository, the controller with the two `GET` routes and the permission key `fleet.operator.read`. Run `bun run generate:spec` at the repository root, so that `openapi.json` holds the routes.

### US-005: Switch a check through the API

Workdir: `apps/api`

Depends on US-004.

Add `OperatorService.setEnabled`, the `PATCH` route with its route command, and the permission key `fleet.operator.check.update`. Run `bun run generate:spec` at the repository root.

### US-006: The Operator page with its findings

Workdir: `apps/web`

Depends on US-004.

Add the page with the Findings section, `useFleetOperator` with its two reads, the wire types, the links in the sidebar and the command palette, and the texts in both languages.

### US-007: The checks on the Operator page

Workdir: `apps/web`

Depends on US-005, US-006.

Add the Checks section with its switches, the write in `useFleetOperator`, and the texts in both languages. The page's tests from US-006 may change where they mount the page without the new list.

### US-008: Remove old findings

Workdir: `apps/api`

Depends on US-003.

Add the nightly removal, provided by `OperatorModule`, and its permission key.

### Context Files

**US-001**
- `apps/api/src/fleet/dashboard/dashboard.service.ts` — `snapshot` and its private reads
- `apps/api/src/fleet/dashboard/attention-rules.ts` — `buildAttention`
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — `DASHBOARD_LIMITS`, `AttentionItem` and `AttentionKind`
- `apps/api/src/fleet/dashboard/dashboard.service.spec.ts` — the doubles for the service
- `apps/api/src/fleet/common/readable-thread.ts` — what an empty viewer id hides

**US-002**
- `apps/api/src/notifications/fleet/fleet-health-plan.ts` — a pure plan of what opens and closes
- `apps/api/src/notifications/fleet/fleet-health-alerts.repository.ts` — raw SQL over a partial unique index
- `apps/api/prisma/migrations/20261009120000_fleet_health_alerts/migration.sql` — a migration that ships such an index
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — `AttentionItem` and `ATTENTION_KINDS`
- `apps/api/src/action-context/audit-coverage.reasons.ts` — where the new reason goes

**US-003**
- `apps/api/src/notifications/fleet/fleet-health.detector.ts` — the timer, the grace after a start and the audit entry to mirror
- `apps/api/src/fleet/operator/domain/operator.domain.ts` — created by US-002
- `apps/api/src/fleet/operator/finding-plan.ts` — created by US-002
- `apps/api/src/fleet/dashboard/dashboard.module.ts` — gains the export
- `apps/api/test/integration/notifications/fleet-health-notifications.integration.spec.ts` — a detector against PostgreSQL

**US-004**
- `apps/api/src/fleet/runners/runners.controller.ts` — a paged read for global admins
- `apps/api/src/fleet/dashboard/dto/fleet-dashboard.dto.ts` — `AttentionItemDto`
- `apps/api/src/common/dto/koda-page.query.ts` — `KodaPageQuery`, `parseQuery` and `toPageResult`
- `apps/api/src/fleet/operator/prisma-operator.repository.ts` — created by US-002, gains the list reads

**US-005**
- `apps/api/src/fleet/runners/runners.controller.ts` — a gated write
- `apps/api/src/fleet/runners/runner-route.commands.ts` — `routeCommand`
- `apps/api/src/fleet/operator/operator.service.ts` — created by US-004
- `apps/api/src/fleet/operator/fleet-operator.controller.ts` — created by US-004
- `apps/api/src/fleet/operator/domain/operator.domain.ts` — created by US-002

**US-006**
- `apps/web/components/fleet/dashboard/AttentionList.vue` — a row with the words of an item
- `apps/web/lib/fleet-dashboard.ts` — `attentionMessage`, `attentionLink` and `severityOf`
- `apps/api/src/fleet/operator/dto/fleet-operator.dto.ts` — created by US-004, the answers the wire types mirror
- `apps/web/components/CommandPalette.vue` — the commands and their permission gates
- `apps/web/tests/pages/fleet-dashboard-pages.spec.ts` — the harness for such a page

**US-007**
- `apps/web/pages/admin/operator.vue` — created by US-006
- `apps/web/composables/useFleetOperator.ts` — created by US-006
- `apps/web/composables/useFleetMissions.ts` — a write that can answer a pending approval
- `apps/web/tests/pages/admin-operator.spec.ts` — created by US-006
- `apps/web/lib/fleet-operator-types.ts` — created by US-006

**US-008**
- `apps/api/src/notifications/notification-retention.processor.ts` — the nightly removal to mirror
- `apps/api/src/fleet/operator/prisma-operator.repository.ts` — created by US-002
- `apps/api/src/fleet/operator/operator.module.ts` — created by US-003

### Creates

**US-002**
- `apps/api/prisma/migrations/20270301090000_operator_findings/migration.sql` — both tables and the partial index
- `apps/api/src/fleet/operator/domain/operator.domain.ts` — the records, the token and the interface
- `apps/api/src/fleet/operator/finding-plan.ts` — the plan
- `apps/api/src/fleet/operator/finding-plan.spec.ts` — its tests
- `apps/api/src/fleet/operator/prisma-operator.repository.ts` — the rows
- `apps/api/test/integration/fleet/operator/operator-repository.integration.spec.ts` — the rows against PostgreSQL

**US-003**
- `apps/api/src/fleet/operator/operator.ticker.ts` — the run
- `apps/api/src/fleet/operator/operator.ticker.spec.ts` — its tests
- `apps/api/src/fleet/operator/operator.module.ts` — the module
- `apps/api/test/integration/fleet/operator/operator-run.integration.spec.ts` — a run in the started application

**US-004**
- `apps/api/src/fleet/operator/operator.service.ts` — the reads
- `apps/api/src/fleet/operator/fleet-operator.controller.ts` — the routes
- `apps/api/src/fleet/operator/dto/fleet-operator.dto.ts` — the answers
- `apps/api/src/fleet/operator/dto/list-findings.query.ts` — the query
- `apps/api/test/integration/fleet/operator/operator-reads.integration.spec.ts` — the reads against PostgreSQL

**US-005**
- `apps/api/src/fleet/operator/operator-route.commands.ts` — the gated write
- `apps/api/src/fleet/operator/dto/update-operator-check.dto.ts` — the body
- `apps/api/test/integration/fleet/operator/operator-switch.integration.spec.ts` — the switch against PostgreSQL

**US-006**
- `apps/web/pages/admin/operator.vue` — the page
- `apps/web/composables/useFleetOperator.ts` — the calls
- `apps/web/lib/fleet-operator-types.ts` — the wire types
- `apps/web/components/fleet/operator/FindingList.vue` — the findings
- `apps/web/tests/pages/admin-operator.spec.ts` — the page's tests
- `apps/web/tests/components/fleet-operator-finding-list.spec.ts` — the list's tests
- `apps/web/tests/components/command-palette-operator.spec.ts` — the palette's link

**US-007**
- `apps/web/components/fleet/operator/CheckList.vue` — the checks
- `apps/web/tests/pages/admin-operator-checks.spec.ts` — switching on the page
- `apps/web/tests/components/fleet-operator-check-list.spec.ts` — the list's tests

**US-008**
- `apps/api/src/fleet/operator/operator-retention.processor.ts` — the removal
- `apps/api/src/fleet/operator/operator-retention.processor.spec.ts` — its tests

### Modifies

**US-002**
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — `EXPECTED_REASON_IDS` is a closed list. It gains `fleet.operator-check`.
- `apps/api/test/helpers/partial-indexes.ts` — its list of partial indexes is replayed on the test database and lacks `OperatorFinding_open_key`. It gains the statement of the design, letter for letter as in the migration.

**US-003**
- `apps/api/src/permissions/role-matrix.spec.ts` — it pins the number of permission keys in a row of the matrix. The number goes up by one for this story's new key.
- `apps/api/src/permissions/catalog.spec.ts` — its `NEW_KEY_SCOPES` is a closed list. It gains `system.operator.check` with the scope `any`.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its closed list of system writers lacks the ticker. The pair of `OperatorTicker` and `system.operator.check` joins it, and the pinned number of writers goes up by one.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `system.operator.check`, all `non-role-key`.

**US-004**
- `apps/api/src/permissions/role-matrix.spec.ts` — it pins the number of permission keys in a row of the matrix. The number goes up by one for this story's new key.
- `apps/api/src/permissions/catalog.spec.ts` — its `NEW_KEY_SCOPES` is a closed list. It gains `fleet.operator.read` with the scope `global`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `fleet.operator.read`.
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — its list of global fleet admin routes lacks the two reads. It gains them with their key.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the two reads. It gains one good and one refused case for each.

**US-005**
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it pins the number of gated routes. The number goes up by one for the new write.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — its closed list of gated operations lacks the new write, and its number is pinned. The list gains the `patch` of the check route, and the number goes up by one.
- `apps/api/src/permissions/role-matrix.spec.ts` — it pins the number of permission keys in a row of the matrix. The number goes up by one for this story's new key.
- `apps/api/src/permissions/catalog.spec.ts` — its `NEW_KEY_SCOPES` is a closed list. It gains `fleet.operator.check.update` with the scope `global`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `fleet.operator.check.update`.
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — its list of global fleet admin routes lacks the write. It gains it with its key.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the write. It gains one good and one refused case.

**US-006**
- `apps/web/tests/helpers/permission-nav.ts` — `ADMIN_NAV_KEYS` and `adminNavFlags` mirror the sidebar's links. Both gain the operator's, `fleet.operator.read` and `canReadOperator`.
- `apps/web/tests/helpers/mount-sfc.ts` — its closed map of fleet components lacks the new list. It gains `FleetOperatorFindingList`, and the closed list `NUXT_AUTO_IMPORTS` gains `useFleetOperator`.
- `apps/web/tests/layouts/default-permission-nav.spec.ts` — it pins which sidebar link follows which key. It gains the operator page's link with the key `fleet.operator.read`.

**US-007**
- `apps/web/tests/helpers/mount-sfc.ts` — its closed map of fleet components lacks the new list. It gains `FleetOperatorCheckList`.

**US-008**
- `apps/api/src/permissions/role-matrix.spec.ts` — it pins the number of permission keys in a row of the matrix. The number goes up by one for this story's new key.
- `apps/api/src/permissions/catalog.spec.ts` — its `NEW_KEY_SCOPES` is a closed list. It gains `system.operator.retention` with the scope `any`.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its closed list of system writers lacks the processor. The pair of `OperatorRetentionProcessor` and `system.operator.retention` joins it, and the pinned number of writers goes up by one.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `system.operator.retention`, all `non-role-key`.

### Seams

- US-001 to US-003: `OperatorTicker.poll` calls `FleetDashboardService.attentionCheck`.
- US-002 to US-003: a run stores what `planFindings` answers through `IOperatorRepository`.
- US-002 to US-005: `PATCH /fleet/operator/checks/:id` and a run take the same `lockCheck`.
- US-004 to US-006: `GET /fleet/operator` and `GET /fleet/operator/findings` feed the Findings section.
- US-005 to US-007: the switch sends `PATCH /fleet/operator/checks/:id`.

## Acceptance Criteria

### US-001

1. [unit] `FleetDashboardService.attentionCheck` answers the same `items` as the `attention` of a global `snapshot` over the same reads, for a silent job and an offline runner.
2. [unit] `attentionCheck` calls `findActiveJobs` with the global scope and the empty string as viewer id.
3. [unit] `attentionCheck` calls neither `findRecentJobs` nor `countActiveByState`.
4. [unit] With 201 active jobs, `partialKinds` holds exactly `job_silent` and `job_waiting_approval`.
5. [unit] With 200 active jobs, `partialKinds` is empty.
6. [unit] With 50 queued jobs, `partialKinds` holds exactly `job_unplaceable`.
7. [unit] With 200 failing CI targets, `partialKinds` holds exactly `ci_sync_failed`.
8. [unit] When `healthSnapshot` rejects, `attentionCheck` resolves and `partialKinds` holds exactly `secret_store_unavailable`.
9. [unit] When `findRunners` rejects, `attentionCheck` rejects with that error.

### US-002

1. [unit] `planFindings` for two items of the check, one with an open finding of the same key, answers both in `seen` and `opened: 1`.
2. [unit] `planFindings` answers in `close` the id of an open finding whose key no item has.
3. [unit] `planFindings` with `partial: true` answers an empty `close` for that same input.
4. [unit] `planFindings` leaves items of another kind out of `seen`.
5. [integration] `saveSeen` for a new key stores a finding with `openedAt` and `lastSeenAt` at `now`, a null `closedAt` and the item as `evidence`.
6. [integration] A second `saveSeen` with that key, a later time and another severity keeps the finding's `id` and `openedAt`, and replaces `severity`, `evidence` and `lastSeenAt`.
7. [integration] `saveSeen` for a key whose finding is closed opens a second finding with a new id.
8. [integration] `saveSeen` stores the id of the project with the item's `projectSlug` as `projectId`, and null for an item without a slug.
9. [integration] `close` sets `closedAt` and `closeReason` and answers 1 for one open and one already closed id, whose `closedAt` stays as it was.
10. [integration] Inserting a second open `OperatorFinding` with the same `key` is refused by the database.
11. [integration] `lockCheck` for a check without a row answers it as enabled, with a null `lastRunAt`, and a row exists afterwards.
12. [integration] `lockCheck` in a second transaction waits until the first transaction that locked the same check has ended.
13. [integration] `saveRun` for a check without a row stores its `lastRunAt` and `lastOutcome`, with `enabled` true.

### US-003

1. [integration] `OperatorTicker.run(now)` in the started application, with `now` ten minutes after the start and an enabled runner whose `lastSeenAt` is the start, opens a finding with the key `runner_unhealthy:<runnerId>`.
2. [integration] The next `run`, a minute later and with the runner's `lastSeenAt` set to ten seconds before its `now`, closes the finding with the reason `cleared`.
3. [integration] A run that opens one finding leaves one audit entry with the key `system.operator.check`, the check's id as resource id and the summary `opened 1, closed 0`.
4. [integration] A `run` that only refreshes open findings leaves no audit entry and does not fail the audit coverage check.
5. [unit] `run` with a `now` one second before the start plus `runnerOfflineSec` calls neither `attentionCheck` nor `lockCheck`.
6. [unit] `run` with all six checks off does not call `attentionCheck`.
7. [unit] A check that `lockCheck` answers as off gets neither `saveSeen` nor `saveRun`.
8. [unit] A kind in `partialKinds` is saved with the outcome `partial` and closes no finding.
9. [unit] A run without trouble saves the outcome `ok` for each check that is on.
10. [unit] When `attentionCheck` rejects, `run` resolves with `{ opened: 0, closed: 0 }` and saves the outcome `failed` for each check that is on.
11. [unit] When `saveSeen` rejects for one check, that check is saved with the outcome `failed` and the checks after it are still run.
12. [unit] A second `poll` while the first waits for `attentionCheck` does not call `attentionCheck` again.
13. [unit] `onModuleInit` with `sweepEnabled: true` and `runnerOfflineSec: 30` calls `attentionCheck` once after 60 seconds.
14. [unit] `onModuleInit` with `sweepEnabled: false` never calls `attentionCheck`.

### US-004

1. [integration] `GET /fleet/operator` on an empty database answers a `generatedAt` and six checks in the order of `OPERATOR_CHECK_IDS`, each with `enabled: true`, `lastRunAt: null` and `openFindings: 0`.
2. [integration] `GET /fleet/operator` counts one open and one closed finding of a check as `openFindings: 1`.
3. [integration] `GET /fleet/operator` answers in `projects` only the projects that have a stored finding, by slug.
4. [integration] `GET /fleet/operator/findings` answers open findings only.
5. [integration] `GET /fleet/operator/findings` answers an error before an older warning, and of two errors the older one first.
6. [integration] `GET /fleet/operator/findings?state=closed` answers closed findings only, the one that closed last first.
7. [integration] `GET /fleet/operator/findings?projectId=<id>` answers only the findings of that project.
8. [integration] A finding whose project got a new slug since is answered with the new slug as `item.projectSlug`.
9. [integration] An open finding of a deleted project is missing from `GET /fleet/operator/findings`.
10. [integration] A deleted project with an open finding is missing from `projects`, and its finding from `openFindings`, in `GET /fleet/operator`.
11. [integration] `GET /fleet/operator/findings?state=other` answers 400.
12. [integration] An open finding with a null `projectId` is answered by `GET /fleet/operator/findings` with a null `item.projectSlug` and counted in `openFindings`, and `?projectId=<id>` leaves it out.
13. [integration] A project admin without a global role gets 403 from `GET /fleet/operator` and from `GET /fleet/operator/findings`.

### US-005

1. [integration] `PATCH /fleet/operator/checks/job_silent` with `{ "enabled": false }` answers `enabled: false` and `openFindings: 0`.
2. [integration] That request closes the check's open findings with the reason `check_off`.
3. [integration] That request leaves the open findings of another check open.
4. [integration] That request leaves one audit entry with the key `fleet.operator.check.update` and the summary `off, closed 1`.
5. [integration] Repeating that request leaves no second audit entry.
6. [integration] After that request, `OperatorTicker.run(now)`, with `now` ten minutes after the start, opens no finding of `job_silent` for a running job without a heartbeat for ten minutes on a runner seen ten seconds before `now`.
7. [integration] After `{ "enabled": true }`, a run over the same job, runner and `now` opens a finding of `job_silent`.
8. [integration] `PATCH /fleet/operator/checks/no_such_check` answers 404.
9. [integration] `PATCH /fleet/operator/checks/job_silent` with `{}` answers 400.
10. [integration] A project admin without a global role gets 403 from `PATCH /fleet/operator/checks/job_silent`.
11. [integration] With an approval policy that asks a person for `fleet.operator.check.update`, the `PATCH` of an agent that holds the key globally answers 202, and `GET /fleet/operator` still shows the check as on.
12. [integration] `PATCH /fleet/operator/checks/job_silent` with `{ "enabled": true }` for a check without a row answers 200 with `enabled: true` and leaves no audit entry.

### US-006

1. [unit] The page at `/admin/operator` shows an open `runner_unhealthy` finding with its severity, the text of its condition and when it opened, and a finding of a project with the project's slug.
2. [unit] That finding's subject is a link to `/admin/fleet/runners` with the runner's name.
3. [unit] A closed finding shows the text of its close reason and when it closed.
4. [unit] The silent time in the words of a closed `job_silent` finding is measured up to `closedAt`.
5. [unit] Choosing closed asks `GET /fleet/operator/findings` with `state=closed` and `current=1`.
6. [unit] Choosing a project asks for its `projectId`, and "All projects" asks without one.
7. [unit] An answer for the open list that arrives after closed was chosen does not replace the closed list.
8. [unit] The page shows the text of `fleet.operator.findings.emptyOpen` for an empty open list, and of `emptyClosed` for an empty closed one.
9. [unit] The button to older findings asks for the next page, and is disabled when `hasNext` is false.
10. [unit] A 403 from `GET /fleet/operator/findings` shows `fleet.common.adminOnly` and stops the polling.
11. [unit] A failed refresh keeps the shown findings and shows the text of `fleet.operator.stale`.
12. [unit] The sidebar links to `/admin/operator` for a caller with `fleet.operator.read`, and not for one without it.
13. [unit] The command palette offers `/admin/operator` to a caller with `fleet.operator.read`, and not to one without it.
14. [unit] The layout shows the text of `nav.operator` as the last breadcrumb on `/admin/operator`.
15. [unit] With a `generatedAt` ten minutes after `lastSeenAt` and a browser clock one hour ahead, the silent time of an open `job_silent` finding reads as its `silentSec` plus ten minutes.

### US-007

1. [unit] `CheckList.vue` shows a check's name, its number of open findings, and the text of its last outcome with its age, after the text of `fleet.operator.checks.off` when the check is off.
2. [unit] A check whose `lastRunAt` is null shows the text of `fleet.operator.checks.neverRan`.
3. [unit] A check with an id that has no text shows `humanizeCode` of that id.
4. [unit] Both locale files have a name and a description for each of the six attention kinds under `fleet.operator.checks`.
5. [unit] Switching a check off on the page sends `PATCH /fleet/operator/checks/:id` with `{ enabled: false }` after `useConfirm` answered true.
6. [unit] When `useConfirm` answers false, no `PATCH` is sent and the switch stays on.
7. [unit] Switching a check on sends `{ enabled: true }` without calling `useConfirm`.
8. [unit] After a switch the page asks `GET /fleet/operator` and `GET /fleet/operator/findings` again, also while a poll is still waiting for its answer.
9. [unit] When the `PATCH` answers a pending approval, a toast shows the text of `fleet.operator.checks.pending` and the switch stays as it was.
10. [unit] When the `PATCH` fails, a toast shows `extractApiError` of the error and the switch stays as it was.
11. [unit] Without `fleet.operator.check.update` the switches are disabled.
12. [unit] An answer to a poll of `GET /fleet/operator` that started before a switch and arrives after the read that follows it does not change the shown switch.

### US-008

1. [integration] `OperatorRetentionProcessor.purge` deletes a finding that closed 31 days ago and keeps one that closed 29 days ago.
2. [integration] `purge` keeps an open finding whose `openedAt` is 90 days ago.
3. [integration] A `purge` that deleted two findings leaves one audit entry with the key `system.operator.retention` and the summary `purged 2 closed findings`.
4. [unit] A `purge` that deletes nothing records no audit entry.
5. [unit] When `purgeClosed` rejects, `scheduledPurge` resolves and logs an error.
