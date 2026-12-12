# SPEC: Repo issue import (fold the per-project VCS Integration into each repository)

Closes: #607

## Summary

The third of three features split out of #607 (Round 4 UI/UX audit rows R4-1 and R4-2, owner rulings 2026-12-11).
`project-repositories` (#616) added the Repositories page and `project-setup-wizard` (#617) the wizard; this
feature removes the second, unrelated repo record a project carries:

1. **Repo-bound import records.** `VcsConnection` (the per-project PAT record that imports issues and PR status)
   gains a nullable unique `fleetRepoId`. A record with a `fleetRepoId` is **repo-bound**: it imports that
   `FleetRepo`'s issues with the repo's own credential and has no token of its own. Many repos of one project may
   import at once. A record without one is a **legacy** record: at most one per project, still holding its PAT.
2. **One credential resolver.** `VcsCredentialResolver.providerFor(connection, purpose)` is the only way any VCS
   code gets a forge client. Repo-bound GitHub records use a koda GitHub App installation token (a new
   `issues: read` grant for reads, the existing write grant for writes); repo-bound GitLab records use the repo's
   stored GitLab read or write token and its own API base; legacy records keep decrypting their PAT.
3. **Migration.** Each existing record is bound to the project's `FleetRepo` with the same provider, owner and
   name, and loses its token and webhook secret; a record with no matching repo stays legacy.
4. **Per-repo routes and switch.** `GET /projects/:slug/vcs/repo-imports` lists a project's repo-bound records;
   `POST`, `PATCH`, `DELETE /projects/:slug/vcs/repo-imports/:repoId` and `POST …/:repoId/sync` manage and run
   one repo's import, approval-gated with the existing `vcs.connection.*` and `vcs.sync.all` keys. The project
   Repositories page gets an "Import issues" switch, a settings dialog and Sync now per repo.
5. **The PAT form is retired.** Settings → VCS Integration becomes a read-only view of the legacy record with
   Delete and a link to Repositories; `POST` and `PATCH /projects/:slug/vcs` and the CLI `vcs connect` and
   `vcs update` commands are removed.

## Motivation

- A project has two unrelated repo setups (R4-1): `FleetRepo` rows (N per project, registered through the koda
  GitHub App or a GitLab token, what agents clone and push) and one `VcsConnection` (owner and name typed by hand
  plus a personal access token, used only for issue import, PR status and the classic auto-PR). The same repo is
  entered twice with different credentials, and the UI never says which record a feature uses.
- `VcsConnection.projectId` is `@unique`, so a project with two repos can import issues from only one, and only
  through a PAT that koda cannot verify or rotate the way it does App and GitLab repo credentials.
- Fleet PR state already moved off the PAT (`FleetPrStateRefresher` reads PRs through the App or the repo's GitLab
  token), so the PAT is the last credential a project must paste by hand.

## Design

### Owner decisions (2026-12-11)

- Many repos per project may import issues at once (one repo-bound record per `FleetRepo`).
- Every PAT consumer moves to the resolver: issue polling, manual sync, PR sync, the link extractor, the
  connection test, the classic auto-PR on VERIFIED and its PR-link retry.
- Repo-bound records import by **polling and manual sync only**. The inbound webhook
  (`POST /projects/:slug/vcs-webhook`) keeps serving the legacy record only; App `issues` webhook routing is
  deferred.
- Migration auto-binds and drops the token; a record with no matching repo stays legacy, shown read-only with
  Delete only. The PAT create form, `POST`/`PATCH /projects/:slug/vcs` and CLI `vcs connect`/`vcs update` go.
- Classic auto-PR repo choice: the repo named by the ticket's `externalVcsId`, else the project's only record,
  else no PR.
- The per-repo routes reuse the `vcs.connection.create|read|update|delete` and `vcs.sync.all` keys
  (`apps/api/src/permissions/catalog.ts`, project scope) and are approval-gated like the routes they replace.
- Adding `issues: read` to the koda GitHub App and accepting it on each installation is a manual GitHub step
  (Out of Scope); until it is done, a repo-bound GitHub import fails with `app_permissions_insufficient`.

### Terms

- **Repo-bound record**: a `VcsConnection` whose `fleetRepoId` is set.
- **Legacy record**: a `VcsConnection` whose `fleetRepoId` is null.
- **Read purpose / write purpose**: the `purpose` argument of `VcsCredentialResolver.providerFor`. Write is used
  only by the classic auto-PR (`createPrForTicket`) and its retry (`retryPrLink`); every other caller reads.

### Limits and constants

| Name | Value | Where | Meaning |
|:---|:---|:---|:---|
| `REPO_IMPORT_MIN_INTERVAL_MS` | 60000 | `apps/api/src/vcs/dto/repo-import.dto.ts` | `@Min` on `pollingIntervalMs`, as the legacy DTO |
| `REPO_IMPORT_MAX_INTERVAL_MS` | 86400000 | same file | `@Max` on `pollingIntervalMs` (one day; `setInterval` misfires above 2^31-1 ms) |
| default `pollingIntervalMs` | `VCS_CFG.defaultPollingIntervalMs` | `apps/api/src/config/vcs.config.ts` | used when a create omits it, as the legacy create does |
| GitHub read grant | `{ issues: 'read', contents: 'read', pull_requests: 'read', metadata: 'read' }` | `GitHubAppClient.mintIssueReadToken` | read purpose |
| GitHub write grant | `mintInstallationToken`'s existing grant | unchanged | write purpose |

### Schema and migration

`VcsConnection` target shape (`apps/api/prisma/schema.prisma`):

```prisma
model VcsConnection {
  id                String    @id @default(cuid())
  projectId         String                       // no longer @unique
  fleetRepoId       String?   @unique            // new: the repo this record imports for
  provider          String
  repoOwner         String
  repoName          String
  encryptedToken    String?                      // was String: null for a repo-bound record
  // syncMode, allowedAuthors, pollingIntervalMs, webhookSecret, lastSyncedAt, isActive, createdAt, updatedAt unchanged
  project   Project      @relation(fields: [projectId], references: [id], onDelete: Cascade)
  fleetRepo FleetRepo?   @relation(fields: [fleetRepoId], references: [id], onDelete: Cascade)
  syncLogs  VcsSyncLog[]

  @@index([projectId])
}
```

`FleetRepo` gains the back relation `vcsConnection VcsConnection?`. `Project`'s relation field changes from
`vcsConnection VcsConnection?` to `vcsConnections VcsConnection[]` (a one-to-one relation needs a unique
`projectId`); no source file reads `project.vcsConnection`.

Migration `apps/api/prisma/migrations/20270111090000_vcs_connection_repo_binding/migration.sql`, in this order:

1. `DROP INDEX "VcsConnection_projectId_key"`; `CREATE INDEX "VcsConnection_projectId_idx"`.
2. `ALTER COLUMN "encryptedToken" DROP NOT NULL`; add `"fleetRepoId" TEXT`, its unique index
   `"VcsConnection_fleetRepoId_key"` and its foreign key to `"FleetRepo"("id")` `ON DELETE CASCADE`.
3. The binding statement, verbatim the text of `VCS_REPO_BINDING_SQL`
   (`apps/api/src/vcs/vcs-repo-binding.sql.ts`): ONE SQL statement with no `;` inside it (the test helper
   `migrationStatements` in `apps/api/test/helpers/migration-schema.ts` splits a migration on `;`). It binds each legacy record to the `FleetRepo` of the **same
   project** whose `provider` equals the record's (compared lower-cased), whose `owner` and `name` equal
   `repoOwner` and `repoName` case-insensitively when the provider is `github` and exactly when it is `gitlab`;
   when two repos match, the oldest (`createdAt`, then `id`) wins. A bound record gets
   `fleetRepoId = <repo id>`, `encryptedToken = NULL`, `webhookSecret = NULL`, and `syncMode = 'polling'` when it was `'webhook'` (other
   values kept). `repoOwner` and `repoName` are NOT changed: tickets already imported carry
   `externalVcsId` `<repoOwner>/<repoName>#<n>` in the record's casing, and `findExistingTicketByExternalId`
   matches it exactly, so rewriting the casing would re-import every issue as a duplicate. A record with no match is
   not changed. The binding ignores `FleetRepo.host` (see Out of Scope).
4. The partial unique index `CREATE UNIQUE INDEX IF NOT EXISTS "VcsConnection_legacy_project_key" ON
   "VcsConnection" ("projectId") WHERE "fleetRepoId" IS NULL`, also appended to `PARTIAL_UNIQUE_INDEXES`
   (`apps/api/test/helpers/partial-indexes.ts`), which `test/unit/fleet/partial-indexes.spec.ts` already checks
   against the migrations.

The folder name sorts after the latest existing migration `20270110090000_project_mcp_oauth_binding`.

### Credential resolver

New `VcsCredentialResolver` (`apps/api/src/vcs/vcs-credential.resolver.ts`), provided and exported by
`VcsModule`:

```ts
export type VcsCredentialPurpose = 'read' | 'write';

@Injectable()
export class VcsCredentialResolver {
  constructor(
    private readonly github: GitHubAppClient,
    private readonly gitlab: GitLabRepoCredentials,
    @Inject(VCS_CFG) private readonly vcsConfig: IVcsConfig,
  ) {}

  async providerFor(connection: VcsConnectionDomain, purpose: VcsCredentialPurpose): Promise<IVcsProvider> {
    const repo = connection.fleetRepo;
    if (repo == null) return this.legacy(connection);           // null or undefined: decrypt the PAT
    if (repo.provider === 'github') {
      if (repo.githubInstallationId === null) throw new RepoCheckException('app_not_installed');
      const { token } = purpose === 'read'
        ? await this.github.mintIssueReadToken(repo.githubInstallationId, repo.name)
        : await this.github.mintInstallationToken(repo.githubInstallationId, repo.name);
      return providerForConnection({ provider: 'github', repoOwner: repo.owner, repoName: repo.name }, token, this.vcsConfig);
    }
    const access = await this.gitlab.resolve({ id: repo.id, host: repo.host }, purpose);
    return providerForConnection(
      { provider: 'gitlab', repoOwner: repo.owner, repoName: repo.name },
      access.token,
      { gitlabApiUrl: access.target.apiBase },
    );
  }
}
```

`urlsFor(connection): VcsApiUrls` answers `{ gitlabApiUrl: '<repo host without trailing slash>/api/v4' }` for a
repo-bound gitlab record and `this.vcsConfig` otherwise; `VcsLinkExtractorService` passes it to `branchWebUrl`
and `repoWebUrl` so a self-hosted GitLab repo's links name its own host.

`legacy(connection)`: no `vcsConfig.encryptionKey`, or a null `encryptedToken`, rejects
`ValidationAppException({}, 'vcs')` (the existing missing-key error); otherwise
`providerForConnection(connection, decryptToken(connection.encryptedToken, key), this.vcsConfig)`.

**Encryption key.** A repo-bound github record needs no `VCS_CFG.encryptionKey` (the App mints its token). A
legacy record needs it to decrypt its PAT (the resolver's `ValidationAppException`), and a repo-bound gitlab record
needs it because `GitLabRepoCredentials.resolve` decrypts the stored repo token (it rejects
`RepoCheckException('vcs_encryption_key_missing')` first). Every early return or throw on a missing key in the callers is removed: `VcsPollingService.poll`
(`'VCS encryption key not configured'`), `VcsManualSync.encryptionKey()` / `target()`, `createPrForTicket`
(`if (!encryptionKey) return false`) and `retryPrLink` (`requires VCS configuration` when the key is absent).
The `encryptionKey` parameter or field is dropped from `VcsSyncService.fullSync`,
`VcsPrSyncService.syncPrStatus`, `VcsPrSyncService.fetchPrStatuses`, `VcsPrSyncService.applyPrStatuses`,
`PrExtractionTarget` (so `startExtractions` no longer forwards one), `VcsLinkExtractorService.extractLinksFromPr`,
`VcsConnectionService.testConnection` and `prepareTestConnection`, and the `vcs.connection.test` route command stops
reading the key; their callers stop passing it, all in US-004, including the two `extractLinksFromPr` calls in
`TicketTransitionsService` (`ticket-transitions.service.ts:435` and `:562`). `VcsWebhookService` (legacy-only) keeps skipping link extraction
when `VCS_CFG.encryptionKey` is unset, through its existing `if` on the configured key, but no longer passes the
key. A legacy record with no key still fails, through the resolver's `ValidationAppException`.

**Error text.** `VcsPollingService`'s `messageOf(error)` answers `error.reason` for a `RepoCheckException` (whose
`message` is the generic "Repo Check Exception"), so a failed poll's `VcsSyncLog.errorMessage` carries the reason
(`app_permissions_insufficient`, `app_not_installed`, `gitlab_credentials_missing`, ...).

**Module wiring.** `GitBrokerModule` (`apps/api/src/fleet/git-broker/git-broker.module.ts`) imports `VcsModule`
today but none of its providers injects anything `VcsModule` provides (they use the global `VCS_CFG` and
`PrismaService`, and `import type` only from `vcs/`). The import is removed, and `VcsModule` imports
`GitBrokerModule` instead, so the resolver can inject `GitHubAppClient` and `GitLabRepoCredentials` with no
`forwardRef`. `VcsConnectionService.providerFor(connection, purpose)` delegates to the resolver, so modules that
already use `VcsConnectionService` (the ticket state machine) need no new dependency.

**Interim shim (US-001 only).** Making `encryptedToken` nullable breaks every `decryptToken(connection.encryptedToken, …)`
call at compile time. US-001 adds `legacyPatToken(connection: { encryptedToken: string | null }, encryptionKey: string): string`
(`apps/api/src/vcs/legacy-pat-token.ts`), which rejects `ValidationAppException({}, 'vcs')` for a null token and
otherwise returns `decryptToken(...)`, and routes every such call through it. US-004 and US-005 replace the
`vcs/` and ticket-state-machine calls with the resolver; code-intel keeps the shim (see Integration).

### Repo selection for project-scoped callers

| Caller | Today | Target |
|:---|:---|:---|
| `VcsPollingService.poll`, `VcsSyncService.fullSync`, `VcsPrSyncService`, `VcsLinkExtractorService` | given one connection | unchanged lookup; provider from the resolver (read) |
| `VcsManualSync` (project routes `/projects/:slug/vcs/sync*`) | `getFullByProject` | the legacy record only (unchanged routes) |
| `VcsManualSync` per-repo sync (new) | — | the repo-bound record of `repoId` |
| `TicketTransitionsService.createPrForTicket` | `getFullByProject(projectId)` | `VcsConnectionService.findForTicket(projectId, ticket.externalVcsId)`; provider (write) |
| `TicketTransitionsService.retryPrLink` | `getFullByProject(payload.projectId)` | `findForRepo(projectId, payload.repoOwner, payload.repoName)` when the payload names both, else the legacy record; the existing provider/owner/name match check runs unchanged against the chosen record (a repo-bound record carries the repo's canonical names); provider (write) |
| `VcsWebhookController` / `findInboundTarget(slug)` | the project's record | the project's legacy record only |
| `CodeCommitOutboxHandler` (`code_commit`, emitted only by the legacy webhook's push handler) | `findUnique({ projectId })` | the project's legacy record (`fleetRepoId: null`); token through `legacyPatToken` |

`findForTicket(projectId, externalVcsId)`: when `externalVcsId` parses as `<owner>/<name>#<n>` (split at the last
`#`, then at the last `/`; both parts non-empty), the record `findForRepo(projectId, owner, name)` answers, or
null; when `externalVcsId` is null or does not parse (a bare `12` from rows imported before repo-qualified ids),
the project's only active record when it has exactly one, else null. A null answer means
no classic PR (the existing `return false` path, logged at debug).

`findForRepo(projectId, owner, name)`: among the project's active records, the one whose `repoOwner`/`repoName`
match (case-insensitively for `github`, exactly for `gitlab`); a repo-bound match wins over a legacy one; null
when none.

### Per-repo import API

New `VcsRepoImportController` (`apps/api/src/vcs/vcs-repo-import.controller.ts`),
`@Controller('/projects/:slug/vcs/repo-imports')`, guards `ProjectMembershipGuard, RequiresGuard`, and
`VcsRepoImportService` (`apps/api/src/vcs/vcs-repo-import.service.ts`):

| Route | `@Requires` | Gate (`VCS_ROUTE_VARIANTS`) | Answer |
|:---|:---|:---|:---|
| `GET /` | `vcs.connection.read` | none | 200 `RepoImportDto[]`, the project's repo-bound records ordered by `createdAt`, `id` |
| `POST /:repoId` | `vcs.connection.create` | `@ApprovalGated()`, `repoImportCreate: 'rest:vcs.repo-import.create'` | 201 `RepoImportDto` |
| `PATCH /:repoId` | `vcs.connection.update` | `@ApprovalGated()`, `repoImportUpdate: 'rest:vcs.repo-import.update'` | 200 `RepoImportDto` |
| `DELETE /:repoId` | `vcs.connection.delete` | `@ApprovalGated()`, `repoImportDelete: 'rest:vcs.repo-import.delete'` | 204 |
| `POST /:repoId/sync` | `vcs.sync.all` | `@ApprovalGated()`, `repoImportSync: 'rest:vcs.repo-import.sync'` | 200 `SyncResultDto` |

Every gated route runs through `ApprovalRouteGate.run({ key, variant, projectId, input, redeem })` with a command
registered in `VcsRouteCommands.onModuleInit`, exactly as the existing `/vcs` routes; a pending outcome throws
`ApprovalPending` (202). The commands carry no secret, so none uses `redeem`: an approved request executes the
call itself. No route needs the encryption key. `GET /` is not paged: it answers one entry per repo-bound record of the
project, so its size is bounded by the project's repo count.

`RepoImportSettingsDto` (`apps/api/src/vcs/dto/repo-import.dto.ts`), body of both `POST` and `PATCH`; every field is optional, and a `PATCH` changes only the fields it carries:

```ts
syncMode?: 'off' | 'polling';           // @IsIn(['off', 'polling']); default 'polling' on create
pollingIntervalMs?: number;             // @IsInt() @Min(REPO_IMPORT_MIN_INTERVAL_MS) @Max(REPO_IMPORT_MAX_INTERVAL_MS)
allowedAuthors?: string[];              // @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) @MaxLength(100, { each: true });
                                        // stored as JSON, '[]' = everyone
```

`RepoImportDto` (a class with `@ApiProperty` fields, per `.nax/rules/api-controllers.md`):

```ts
{ id: string; fleetRepoId: string; syncMode: 'off' | 'polling'; pollingIntervalMs: number;
  allowedAuthors: string[]; lastSyncedAt: string | null;
  lastSync: { startedAt: string; completedAt: string | null; issuesSynced: number; issuesSkipped: number;
              errorMessage: string | null } | null }   // the record's newest VcsSyncLog by startedAt
```

`POST` creates the record with `projectId` = the project, `fleetRepoId` = `repoId`, `provider` copied from the repo,
`repoOwner` and `repoName` copied from the project's legacy record when that record names the same repo (github:
case-insensitively; gitlab: exactly), else from the repo (so issues already imported under the legacy casing are not
imported again), `encryptedToken: null`, `webhookSecret: null`, `isActive: true`. After the
writing transaction commits, `POST` and `PATCH` call `VcsPollingService.refreshConnectionSchedule(id)` and
`DELETE` calls `unschedulePolling(id)`. `VcsRepoImportService` injects `IVcsRepository`, `VcsPollingService`,
`AuditRecorder` and `AfterCommitService`, and keeps its own private `refreshAfterCommit(connectionId)` with the same
body as `VcsConnectionService.refreshAfterCommit` (that one is private), and `committedEffect` for the unschedule.
Every write is wrapped in `audit.audited(...)` exactly as the legacy writes are: keys `vcs.connection.create`,
`vcs.connection.update`, `vcs.connection.delete`, `resourceType: 'vcs-connection'`, the record id, the project id,
and a summary naming the provider and `owner/name`. `PATCH` writes through `updateVcsConnectionById(id, projectId,
data)` and `DELETE` through the new `deleteVcsConnectionById(id, projectId)`.

**Project scoping.** Every `/:repoId` route resolves the target through
`VcsRepoImportService.requireRepo(projectId, repoId)` (the `FleetRepo` of THIS project via `findProjectRepo`, else
404) and, for `PATCH`, `DELETE` and sync, `requireRecord(projectId, repoId)` (the repo-bound record whose
`fleetRepoId` is `repoId` AND whose `projectId` is the project's, else 404); `POST` also calls
`assertNoRecord(repoId)` (409). The controller calls these before `ApprovalRouteGate.run`, so a refused call opens
no request. A record of another project is never read, written or synced through this project's routes.

**Execution after approval.** The `PATCH`, `DELETE` and sync commands pin the record id the controller read
(`connectionId` in the command input, as the legacy `ConnectionPinned` commands do). When the request executes, the
command re-reads the record by `findVcsConnectionByRepoId(repoId)`; a missing record, one whose id differs from the
pinned id (deleted and recreated), or one of another project answers 404 (`NotFoundAppException({}, 'vcs')`) and
writes nothing. The `POST` command re-checks at execution: a repo no longer in the project answers 404, a record
created meanwhile answers 409 (`ConflictAppException`, `apps/api/src/common/exceptions/conflict-app.exception.ts`).

**Sync.** The `repoImportSync` command's `run` is `VcsManualSync.syncAllForRepo(slug, repoId, connectionId)` (an
immediate import, as `syncAll` is for the legacy route) and its `prepare` is
`VcsManualSync.prepareSyncAllForRepo(slug, repoId, connectionId)` (the deferred import, as `prepareSyncAll`). Both
read the record through the new `VcsConnectionService.getRepoRecord(projectId, repoId, connectionId)` (the pinned
record of that project, else `NotFoundAppException`), so `VcsManualSync` gains no collaborator. `syncAllForRepo`
writes one `VcsSyncLog` (`syncType` `manual`, its counts) and sets the record's `lastSyncedAt`, so Sync now updates
the last sync the Repositories page shows.
`prepareSyncAllForRepo` is the same flow as `prepareSyncAll`
(fetch through the resolver, filter by `allowedAuthors`, deferred isolated import with per-write revalidation),
with the target being the repo-bound record of `repoId`, re-read for revalidation by
`findVcsConnectionByRepoId(repoId, { lock: true })`. Tests stub the forge by overriding `VcsCredentialResolver`
(`providerFor` answers a fake `IVcsProvider` whose `fetchIssues` answers the issues under test).

### Web

- `useRepoImports(projectSlug: () => string)` (`apps/web/composables/useRepoImports.ts`): `imports` ref keyed by
  `fleetRepoId`, `load()` (`GET /projects/:slug/vcs/repo-imports`), `create(repoId, body)`, `update(repoId, body)`
  and `sync(repoId)`, each calling the matching route through `useApi().$api` and `apiPath`. Turning the switch off
  is a `PATCH { syncMode: 'off' }`; the web never calls `DELETE /:repoId`.
- `pages/[project]/repos.vue` gains an **Issue import** column, shown only when the caller holds project
  `vcs.connection.read`. Each row shows a `Switch` (aria-label `vcs.repoImport.switchLabel` with the repo's
  `owner/name`), checked when the repo has a record whose `syncMode` is `polling`; a **Settings** button opening
  `components/fleet/RepoImportDialog.vue` (interval in minutes and a comma-separated author list, validated with
  vee-validate and a zod schema as `.nax/rules/web.md` requires; interval 1 to 1440 minutes). The dialog
  (auto-registered and stubbed as `FleetRepoImportDialog`) takes props `open` (`v-model:open`),
  `record: RepoImport | null` and `repoLabel: string`, calls no API, and emits
  `submit({ pollingIntervalMs, allowedAuthors })` on a valid save; the page calls `create` (no record) or `update`
  (record) of its one `useRepoImports` instance, so the column and the dialog share that state; a **Sync now** button when a record exists and the caller holds `vcs.sync.all`; the **Settings** button only for
  callers holding `vcs.connection.update` (or `vcs.connection.create` when the repo has no record), following
  `.nax/rules/web.md` (gate a control on the key its route requires); turning the switch on calls `create` when the
  repo has no record and `update { syncMode: 'polling' }` when its record is `off`; the record's last sync time
  or `vcs.repoImport.never`; and `lastSync.errorMessage` when set.
- The project dashboard (`pages/[project]/index.vue`) reads `GET /projects/:slug/vcs` once per slug and renders the
  Import issue button and `ImportIssueDialog` only when it answers a legacy record; a 404 (no legacy record), a 403 or
  any failure hides the button.
- Settings → VCS Integration (`components/SettingsVcsCard.vue`) becomes read-only: with no legacy record it says
  `vcs.legacy.none` and links to `/<slug>/repos`; with one it shows provider, `owner/name`, sync mode and last sync,
  the note `vcs.legacy.moved` with the same link, and a **Delete** button for callers holding
  `vcs.connection.delete`.

### Integration

Read-only (verified):

- `GitHubAppClient` (`apps/api/src/fleet/git-broker/github-app-client.ts`):
  `mintInstallationToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }>`
  (grant contents/pull_requests write, metadata/checks/statuses/actions read); private
  `mintScopedToken(installationId: bigint, repoName: string, permissions: Record<string, 'read' | 'write'>)`,
  which maps a 404 to `RepoCheckException('app_not_installed')`, 403/422 to `app_permissions_insufficient`, any
  other non-201 to `provider_error`. `mintReadOnlyToken` (`:106`) is the pattern for a new public wrapper.
- `GitLabRepoCredentials.resolve(repo: { id: string; host?: string }, kind: GitLabTokenKind): Promise<GitLabAccess>`
  (`gitlab-repo-credentials.ts:125`); `GitLabTokenKind = 'read' | 'write'`;
  `GitLabAccess = { token: string; target: { apiBase: string; projectId: number } }`; rejects
  `gitlab_credentials_missing` / `gitlab_token_invalid`. Read tokens carry `read_api` + `read_repository`, write
  tokens `api` + `write_repository` (`fleet-repos.service.ts:208-216`).
- `providerForConnection(target: VcsRepoTarget, token: string, urls?: VcsApiUrls, httpClient?)`
  (`apps/api/src/vcs/provider-for-connection.ts`); `repoWebUrl` derives the GitLab web host from
  `urls.gitlabApiUrl`.
- `decryptToken(ciphertext: string, masterKey: string): string` (`apps/api/src/common/utils/encryption.util.ts`).
- `RepoCheckException(reason)` (`apps/api/src/fleet/git-broker/repo-check.exception.ts`), HTTP 422.
- `ApprovalRouteGate.run(...)`, `routeCommand(...)`, `ApprovalPending`, `@ApprovalGated`, `@ApprovalRedeemHeader`
  as used in `apps/api/src/vcs/vcs.controller.ts` and `vcs-route.commands.ts`.
- `VcsPollingService.refreshConnectionSchedule(connectionId): Promise<void>`, `unschedulePolling(connectionId): void`,
  `findPollingConnections()` boot path (`vcs-polling.service.ts:47-112`).
- `VcsSyncService.filterByAllowedAuthors(issues, allowedAuthorsJson)` (empty list = everyone),
  `syncIssues(project, issues, connection, auditKey, { isolate, revalidate })` (`auditKey` is the audit key such as
  `'vcs.sync.all'`, not the encryption key), `VcsTargetDriftError`.
- Web: `useProjectPermissionsFor(() => slug)`, `useApi()`, `apiPath`, `pendingApproval(result, permissionKey)`
  (`apps/web/lib/approval-requests.ts:245`), `useConfirm`-style confirm used by `SettingsVcsCard.vue` today,
  `FleetRepo` (`apps/web/lib/fleet-types.ts`), `useProjectRepos` (`apps/web/composables/useProjectRepos.ts`),
  `mountSfc` (`apps/web/tests/helpers/mount-sfc.ts`, injects only `NUXT_AUTO_IMPORTS`; explicitly imported
  composables are stubbed through its `alias` option).

Changed (baseline only locates the code; implement the target):

- `VcsConnectionDomain` (`apps/api/src/vcs/domain/vcs.domain.ts`).
  Baseline: `encryptedToken: string`, no repo fields.
  Target: `encryptedToken: string | null`; adds `fleetRepoId: string | null` and
  `fleetRepo: VcsBoundRepoDomain | null` with
  `VcsBoundRepoDomain = { id: string; provider: string; owner: string; name: string; host: string; githubInstallationId: bigint | null }`,
  filled by every repository read that returns a connection.
- `IVcsRepository` (`apps/api/src/vcs/domain/vcs.repository.ts`), implemented by `PrismaVcsRepository`.
  Baseline: `findVcsConnectionByProjectId(projectId, options?)` and `findVcsConnectionByProjectSlug(slug)` read the
  project's single record (`findUnique({ where: { projectId } })`, raw `FOR UPDATE` by `projectId`);
  `updateVcsConnection(projectId, data)` and `deleteVcsConnection(projectId)` write by `projectId`;
  `CreateVcsConnectionData.encryptedToken: string`.
  Target: the four methods keep their names and signatures but address the project's **legacy** record only
  (`fleetRepoId: null`; the lock query adds `AND "fleetRepoId" IS NULL`; `updateVcsConnection` and
  `deleteVcsConnection` write through `updateMany`/`deleteMany` with `{ projectId, fleetRepoId: null }`, since
  `update`/`delete` need a unique key, and `updateVcsConnection` then re-reads the record); `CreateVcsConnectionData` gains
  `fleetRepoId?: string | null` and `encryptedToken: string | null`; new methods
  `findVcsConnectionByRepoId(fleetRepoId: string, options?: { lock: boolean }): Promise<VcsConnectionDomain | null>`,
  `findVcsConnectionsByProjectId(projectId: string): Promise<VcsConnectionDomain[]>` (all records of a live
  project, `createdAt` then `id`),
  `findVcsConnectionForRepo(projectId: string, owner: string, name: string): Promise<VcsConnectionDomain | null>`
  (the rule in Repo selection), `findProjectRepo(projectId: string, repoId: string): Promise<VcsBoundRepoDomain | null>`
  (a `FleetRepo` of that project, read through Prisma inside this repository: a deliberate exception to
  `.nax/rules/api-data.md`'s "call the owning module's service", because `FleetReposModule` imports `VcsModule` and
  the reverse import would be a cycle), `findLatestSyncLogs(connectionIds: string[]): Promise<VcsSyncLogDomain[]>` (at most one per id,
  the newest by `startedAt`), and `deleteVcsConnectionById(connectionId: string, projectId: string): Promise<boolean>`
  (deletes that row of that project; false when none). The legacy `FOR UPDATE` lookup stays a raw query and reads
  the bound repo (`fleetRepo`, null for legacy) in a second query; `findVcsConnectionsByProjectId` is bounded by the
  project's repos plus one legacy record.
- `PrismaCodeIntelRepository.findVcsConnectionByProjectId(projectId)` (`apps/api/src/code-intel/prisma-code-intel.repository.ts:235`).
  Baseline: `findUnique({ where: { projectId } })`.
  Target: `findFirst({ where: { projectId, fleetRepoId: null } })`; `VcsConnectionRecord.encryptedToken: string | null`.
- `GitHubAppClient`: adds public `mintIssueReadToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }>`
  calling `mintScopedToken` with the read grant in Limits and constants.
- `VcsConnectionService` (`apps/api/src/vcs/vcs-connection.service.ts`).
  Baseline: `create`, `update`, `findByProject`, `delete`, `rotateWebhookSecret`, `prepareTestConnection`,
  `testConnection`, `getFullByProject`, `findInboundTarget`; `testConnection` decrypts the PAT.
  Target: adds `providerFor(connection, purpose)`, `findForTicket(projectId, externalVcsId: string | null)` and
  `findForRepo(projectId, owner, name)`; `testConnection` gets its provider from the resolver (read); US-012 removes
  `create` and `update`.
- `VcsManualSync` (`apps/api/src/vcs/vcs-manual-sync.service.ts`).
  Baseline: `target(slug)` and `assertTarget` read `getFullByProject`; providers from `decryptToken`.
  Target: providers from the resolver (read); adds `prepareSyncAllForRepo(slug: string, repoId: string)`.
- `TicketTransitionsService.createPrForTicket` / `retryPrLink` (`apps/api/src/tickets/state-machine/ticket-transitions.service.ts:294`, `:491`).
  Baseline: `vcsService.getFullByProject(projectId)`, `decryptToken`, `providerForConnection`.
  Target: the selection rules above and `vcsService.providerFor(connection, 'write')`; the encryption-key
  precondition applies only when the chosen record is legacy.
- `VcsRouteCommands` / `VCS_ROUTE_VARIANTS` (`apps/api/src/vcs/vcs-route.commands.ts:26`).
  Baseline: variants `create, update, delete, test, rotateWebhookSecret, syncIssue, syncAll, syncPr`.
  Target: adds `repoImportCreate, repoImportUpdate, repoImportDelete, repoImportSync`; US-012 removes `create` and
  `update` and their commands.
- `SettingsVcsCard.vue` (`apps/web/components/SettingsVcsCard.vue`).
  Baseline: the PAT form (provider, owner, repo, token, sync mode, interval, authors) posting or patching
  `/projects/:slug/vcs`, plus rotate, test, sync and sync-PR buttons.
  Target: the read-only legacy view in Web above; props `connection: VcsConnection | null`, emits `changed`.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Repo-bound GitHub record whose repo has `githubInstallationId` null | `providerFor` rejects `RepoCheckException('app_not_installed')`; the poll records a failed `VcsSyncLog` as any fetch failure does |
| App lacks `issues: read` (mint 403/422) | `mintScopedToken` rejects `app_permissions_insufficient`; propagated unchanged |
| Repo-bound GitLab record with no stored credential | `GitLabRepoCredentials.resolve` rejects `gitlab_credentials_missing`; propagated unchanged |
| Legacy record with no encryption key configured, or a null token | `ValidationAppException({}, 'vcs')` (existing error) |
| `POST /:repoId` for a repo not in this project (or no such repo) | 404 `NotFoundAppException` before the gate opens a request |
| `POST /:repoId` when the repo already has a record | 409 `ConflictAppException` before the gate |
| `PATCH`, `DELETE`, `POST …/sync` when the repo has no record, or its record belongs to another project | 404 before the gate |
| An approved `PATCH`, `DELETE` or sync executing after its record was deleted or recreated | 404, nothing written |
| `pollingIntervalMs` above 86400000 | 400 validation error |
| Repo-bound gitlab record while `VCS_CFG.encryptionKey` is unset | `RepoCheckException('vcs_encryption_key_missing')`; a poll logs it |
| Body `syncMode: 'webhook'` (or any value outside `off`/`polling`) on `POST` or `PATCH` (one shared DTO) | 400 validation error |
| `pollingIntervalMs` below 60000 | 400 validation error |
| Classic auto-PR finds no record by the selection rule | no PR, `createPrForTicket` answers false (debug log) |
| `retryPrLink` with a payload naming owner and name finds no record | throws an error whose message contains `does not match the recorded PR repository` (the relay backs off) |
| Web: imports GET fails | the Issue import column shows `vcs.repoImport.loadFailed` per row; switches disabled |
| Web: a create/update/sync answers a pending approval | toast `vcs.repoImport.pending`; local state unchanged |
| Web: a create/update/sync rejects | toast `vcs.repoImport.failed`; the switch returns to its previous state |

## Out of Scope

- Adding `issues: read` to the koda GitHub App's permissions and accepting the change on each installation: a manual step on github.com, done by the instance owner before repo-bound GitHub imports work.
- Routing App `issues` webhook events into issue import: repo-bound records import by polling and manual sync only.
- Webhook sync for repo-bound records, including GitLab repo webhooks: `syncMode: 'webhook'` is refused for them.
- Moving `code_commit` indexing off the legacy record: `code_commit` is emitted only by the legacy webhook's push handler, so code-intel keeps reading the project's legacy record and its PAT through `legacyPatToken`.
- Removing the legacy `GET`, `DELETE`, `test`, `webhook-secret/rotate`, `sync`, `sync/:issueNumber` and `sync-pr` routes under `/projects/:slug/vcs`, the `vcs-webhook` route, or the legacy record type itself: they keep serving legacy records.
- Removing the now-unused `vcs.*` web i18n keys of the old form: `vcs-complete-i18n.spec.ts` pins them; a later cleanup may drop them.
- CLI commands for repo-bound imports: the CLI keeps `vcs status`, `disconnect`, `test`, `rotate-secret`, `sync`, `import` and `sync-pr` for legacy records only.
- A per-issue import ("Import issue #N") for repo-bound records: the project dashboard's Import issue button shows only when the project has a legacy record (it calls the legacy `/vcs/sync/:issueNumber` route).
- Matching `FleetRepo.host` in the migration's binding: a legacy record names no host, so a GitLab record binds by provider, owner and name within its own project only.
- Keeping code-intel commit indexing for projects whose webhook-mode legacy record the migration binds: `code_commit` comes only from the legacy webhook, so such a project stops indexing pushes until a later feature moves code-intel to repo credentials.
- Changing the permission catalog or role matrix: the routes reuse the existing `vcs.connection.*` and `vcs.sync.all` keys.
- Editing a repo's import from the admin `/admin/fleet/repos` page or the repo config page.
- US-003 only: caching minted App tokens between polls. Each poll mints a fresh one-hour read token; the GitHub mint rate is far above one per poll interval.
- US-006 only: rate limiting the per-repo routes beyond the approval gate. They are project-admin writes, gated like the routes they replace.
- US-006 only: concurrent `POST` for the same repo. The unique `fleetRepoId` index rejects the second insert, answered as 409 like the pre-check.

## Stories

### US-001: Repo-bound records in the schema and the migration

No dependencies. Workdir: `apps/api`.

Changes `VcsConnection`, `FleetRepo` and `Project` in `schema.prisma` to the target shape and adds the migration
`20270111090000_vcs_connection_repo_binding` (structure, the binding statement from `VCS_REPO_BINDING_SQL`, the
legacy partial unique index), appending the index to `PARTIAL_UNIQUE_INDEXES`. Keeps the build green under the new
column types: `VcsConnectionDomain` gains `fleetRepoId`, `fleetRepo` and a nullable `encryptedToken` (every
`PrismaVcsRepository` read fills `fleetRepo`), the four project-addressed repository methods address the legacy
record, `PrismaCodeIntelRepository.findVcsConnectionByProjectId` reads the legacy record, and every
`decryptToken(connection.encryptedToken, …)` call in `apps/api/src` goes through the new `legacyPatToken`. Adds the
test helper `seedVcsConnection(prisma, data)` (`apps/api/test/helpers/seed-vcs-connection.ts`), which inserts one
`VcsConnection` row directly (legacy when `fleetRepoId` is absent) and answers it.

**Verification note:** `bun run db:generate` and `bun run type-check` in `apps/api` are the static gate.

### US-002: Repository lookups by repo

Depends on US-001. Workdir: `apps/api`.

Adds `findVcsConnectionByRepoId` (with the `lock` option), `findVcsConnectionsByProjectId`,
`findVcsConnectionForRepo`, `findProjectRepo`, `findLatestSyncLogs` and `deleteVcsConnectionById` to
`IVcsRepository` and `PrismaVcsRepository`, as specified in Design → Integration.

### US-003: The credential resolver and the App issue-read token

Depends on US-002. Workdir: `apps/api`.

Adds `GitHubAppClient.mintIssueReadToken`, `VcsCredentialResolver` (`providerFor`, `urlsFor`; provided and exported
by `VcsModule`) and `VcsConnectionService.providerFor` (the service now injects the resolver); moves the module edge
(`VcsModule` imports `GitBrokerModule`; `GitBrokerModule` no longer imports `VcsModule`).

### US-004: Every VCS service gets its forge client from the resolver

Depends on US-003. Workdir: `apps/api`.

Replaces `legacyPatToken` + `providerForConnection` with `VcsCredentialResolver.providerFor(connection, 'read')` in
`VcsPollingService.poll`, `VcsSyncService.fullSync`, `VcsPrSyncService`, `VcsManualSync` (`syncIssue`,
`prepareSyncIssue`, `syncAll`, `prepareSyncAll`, `syncPr`, `prepareSyncPr`), `VcsLinkExtractorService.extractLinksFromPr`
(which also takes its branch and repo URLs from `urlsFor`) and `VcsConnectionService.testConnection`; removes the
callers' missing-key early returns and the `encryptionKey` parameters listed in Design → Encryption key; makes
`messageOf` answer a `RepoCheckException`'s `reason`.

### US-005: Classic auto-PR and its retry choose a repo and use its credential

Depends on US-004. Workdir: `apps/api`.

Adds `VcsConnectionService.findForTicket` and `findForRepo`, and changes
`TicketTransitionsService.createPrForTicket` and `retryPrLink` to the selection rules in Design and to
`providerFor(connection, 'write')`, replacing their `legacyPatToken` calls and dropping their missing-key early
return and throw. When `retryPrLink`'s payload names no owner, `getFullByProject` keeps its existing
`NotFoundAppException` for a project with no legacy record.

### US-006: Per-repo issue-import routes: list and create

Depends on US-004. Workdir: `apps/api`.

Adds `RepoImportSettingsDto`, `RepoImportDto`, `VcsRepoImportService` (`list`, `create` with its audit entry,
`requireRepo`, `assertNoRecord`), `VcsRepoImportController` with `GET /` and `POST /:repoId`, the `repoImportCreate`
variant and route command, and registers the controller and service in `VcsModule`.

### US-007: Per-repo issue-import routes: update and delete, and the polling schedule

Depends on US-006. Workdir: `apps/api`.

Adds `PATCH /:repoId` and `DELETE /:repoId` with the `repoImportUpdate` and `repoImportDelete` variants and route
commands, `VcsRepoImportService.update`, `delete` and `requireRecord` (audited), and the after-commit schedule
refresh for create and update and unschedule for delete.

### US-008: Per-repo Sync now route

Depends on US-007. Workdir: `apps/api`.

Adds `POST /:repoId/sync` with the `repoImportSync` variant and route command (`run` = `VcsManualSync.syncAllForRepo`,
`prepare` = `VcsManualSync.prepareSyncAllForRepo`). Regenerates `openapi.json` with `bun run generate` from the repo
root.

**Verification note:** `openapi.json` is regenerated, never hand-edited; `bun run type-check` in `apps/api` is the
static gate.

### US-009: Import issues switch on the Repositories page

Depends on US-008. Workdir: `apps/web`.

Adds `useRepoImports`, the Issue import column with its switch in `pages/[project]/repos.vue`, the `RepoImport` web
type in `lib/fleet-types.ts`, and keys under `vcs.repoImport` in `en.json` and `zh.json`.

### US-010: Import settings dialog, last sync and Sync now

Depends on US-009. Workdir: `apps/web`.

Adds `components/fleet/RepoImportDialog.vue` (vee-validate + zod) and, in each repo row of the Issue import column,
the Settings button, the Sync now button, the last sync time and the last sync error, gated as Design → Web states.

### US-011: Settings → VCS Integration becomes a read-only legacy view

Depends on US-010. Workdir: `apps/web`.

Rewrites `components/SettingsVcsCard.vue` to the read-only legacy view (no form, no POST or PATCH to
`/projects/:slug/vcs`, no rotate, test or sync buttons), removes the one-time webhook secret panel and the
`revealed` listener from `pages/[project]/settings.vue`, shows the project dashboard's Import issue button only when
`GET /projects/:slug/vcs` answers a legacy record, and adds keys under `vcs.legacy` in both locales. Existing
`vcs.*` keys stay.

### US-012: Remove the PAT create and update routes

Depends on US-011. Workdir: `apps/api`.

Deletion and caller migration only: removes `POST` and `PATCH /projects/:slug/vcs` from `VcsController`, the legacy
`create` / `update` route commands and variants, `CreateVcsConnectionDto`, `UpdateVcsConnectionDto` and their spec,
and `VcsConnectionService.create` / `update`; tests that seeded connections through those routes or methods seed
through `seedVcsConnection` instead. The `vcs.connection.create` and `vcs.connection.update` permission keys stay
(the repo-import routes use them). Regenerates `openapi.json`.

**Verification note:** removal is verified by `bun run type-check` and `bun run lint` in `apps/api` (no reference to
the removed symbols compiles) and by the regenerated `openapi.json`.

### US-013: Remove the CLI connect and update commands

Depends on US-012. Workdir: `apps/cli`.

Deletion only: regenerates the CLI client (`bun run generate` from the repo root), removes the `vcs connect` and
`vcs update` subcommands from `apps/cli/src/commands/vcs.ts`, the messages only they use in `vcs-messages.ts`, and
their tests.

**Verification note:** `bun run type-check` and `bun run lint` in `apps/cli` are the static gate (the regenerated
client no longer exports `vcsControllerCreateConnection` / `vcsControllerUpdateConnection`).

### Context Files

**US-001**
- `apps/api/prisma/schema.prisma`
- `apps/api/src/vcs/prisma-vcs.repository.ts`
- `apps/api/src/vcs/domain/vcs.domain.ts`
- `apps/api/src/code-intel/prisma-code-intel.repository.ts`
- `apps/api/test/helpers/migration-schema.ts`

**US-002**
- `apps/api/src/vcs/prisma-vcs.repository.ts`
- `apps/api/src/vcs/domain/vcs.repository.ts`
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts`
- `apps/api/test/helpers/seed-vcs-connection.ts` — created by US-001, used here
- `apps/api/test/integration/vcs/prisma-models.integration.spec.ts`

**US-003**
- `apps/api/src/fleet/git-broker/github-app-client.ts`
- `apps/api/src/fleet/git-broker/gitlab-repo-credentials.ts`
- `apps/api/src/fleet/git-broker/git-broker.module.ts`
- `apps/api/src/vcs/provider-for-connection.ts`
- `apps/api/src/fleet/tickets/fleet-pr-state.refresher.ts`

**US-004**
- `apps/api/src/vcs/vcs-polling.service.ts`
- `apps/api/src/vcs/vcs-manual-sync.service.ts`
- `apps/api/src/vcs/vcs-sync.service.ts`
- `apps/api/src/vcs/vcs-pr-sync.service.ts`
- `apps/api/src/vcs/vcs-credential.resolver.ts` — created by US-003, used here

**US-005**
- `apps/api/src/tickets/state-machine/ticket-transitions.service.ts`
- `apps/api/src/tickets/state-machine/ticket-transitions.service.spec.ts`
- `apps/api/src/vcs/vcs-connection.service.ts`
- `apps/api/src/vcs/external-vcs-id.ts`
- `apps/api/src/vcs/vcs-credential.resolver.ts` — created by US-003, used here

**US-006**
- `apps/api/src/vcs/vcs.controller.ts`
- `apps/api/src/vcs/vcs-route.commands.ts`
- `apps/api/src/vcs/vcs-connection.service.ts`
- `apps/api/src/vcs/dto/create-vcs-connection.dto.ts`
- `apps/api/test/integration/vcs/gated-vcs-sync-routes.integration.spec.ts`

**US-007**
- `apps/api/src/vcs/vcs-polling.service.ts`
- `apps/api/src/vcs/vcs-connection.service.ts`
- `apps/api/src/vcs/vcs-repo-import.service.ts` — created by US-006, extended here
- `apps/api/src/vcs/vcs-repo-import.controller.ts` — created by US-006, extended here
- `apps/api/src/vcs/vcs-route.commands.ts`

**US-008**
- `apps/api/src/vcs/vcs-manual-sync.service.ts`
- `apps/api/src/vcs/vcs-sync.service.ts`
- `apps/api/src/vcs/vcs-repo-import.controller.ts` — created by US-006, extended here
- `apps/api/src/vcs/vcs-route.commands.ts`
- `apps/api/test/integration/vcs/gated-vcs-sync-routes.integration.spec.ts`

**US-009**
- `apps/web/pages/[project]/repos.vue`
- `apps/web/composables/useProjectRepos.ts`
- `apps/web/lib/approval-requests.ts`
- `apps/web/tests/pages/project-repos-page.spec.ts`
- `apps/web/tests/helpers/mount-sfc.ts`

**US-010**
- `apps/web/pages/[project]/repos.vue`
- `apps/web/composables/useRepoImports.ts` — created by US-009, used here
- `apps/web/components/SettingsVcsCard.vue`
- `apps/web/tests/helpers/mount-sfc.ts`
- `apps/web/lib/approval-requests.ts`

**US-011**
- `apps/web/components/SettingsVcsCard.vue`
- `apps/web/pages/[project]/settings.vue`
- `apps/web/pages/[project]/index.vue`
- `apps/web/composables/usePermissions.ts`
- `apps/web/tests/helpers/mount-sfc.ts`

**US-012**
- `apps/api/src/vcs/vcs.controller.ts`
- `apps/api/src/vcs/vcs-route.commands.ts`
- `apps/api/src/vcs/vcs-connection.service.ts`
- `apps/api/test/helpers/seed-vcs-connection.ts` — created by US-001, used here
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts`

**US-013**
- `apps/cli/src/commands/vcs.ts`
- `apps/cli/src/commands/vcs-messages.ts`
- `apps/cli/src/commands/vcs.spec.ts`
- `apps/cli/src/commands/vcs-update-test-sync-import.spec.ts`
- `apps/cli/src/index.ts`

### Creates

**US-001**
- `apps/api/prisma/migrations/20270111090000_vcs_connection_repo_binding/migration.sql`
- `apps/api/src/vcs/vcs-repo-binding.sql.ts`
- `apps/api/src/vcs/legacy-pat-token.ts`
- `apps/api/test/helpers/seed-vcs-connection.ts`
- `apps/api/test/integration/vcs/vcs-repo-binding.integration.spec.ts`

**US-002**
- `apps/api/test/integration/vcs/vcs-repo-lookups.integration.spec.ts`

**US-003**
- `apps/api/src/vcs/vcs-credential.resolver.ts`
- `apps/api/src/vcs/vcs-credential.resolver.spec.ts`
- `apps/api/src/fleet/git-broker/github-app-client.issue-read.spec.ts`

**US-004**
- `apps/api/src/vcs/vcs-resolver-callers.spec.ts`

**US-005**
- `apps/api/src/tickets/state-machine/ticket-transitions.repo-choice.spec.ts`
- `apps/api/src/vcs/vcs-connection.repo-choice.spec.ts`

**US-006**
- `apps/api/src/vcs/dto/repo-import.dto.ts`
- `apps/api/src/vcs/vcs-repo-import.service.ts`
- `apps/api/src/vcs/vcs-repo-import.controller.ts`
- `apps/api/test/integration/vcs/vcs-repo-import-routes.integration.spec.ts`

**US-007**
- `apps/api/src/vcs/vcs-repo-import.service.spec.ts`
- `apps/api/test/integration/vcs/vcs-repo-import-update-delete.integration.spec.ts`

**US-008**
- `apps/api/src/vcs/vcs-manual-sync.repo.spec.ts`
- `apps/api/test/integration/vcs/vcs-repo-import-sync.integration.spec.ts`

**US-009**
- `apps/web/composables/useRepoImports.ts`
- `apps/web/tests/pages/project-repos-import.spec.ts`
- `apps/web/tests/composables/useRepoImports.spec.ts`

**US-010**
- `apps/web/components/fleet/RepoImportDialog.vue`
- `apps/web/tests/components/repo-import-dialog.spec.ts`
- `apps/web/tests/pages/project-repos-import-sync.spec.ts`

**US-011**
- `apps/web/tests/components/settings-vcs-legacy.spec.ts`
- `apps/web/tests/pages/project-dashboard-import-issue.spec.ts`

**US-012**
None. Deletion and caller migration only.

**US-013**
None. Deletion only.

### Modifies

**US-001**
- `apps/api/test/integration/vcs/prisma-models.integration.spec.ts` — the test "should enforce unique constraint on projectId" creates two connections for one project and expects the second to throw; the invariant becomes: a second LEGACY record (`fleetRepoId` null) for the project throws. The cases that load a project with `include: { vcsConnection: true }` (around lines 481 and 505) read the list relation `vcsConnections` and assert on its single element.
- `apps/api/test/integration/vcs/schema-validation.integration.spec.ts` — "AC1: projectId is unique (one-to-one relationship)" and its `findUnique({ where: { projectId } })` no longer compile or hold; the replacement asserts at most one legacy record per project, read with `findFirst({ where: { projectId, fleetRepoId: null } })`. The "AC4 one-to-one optional vcsConnection" test (around lines 450-490) becomes: a project's `vcsConnections` list is empty without records and holds the created record after one is created.
- `apps/api/src/vcs/prisma-vcs.repository.spec.ts` — expectations on the Prisma arguments of `findVcsConnectionByProjectId`, `updateVcsConnection` and `deleteVcsConnection` change from `{ projectId }` to the legacy filter `{ projectId, fleetRepoId: null }`, and expected domain objects gain `fleetRepoId` / `fleetRepo`; the raw lock query string asserted around line 63 gains `AND "fleetRepoId" IS NULL`; the behaviour each test names stays.
- `apps/api/test/helpers/partial-indexes.ts` — appends the `VcsConnection_legacy_project_key` statement; existing entries unchanged.
- `apps/api/test/integration/vcs/vcs-permissions.integration.spec.ts` — `findUnique`/`findUniqueOrThrow` with `where: { projectId }` no longer compile once `projectId` is not unique; they read the project's legacy record with `findFirst({ where: { projectId, fleetRepoId: null } })` (or by `id`); assertions stay.
- `apps/api/test/integration/audit/audit-vcs-pr-state.integration.spec.ts` — `projectId`-keyed `findUnique`/`update` calls become legacy-filtered `findFirst` or `id`-keyed calls; assertions stay.
- `apps/api/test/integration/audit/audit-vcs-issues.integration.spec.ts` — `projectId`-keyed `findUnique`/`update` calls become legacy-filtered `findFirst` or `id`-keyed calls; assertions stay.
- `apps/api/test/integration/vcs/gated-vcs-sync-routes.integration.spec.ts` — `projectId`-keyed `findUnique`/`update` calls become legacy-filtered `findFirst` or `id`-keyed calls; assertions stay.
- `apps/api/test/integration/vcs/gated-vcs-pr-sync-route.integration.spec.ts` — `projectId`-keyed `findUnique`/`update` calls become legacy-filtered `findFirst` or `id`-keyed calls; assertions stay.
- `apps/api/test/integration/vcs/gated-vcs-secret-routes.integration.spec.ts` — `projectId`-keyed `findUnique`/`update` calls become legacy-filtered `findFirst` or `id`-keyed calls; assertions stay.
- `apps/api/test/integration/webhook/gated-webhook-vcs-routes.integration.spec.ts` — `projectId`-keyed `findUnique`/`update` calls become legacy-filtered `findFirst` or `id`-keyed calls; assertions stay.
- `apps/api/test/integration/vcs/vcs-connection.service.spec.ts` — `projectId`-keyed `findUnique`/`update` calls (around line 629) become legacy-filtered `findFirst` or `id`-keyed calls, and the `delete({ where: { projectId } })` expectation (around lines 625-636) becomes the `deleteMany({ where: { projectId, fleetRepoId: null } })` call; other assertions stay.

**US-002**
- `apps/api/src/vcs/domain/vcs.repository.ts` — gains the five lookup methods; existing signatures unchanged.
- `apps/api/src/approvals/approval-execution.service.spec.ts` — an `IVcsRepository` test double typed against the interface may gain stubs for the five new methods so it still type-checks; its assertions stay.

**US-003**
- `apps/api/src/fleet/git-broker/git-broker.module.ts` — drops `imports: [VcsModule]` (no provider here injects a `VcsModule` export), so `VcsModule` can import `GitBrokerModule`.
- `apps/api/src/fleet/git-broker/git-broker.module.spec.ts` — its `.overrideModule(VcsModule).useModule(EmptyVcsModule)` targets an import that no longer exists and may be removed; AC-1's assertions stay.
- `apps/api/src/vcs/vcs.module.ts` — imports `GitBrokerModule`, provides and exports `VcsCredentialResolver`.
- `apps/api/src/vcs/vcs.module.spec.ts` — the DI test compiles `VcsModule` with `GlobalStubsModule`; it may add stubs for `GitHubAppClient`, `GitLabRepoCredentials` and their collaborators; its assertions stay.
- `apps/api/src/common/test-helpers/global-stubs.module.ts` — may add stub providers the new `GitBrokerModule` import needs in DI tests; no existing stub changes.
- `apps/api/src/vcs/vcs-connection.gitlab.spec.ts` — constructs services by hand; it injects a stub `VcsCredentialResolver` where the constructors now take one; assertions stay.
- `apps/api/src/vcs/vcs-connection.webhook-secret.spec.ts` — constructs `VcsConnectionService` by hand; it passes a stub resolver; assertions stay.
- `apps/api/src/approvals/approval-execution.service.spec.ts` — constructs `VcsConnectionService` positionally (around line 255); it passes a stub `VcsCredentialResolver` for the new constructor parameter; assertions stay.
- `apps/api/test/integration/vcs/vcs-connection.service.spec.ts` — builds `VcsConnectionService` with its collaborators; it provides a stub `VcsCredentialResolver` for the new constructor parameter; assertions stay.
- `apps/api/src/vcs/vcs-connection.service.spec.ts` — builds `VcsConnectionService` with its collaborators; it provides a stub `VcsCredentialResolver` for the new constructor parameter; assertions stay.

**US-004**
- `apps/api/src/vcs/vcs-polling.service.spec.ts` — tests that drive `poll` through `decryptToken`/`providerForConnection` stub `VcsCredentialResolver.providerFor` instead; the asserted fetch, filter and log behaviour stays.
- `apps/api/src/vcs/vcs-polling.tick.spec.ts` — same substitution as vcs-polling.service.spec.ts; the expectation that a key (`expect.any(String)`, around line 361) is passed on is dropped; other assertions stay.
- `apps/api/src/vcs/vcs-sync.service.spec.ts` — `fullSync` gets its provider from the resolver stub instead of a decrypted token; assertions on synced and skipped issues stay.
- `apps/api/src/vcs/vcs-pr-sync.service.spec.ts` — the provider comes from the resolver stub; PR state assertions stay.
- `apps/api/src/vcs/vcs-manual-sync.service.spec.ts` — the provider comes from the resolver stub, and the `'key'` argument expectations (around lines 246 and 252) are dropped; sync, drift and 409 assertions stay.
- `apps/api/src/vcs/vcs-link-extractor.service.spec.ts` — the provider comes from the resolver stub; link assertions stay.
- `apps/api/src/vcs/vcs-link-extractor.pr-number.spec.ts` — the provider comes from the resolver stub; assertions stay.
- `apps/api/src/vcs/vcs-connection.service.spec.ts` — `testConnection` gets its provider from the resolver stub; its result assertions stay.
- `apps/api/test/integration/vcs/vcs-link-extractor.service.spec.ts` — constructs `VcsLinkExtractorService` by hand and passes an encryption key to `extractLinksFromPr`; it injects a resolver (real, over the legacy PAT, or a stub) and drops the key argument; assertions stay.
- `apps/api/test/integration/vcs/vcs-merged-pr.integration.spec.ts` — constructs the PR sync services by hand; it injects the resolver and drops the key argument; assertions stay.
- `apps/api/test/integration/vcs/vcs-pr-sync.service.spec.ts` — constructs `VcsPrSyncService` by hand and passes a key to `syncPrStatus`/`fetchPrStatuses`; it injects the resolver and drops the key argument; assertions stay.
- `apps/api/test/integration/vcs/vcs-pr-sync-auto-transition.spec.ts` — same substitution as vcs-pr-sync.service.spec.ts; assertions stay.
- `apps/api/test/integration/vcs/vcs-polling-pr-sync.integration.spec.ts` — same substitution as vcs-pr-sync.service.spec.ts; assertions stay.
- `apps/api/test/integration/vcs/vcs-polling.service.spec.ts` — its testing module provides `VcsPollingService` and its collaborators; it adds a stub `VcsCredentialResolver` and drops any key argument; assertions stay.
- `apps/api/test/integration/vcs/vcs-import-unique.integration.spec.ts` — constructs sync services by hand; it injects the resolver and drops the key argument of `fullSync`; assertions stay.
- `apps/api/test/integration/audit/audit-vcs-derived-links.integration.spec.ts` — passes an encryption key positionally to `extractLinksFromPr` (around line 136); it drops that argument and gives its hand-built connection `fleetRepo: null`; assertions stay.
- `apps/api/test/integration/vcs/vcs-merge-step.integration.spec.ts` — passes an encryption key to `syncPrStatus` (around lines 85 and 112); it drops that argument and injects the resolver; assertions stay.
- `apps/api/test/integration/audit/audit-vcs-pr-state.integration.spec.ts` — passes an encryption key to `syncPrStatus` (around lines 164, 210, 225); it drops that argument and injects the resolver; assertions stay.
- `apps/api/test/integration/vcs/vcs-polling-comprehensive.spec.ts` — lists `VcsPollingService` in its testing-module providers (around line 174); it adds a `VcsCredentialResolver` provider (real over legacy PATs, or a stub); assertions stay.
- `apps/api/test/integration/vcs/vcs-sync.service.spec.ts` — lists `VcsSyncService` in its testing-module providers (around line 62); it adds a `VcsCredentialResolver` provider and drops the key argument of `fullSync`; assertions stay.

- `apps/api/src/vcs/vcs-route.commands.spec.ts` — AC-9 asserts `testConnection` is called with `('p1','k1')` / `('p1','k2')` and a missing key rejects (around lines 104-122); these become: `testConnection` is called with `('p1')`, and a missing key rejects only through the resolver for a legacy record; other tests stay.
- `apps/api/test/integration/vcs/vcs-connection.service.spec.ts` — the `testConnection()` cases (around lines 643-870) call it with an encryption key and assert a decrypt, a `createVcsProvider` call and a decrypt-failure rejection; they are rewritten against the resolver contract (`testConnection(projectId)` asks `providerFor` for the legacy record; a resolver rejection surfaces as the test failure result); other cases stay.
- `apps/api/src/tickets/state-machine/ticket-transitions.service.ts` — its two `extractLinksFromPr` calls (around lines 435 and 562) stop passing the encryption key; nothing else changes in US-004.
- `apps/api/src/tickets/state-machine/ticket-transitions.service.spec.ts` — the `extractLinksFromPr` argument expectation (around line 1427) drops the key; other assertions stay.
- `apps/api/src/tickets/state-machine/ticket-transitions.after-commit.spec.ts` — the `extractLinksFromPr` argument expectation (around line 309) drops the key; other assertions stay.

**US-005**
- `apps/api/src/tickets/state-machine/ticket-transitions.service.spec.ts` — fixtures that stub `getFullByProject` and token decryption for the auto-PR and retry paths stub `findForTicket` / `findForRepo` and `providerFor` instead; every asserted PR, intent and link outcome stays.
- `apps/api/src/tickets/state-machine/ticket-transitions.after-commit.spec.ts` — same substitution for the after-commit auto-PR path; assertions stay.
- `apps/api/test/integration/vcs/auto-create-pr-on-verified.integration.spec.ts` — constructs the transition service's VCS collaborators by hand (around line 159); it stubs `findForTicket`/`providerFor` on the connection service or injects the resolver; tests asserting no PR without an encryption key now hold only for a legacy record; other assertions stay.

**US-006**
- `apps/api/src/vcs/vcs.module.ts` — registers `VcsRepoImportController` and `VcsRepoImportService`.
- `apps/api/src/vcs/vcs-route.commands.ts` — registers the `repoImportCreate` command; existing commands unchanged.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — .nax/rules/api-testing.md requires endpoint changes here: gains cases for the GET and POST repo-import routes; existing cases unchanged.
- `apps/api/src/vcs/vcs-route.commands.spec.ts` — a test that enumerates registered commands or variants gains the new entries; existing entries unchanged.

**US-007**
- `apps/api/src/vcs/vcs-route.commands.ts` — registers the `repoImportUpdate` and `repoImportDelete` commands; existing commands unchanged.
- `apps/api/src/vcs/vcs-route.commands.spec.ts` — a test that enumerates registered commands or variants gains the new entries; existing entries unchanged.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — gains cases for the PATCH and DELETE repo-import routes; existing cases unchanged.

**US-008**
- `apps/api/src/vcs/vcs-route.commands.ts` — registers the `repoImportSync` command; existing commands unchanged.
- `apps/api/src/vcs/vcs-route.commands.spec.ts` — a test that enumerates registered commands or variants gains the new entry; existing entries unchanged.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — gains a case for the repo-import sync route; existing cases unchanged.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — its closed `gatedOperations` list (asserted `toHaveLength(164)`) gains ['post', '/api/projects/{slug}/vcs/repo-imports/{repoId}'], ['patch', '/api/projects/{slug}/vcs/repo-imports/{repoId}'], ['delete', '/api/projects/{slug}/vcs/repo-imports/{repoId}'] and ['post', '/api/projects/{slug}/vcs/repo-imports/{repoId}/sync'], and the count becomes 168; none joins `REDEEM_OPERATIONS` (no command redeems).
- `openapi.json` — regenerated by `bun run generate` from the repo root to add the repo-import routes and DTO schemas; never edited by hand.

- `apps/api/src/vcs/vcs-manual-sync.service.spec.ts` — builds `VcsManualSync` by hand (around line 38); its constructor is unchanged, and only fixtures for the `VcsConnectionService` double may gain `getRepoRecord`; assertions stay.
- `apps/api/src/vcs/vcs-connection.service.ts` — gains `getRepoRecord(projectId, repoId, connectionId)`.

**US-009**
- `apps/web/pages/[project]/repos.vue` — gains the Issue import column and its switch.
- `apps/web/lib/fleet-types.ts` — adds the `RepoImport` type.
- `apps/web/tests/pages/project-repos-page.spec.ts` — its `$api.get` mock answers the repos page for any URL; only fixture wiring may change so `useRepoImports` is stubbed through `mountSfc`'s `alias` (or the GET …/vcs/repo-imports route answers []); every existing assertion stays.
- `apps/web/i18n/locales/en.json` — adds `vcs.repoImport.*` keys; no existing key changes.
- `apps/web/i18n/locales/zh.json` — adds `vcs.repoImport.*` keys; no existing key changes.

**US-010**
- `apps/web/pages/[project]/repos.vue` — each Issue import cell gains the Settings and Sync now buttons, the last sync time and the last sync error.
- `apps/web/tests/pages/project-repos-page.spec.ts` — only fixture wiring may change so the dialog component resolves under `mountSfc`; every existing assertion stays.
- `apps/web/i18n/locales/en.json` — adds the dialog and sync keys under `vcs.repoImport`; no existing key changes.
- `apps/web/i18n/locales/zh.json` — adds the dialog and sync keys under `vcs.repoImport`; no existing key changes.

**US-011**
- `apps/web/components/SettingsVcsCard.vue` — rewritten to the read-only legacy view.
- `apps/web/pages/[project]/settings.vue` — drops the one-time webhook secret panel and the `revealed` listener; the VCS tab still renders `SettingsVcsCard` with the fetched legacy record.
- `apps/web/tests/components/settings-vcs-card-copy.spec.ts` — every test pins the PAT form (field layout, interval minutes, save payloads, Sync buttons); the file is deleted, and its one surviving invariant (a note links to the repos page) is covered by settings-vcs-legacy.spec.ts.
- `apps/web/tests/components/settings-vcs-card-rotate-confirm.spec.ts` — pins the rotate confirm dialog, which the read-only view no longer has; the file is deleted.
- `apps/web/tests/pages/settings-vcs-webhook-secret.spec.ts` — pins the GitLab provider option, webhook gating and the one-time secret panel, all removed with the form; the file is deleted.
- `apps/web/tests/openapi/web-gap-ops.spec.ts` — the test "settings page uses VCS sync-pr endpoint" expects the settings page or the card to call the sync-pr route, which the read-only view no longer does; that test is deleted, the rest stay.
- `apps/web/tests/pages/settings-vcs-tab.spec.ts` — AC2's tests read the source for provider, owner, repo, token, sync mode, interval and authors inputs; those tests are deleted, AC1's tests (the settings page has a VCS Integration tab) stay.
- `apps/web/tests/e2e/vcs-integration-settings.e2e.spec.ts` — AC2a-AC8a drive the PAT form (fields, POST, PATCH, test, sync) and are deleted; AC1a and AC1b stay; AC1c's expectation changes from the form to the read-only view's `vcs.legacy.none` text.
- `apps/web/tests/e2e/settings-project-vcs-sync-pr.e2e.spec.ts` — "settings VCS Sync PR sends POST /projects/:slug/vcs/sync-pr" clicks a button the read-only view no longer has and is deleted; the project-settings PATCH test stays.
- `apps/web/i18n/locales/en.json` — adds `vcs.legacy.*` keys; no existing key changes.
- `apps/web/i18n/locales/zh.json` — adds `vcs.legacy.*` keys; no existing key changes.
- `apps/web/pages/[project]/index.vue` — renders the Import issue button and its dialog only when the project's connection GET (the GET /projects/:slug/vcs route) answers a legacy record.
- `apps/web/tests/components/board-layout.spec.ts` — AC-1 mounts the project page and finds the Import Issue button (around lines 94-97); its `$api`/`useAsyncData` fixture now answers a legacy record for the connection GET (the GET /projects/:slug/vcs route) so the button renders; assertions stay.

**US-012**
- `apps/api/src/vcs/vcs.controller.ts` — `createConnection` and `updateConnection` are removed.
- `apps/api/src/vcs/vcs-route.commands.ts` — the legacy `create` and `update` commands and variants are removed.
- `apps/api/src/vcs/vcs-connection.service.ts` — `create` and `update` are removed.
- `apps/api/src/vcs/dto/create-vcs-connection.dto.ts` — deleted.
- `apps/api/src/vcs/dto/update-vcs-connection.dto.ts` — deleted.
- `apps/api/src/vcs/dto/vcs-connection.dto.spec.ts` — validates the two deleted DTOs; deleted.
- `apps/api/src/vcs/vcs.controller.spec.ts` — the create and update route tests are deleted; the GET, DELETE, test, rotate and sync tests stay.
- `apps/api/src/vcs/vcs-route.commands.spec.ts` — the legacy create and update command tests are deleted; the rest stay.
- `apps/api/src/vcs/vcs-connection.service.spec.ts` — the `create` and `update` tests (including "throws CONFLICT when connection already exists") are deleted; the rest stay.
- `apps/api/test/integration/vcs/vcs-connection.service.spec.ts` — `create`/`update` cases are deleted; fixtures for the remaining cases seed through `seedVcsConnection`.
- `apps/api/test/integration/vcs/vcs-controller.spec.ts` — create/update route cases are deleted; remaining cases seed through `seedVcsConnection`.
- `apps/api/test/integration/audit/audit-vcs-connections.integration.spec.ts` — audit cases for create and update are deleted; delete and rotate audit cases stay and seed through `seedVcsConnection`.
- `apps/api/test/integration/audit/audit-vcs-merge.integration.spec.ts` — seeds its connection through `seedVcsConnection` instead of the POST /vcs route; assertions stay.
- `apps/api/test/integration/vcs/gated-vcs-pr-sync-route.integration.spec.ts` — seeds through `seedVcsConnection` instead of the POST /vcs route; assertions stay.
- `apps/api/test/integration/vcs/gated-vcs-secret-routes.integration.spec.ts` — gating cases for the POST route/the PATCH /vcs route are deleted; rotate cases stay and seed through `seedVcsConnection`.
- `apps/api/test/integration/vcs/gated-vcs-sync-routes.integration.spec.ts` — seeds through `seedVcsConnection` instead of the POST /vcs route; assertions stay.
- `apps/api/test/integration/vcs/vcs-merge-step.integration.spec.ts` — seeds through `seedVcsConnection` instead of the POST /vcs route; assertions stay.
- `apps/api/test/integration/vcs/vcs-webhook-secret.integration.spec.ts` — seeds through `seedVcsConnection` instead of the POST /vcs route; assertions stay.
- `apps/api/test/integration/webhook/gated-webhook-vcs-routes.integration.spec.ts` — seeds through `seedVcsConnection` instead of the POST /vcs route; assertions stay.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the POST route and the PATCH /projects/:slug/vcs route endpoint cases are deleted and its connection seeds through `seedVcsConnection`; the rest stay.
- `apps/api/test/helpers/test-database.ts` — any reference to the removed DTOs or service methods is replaced by `seedVcsConnection`; behaviour unchanged.
- `openapi.json` — regenerated by `bun run generate` from the repo root to drop the two routes and DTO schemas; never edited by hand.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — ['post', '/api/projects/{slug}/vcs'] and ['patch', '/api/projects/{slug}/vcs'] leave both `gatedOperations` and `REDEEM_OPERATIONS`, and the `gatedOperations` count becomes 166.

**US-013**
- `apps/cli/src/commands/vcs.ts` — the `connect` and `update` subcommands and their SDK imports are removed.
- `apps/cli/src/commands/vcs-messages.ts` — messages used only by `connect` and `update` are removed.
- `apps/cli/src/commands/vcs.spec.ts` — `connect` tests are deleted; the rest stay.
- `apps/cli/src/commands/vcs-update-test-sync-import.spec.ts` — `update` tests are deleted; test, sync and import tests stay.

### Seams

- US-001 → US-002..US-012: `VcsConnectionDomain.fleetRepo` / `fleetRepoId`, `legacyPatToken`, `seedVcsConnection`.
- US-002 → US-003, US-005, US-006, US-007, US-008: `findVcsConnectionByRepoId`, `findVcsConnectionForRepo`, `findVcsConnectionsByProjectId`, `findProjectRepo`, `findLatestSyncLogs`, `deleteVcsConnectionById`.
- US-003 → US-004, US-005, US-008: `VcsCredentialResolver.providerFor` / `urlsFor` and `VcsConnectionService.providerFor`. Consumer seam ACs: US-004 AC-1 to AC-9, US-005 AC-8 and AC-12, US-008 AC-3.
- US-006 → US-007, US-008: `VcsRepoImportService` and `VcsRepoImportController`, extended with update, delete and sync.
- US-008 → US-009, US-010: the routes and `RepoImportDto` shape in Design, mirrored as the web `RepoImport` type.
- US-009 → US-010: `useRepoImports` and the Issue import column.
- US-010 → US-011: the route `/<slug>/repos`, which the legacy view links to.
- US-011 → US-012: the web no longer calls `POST`/`PATCH /projects/:slug/vcs`.
- US-012 → US-013: the regenerated client without `vcsControllerCreateConnection` / `vcsControllerUpdateConnection`.

## Acceptance Criteria

### US-001

1. [integration] After `VCS_REPO_BINDING_SQL` runs on a project holding a legacy github record `ACME/App` and a `FleetRepo` (`github`, `acme`, `app`) of the same project, the record's `fleetRepoId` equals that repo's id.
2. [integration] After `VCS_REPO_BINDING_SQL` binds a legacy github record to a matching `FleetRepo` of its project, the record's `encryptedToken` is null.
3. [integration] After `VCS_REPO_BINDING_SQL` binds a legacy github record that had a `webhookSecret` to a matching `FleetRepo`, the record's `webhookSecret` is null.
4. [integration] After `VCS_REPO_BINDING_SQL` binds a legacy github record `ACME/App` to the `FleetRepo` `acme/app`, the record's `repoOwner` is still `ACME`.
5. [integration] A bound record whose `syncMode` was `webhook` has `syncMode` `polling` after `VCS_REPO_BINDING_SQL` runs.
6. [integration] A legacy gitlab record `Group/App` keeps a null `fleetRepoId` after `VCS_REPO_BINDING_SQL` runs on a project whose only gitlab `FleetRepo` is `group/app`.
7. [integration] A legacy github record keeps a null `fleetRepoId` after `VCS_REPO_BINDING_SQL` runs when the only `FleetRepo` with its owner and name belongs to a different project.
8. [integration] When two `FleetRepo` rows of the project match one record (`acme/app` and `ACME/App`), `VCS_REPO_BINDING_SQL` binds the record to the one with the earlier `createdAt`.
9. [integration] Applying the statements of `prisma/migrations/20270111090000_vcs_connection_repo_binding/migration.sql` (through `applyMigration`) to a scratch schema built by `scratchSchemaBefore` up to that migration, holding a legacy github record and a matching `FleetRepo`, leaves that record with the repo's id as its `fleetRepoId`.
10. [integration] Inserting a second `VcsConnection` with a null `fleetRepoId` for a project that already has a legacy record rejects with a unique violation.
11. [integration] A project holding one legacy record accepts two more `VcsConnection` rows with distinct non-null `fleetRepoId` values.
12. [integration] Deleting a `FleetRepo` deletes the `VcsConnection` whose `fleetRepoId` points at it.
13. [integration] `PrismaVcsRepository.findVcsConnectionByProjectId(projectId)` answers the project's legacy record when the project also holds a repo-bound record created earlier.
14. [integration] `PrismaVcsRepository.findVcsConnectionByProjectSlug(slug)` answers the project's legacy record when the project also holds a repo-bound record created earlier.
15. [integration] `PrismaCodeIntelRepository.findVcsConnectionByProjectId(projectId)` answers null for a project that holds only repo-bound records.

### US-002

1. [integration] `PrismaVcsRepository.findVcsConnectionByRepoId(repoId)` answers the repo-bound record whose `fleetRepo` equals `{ id, provider, owner, name, host, githubInstallationId }` of that repo, with `githubInstallationId` a `bigint`.
2. [integration] `findVcsConnectionByRepoId(repoId)` answers null for a repo that has no record.
3. [integration] `findVcsConnectionByRepoId(repoId, { lock: true })` inside a transaction answers the repo-bound record of that repo.
4. [integration] `findVcsConnectionForRepo(projectId, 'ACME', 'APP')` answers the project's github record for `acme/app`.
5. [integration] `findVcsConnectionForRepo(projectId, 'Group', 'App')` answers null when the project's gitlab record is `group/app`.
6. [integration] `findVcsConnectionForRepo(projectId, 'acme', 'app')` answers the repo-bound record when the project also holds a legacy record for `acme/app`.
7. [integration] `findVcsConnectionsByProjectId(projectId)` answers every record of the project ordered by `createdAt`.
8. [integration] `findVcsConnectionsByProjectId(projectId)` answers an empty array for a soft-deleted project.
9. [integration] `findProjectRepo(projectId, repoId)` answers `{ id, provider, owner, name, host, githubInstallationId }` for a `FleetRepo` of that project.
10. [integration] `findProjectRepo(projectId, repoId)` answers null when the repo belongs to another project.
11. [integration] `findLatestSyncLogs([a, b])` answers exactly one log per connection id, the one with the latest `startedAt`.
12. [integration] `deleteVcsConnectionById(id, otherProjectId)` answers false and leaves the row in place when `id` belongs to a different project.
13. [integration] `updateVcsConnection(projectId, { syncMode: 'off' })` leaves a repo-bound record of the same project unchanged.

### US-003

1. [unit] `GitHubAppClient.mintIssueReadToken(7n, 'app')` posts to `<api>/app/installations/7/access_tokens`.
2. [unit] The body `mintIssueReadToken(7n, 'app')` posts equals `{ repositories: ['app'], permissions: { issues: 'read', contents: 'read', pull_requests: 'read', metadata: 'read' } }`.
3. [unit] When that mint answers 422 or 403, `mintIssueReadToken` rejects with a `RepoCheckException` whose `reason` is `app_permissions_insufficient`.
4. [unit] `VcsCredentialResolver.providerFor` for a repo-bound github record with purpose `read` calls `GitHubAppClient.mintIssueReadToken` with the repo's `githubInstallationId` and `name`.
5. [unit] `providerFor` for a repo-bound github record with purpose `write` calls `GitHubAppClient.mintInstallationToken` with the repo's `githubInstallationId` and `name`.
6. [unit] `providerFor` for a repo-bound github record calls `providerForConnection` with exactly the arguments `({ provider: 'github', repoOwner: <repo owner>, repoName: <repo name> }, <minted token>, <VCS_CFG>)`.
7. [unit] `providerFor` for a repo-bound github record whose `githubInstallationId` is null rejects with a `RepoCheckException` whose `reason` is `app_not_installed`.
8. [unit] `providerFor` for a repo-bound gitlab record with purpose `read` calls `GitLabRepoCredentials.resolve` with `({ id: <repo id>, host: <repo host> }, 'read')`.
9. [unit] `providerFor` for a repo-bound gitlab record calls `providerForConnection` with exactly the arguments `({ provider: 'gitlab', repoOwner: <repo owner>, repoName: <repo name> }, <resolved token>, { gitlabApiUrl: <resolved target.apiBase> })`.
10. [unit] `providerFor` for a legacy record calls `providerForConnection` with the record, the PAT that `decryptToken(encryptedToken, VCS_CFG.encryptionKey)` answers, and `VCS_CFG`.
11. [unit] `providerFor` for a record whose `fleetRepo` is undefined (a hand-built literal) takes the legacy path and calls `providerForConnection` with the decrypted PAT.
12. [unit] `providerFor` for a legacy record rejects with a `ValidationAppException` when `VCS_CFG.encryptionKey` is unset or when its `encryptedToken` is null.
13. [unit] `VcsConnectionService.providerFor(connection, 'write')` calls `VcsCredentialResolver.providerFor` with that connection and `'write'`.
14. [unit] Compiling `Test.createTestingModule({ imports: [VcsModule] })` with its collaborators stubbed resolves `VcsCredentialResolver` as an instance of that class.
15. [unit] `providerFor` for a repo-bound gitlab record while `VCS_CFG.encryptionKey` is unset rejects with `RepoCheckException('vcs_encryption_key_missing')`.

### US-004

1. [unit] `VcsPollingService` polling a repo-bound record (a tick run through its scheduled interval callback) calls `VcsCredentialResolver.providerFor` with that record and `'read'`.
2. [unit] `VcsPollingService` polling a repo-bound record while `VCS_CFG.encryptionKey` is unset still calls `VcsCredentialResolver.providerFor` with that record and `'read'`.
3. [unit] `VcsSyncService.fullSync(project, connection)` calls `VcsCredentialResolver.providerFor` with that connection and `'read'`.
4. [unit] `VcsPrSyncService.fetchPrStatuses(...)` calls `VcsCredentialResolver.providerFor` with its connection and `'read'`.
5. [unit] `VcsManualSync.prepareSyncAll(slug)` calls `VcsCredentialResolver.providerFor` with the project's legacy record and `'read'`.
6. [unit] `VcsManualSync.prepareSyncIssue(slug, '12')` calls `VcsCredentialResolver.providerFor` with the project's legacy record and `'read'`.
7. [unit] `VcsManualSync.syncPr(slug)`, with a real `VcsPrSyncService` over a stubbed resolver, calls `VcsCredentialResolver.providerFor` with the project's legacy record and `'read'`.
8. [unit] `VcsLinkExtractorService.extractLinksFromPr(...)` calls `VcsCredentialResolver.providerFor` with the given connection and `'read'`.
9. [unit] `VcsConnectionService.testConnection(...)` calls `VcsCredentialResolver.providerFor` with the project's legacy record and `'read'`.
10. [unit] `VcsLinkExtractorService.extractLinksFromPr` for a repo-bound gitlab record on host `https://gitlab.example.com` writes a branch link whose URL starts with `https://gitlab.example.com/`.
11. [unit] When `providerFor` rejects with `RepoCheckException('app_permissions_insufficient')` during a poll, `VcsPollingService` writes a `VcsSyncLog` whose `errorMessage` contains `app_permissions_insufficient`.
12. [unit] When `providerFor` rejects with `RepoCheckException('gitlab_credentials_missing')` during a poll, `VcsPollingService` writes a `VcsSyncLog` whose `errorMessage` contains `gitlab_credentials_missing`.
13. [unit] When `providerFor` rejects with `RepoCheckException('vcs_encryption_key_missing')` during a poll of a repo-bound gitlab record, `VcsPollingService` writes a `VcsSyncLog` whose `errorMessage` contains `vcs_encryption_key_missing`.
14. [unit] `VcsCredentialResolver.urlsFor` for a repo-bound gitlab record with host `https://gitlab.example.com/` answers `{ gitlabApiUrl: 'https://gitlab.example.com/api/v4' }`.

### US-005

1. [unit] `VcsConnectionService.findForTicket(projectId, 'acme/app#12')` answers what `findVcsConnectionForRepo(projectId, 'acme', 'app')` answers.
2. [unit] `findForTicket(projectId, 'group/sub/app#3')` calls `findVcsConnectionForRepo` with owner `group/sub` and name `app`.
3. [unit] `findForTicket(projectId, null)` answers the project's only active record when `findVcsConnectionsByProjectId` answers exactly one active record.
4. [unit] `findForTicket(projectId, null)` answers null when the project has two active records.
5. [unit] `findForTicket(projectId, null)` answers null when the project has no record.
6. [unit] `findForTicket(projectId, '12')` answers the project's only active record when it has exactly one.
7. [unit] `TicketTransitionsService.verify(projectSlug, ticketRef, commentBody, principal)` moving a ticket with `externalVcsId` `acme/app#12` to VERIFIED (fleet ownership and existing PR links stubbed absent) calls `findForTicket` with the ticket's project id and `acme/app#12`.
8. [unit] That `verify` call calls `VcsConnectionService.providerFor` with the record `findForTicket` answered and `'write'`.
9. [unit] When `findForTicket` answers null, the `verify` call calls no `providerFor` and `createPrForTicket` answers false through its existing no-PR path (debug log).
10. [unit] When the chosen record is repo-bound and `VCS_CFG.encryptionKey` is unset, the `verify` call still calls `providerFor`.
11. [unit] `retryPrLink` with a payload naming `repoOwner` `acme` and `repoName` `app` calls `findForRepo` with the payload's project id, `acme` and `app`.
12. [unit] That `retryPrLink` call calls `providerFor` with the record `findForRepo` answered and `'write'`.
13. [unit] `retryPrLink` with a payload naming `acme`/`app` while `VCS_CFG.encryptionKey` is unset and `findForRepo` answers a repo-bound record still calls `providerFor`.
14. [unit] `retryPrLink` with a payload that names no `repoOwner` calls `providerFor` with the record `getFullByProject(payload.projectId)` answers and `'write'`.
15. [unit] `retryPrLink` rejects with an error whose message contains `does not match the recorded PR repository` when `findForRepo` answers null.

### US-006

1. [integration] `GET /projects/:slug/vcs/repo-imports` as a member holding `vcs.connection.read` answers exactly the ids of the project's repo-bound records.
2. [integration] An entry of that answer carries `lastSync` equal to its record's newest `VcsSyncLog`.
3. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId` with body `{}`, when no approval policy requires approval for `vcs.connection.create`, answers 201.
4. [integration] That call stores a record whose `fleetRepoId` is `repoId`.
5. [integration] A record created by `POST /projects/:slug/vcs/repo-imports/:repoId` has a null `encryptedToken`.
6. [integration] When the project's legacy record names the repo `acme/app` as `ACME/App`, the record `POST /projects/:slug/vcs/repo-imports/:repoId` creates for that repo has `repoOwner` `ACME`.
7. [integration] A record created by `POST /projects/:slug/vcs/repo-imports/:repoId` with body `{}` has `syncMode` `polling`.
8. [integration] A record created by `POST /projects/:slug/vcs/repo-imports/:repoId` with body `{}` has `pollingIntervalMs` equal to `VCS_CFG.defaultPollingIntervalMs`.
9. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId`, when an approval policy requires approval for `vcs.connection.create`, answers 202.
10. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId` for a `repoId` of another project, or for a nonexistent repo, while an approval policy requires approval for `vcs.connection.create`, answers 404 (not 202).
11. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId` for a repo that already has a record answers 409.
12. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId` with body `{ syncMode: 'webhook' }`, or any `syncMode` outside `off`/`polling`, answers 400.
13. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId` with body `{ pollingIntervalMs: 86400001 }` or `{ pollingIntervalMs: 59999 }` answers 400.
14. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId` by a caller holding `vcs.connection.read` but not `vcs.connection.create` answers 403.
15. [integration] After `POST /projects/:slug/vcs/repo-imports/:repoId` creates a record, an audit entry with key `vcs.connection.create` exists for that record's id.

### US-007

1. [integration] `PATCH /projects/:slug/vcs/repo-imports/:repoId` with `{ allowedAuthors: ['alice'] }` stores `allowedAuthors` `["alice"]` on the repo's record.
2. [integration] `PATCH /projects/:slug/vcs/repo-imports/:repoId` with `{ syncMode: 'off' }` stores `syncMode` `off` on the repo's record.
3. [integration] `PATCH /projects/:slug/vcs/repo-imports/:repoId` with `{ pollingIntervalMs: 59999 }` or `{ pollingIntervalMs: 86400001 }` answers 400.
4. [integration] `PATCH /projects/:slug/vcs/repo-imports/:repoId` for a repo of this project with no record answers 404.
5. [integration] `PATCH /projects/other-slug/vcs/repo-imports/:repoId`, where `repoId` and its record belong to a different project, while an approval policy requires approval for `vcs.connection.update`, answers 404 (not 202).
6. [integration] After a `PATCH`, an audit entry with key `vcs.connection.update` exists for the record's id.
7. [integration] `DELETE /projects/:slug/vcs/repo-imports/:repoId` answers 204 and the repo's record no longer exists.
8. [integration] After that delete, the project's legacy record still exists.
9. [integration] `DELETE /projects/:slug/vcs/repo-imports/:repoId` for a repo of this project with no record answers 404.
10. [integration] `DELETE /projects/other-slug/vcs/repo-imports/:repoId`, where `repoId` and its record belong to a different project, answers 404 and the record still exists.
11. [integration] After a `DELETE`, an audit entry with key `vcs.connection.delete` exists for the deleted record's id.
12. [unit] `VcsRepoImportService.create`, run inside a transaction, calls `VcsPollingService.refreshConnectionSchedule` with the new record's id only after that transaction commits.
13. [unit] `VcsRepoImportService.update`, run inside a transaction, calls `VcsPollingService.refreshConnectionSchedule` with the record's id only after that transaction commits.
14. [unit] `VcsRepoImportService.delete` calls `VcsPollingService.unschedulePolling` with the deleted record's id after the transaction commits.
15. [integration] An approved `PATCH` or `DELETE` whose pinned record was deleted, or deleted and recreated, before it executes answers 404, writes nothing, and leaves any replacement record (and its `syncMode`) unchanged.

### US-008

1. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId/sync` for a repo of this project with no record answers 404.
2. [integration] `POST /projects/other-slug/vcs/repo-imports/:repoId/sync`, where `repoId` and its record belong to a different project, while an approval policy requires approval for `vcs.sync.all`, answers 404 (not 202).
3. [unit] `VcsManualSync.syncAllForRepo(slug, repoId, connectionId)` calls `VcsCredentialResolver.providerFor` with the repo-bound record of `repoId` and `'read'`.
4. [unit] `VcsManualSync.prepareSyncAllForRepo(slug, repoId, connectionId)` calls `VcsCredentialResolver.providerFor` with the repo-bound record of `repoId` and `'read'`.
5. [unit] `prepareSyncAllForRepo(slug, repoId, connectionId)` with `VCS_CFG.encryptionKey` unset still calls `VcsCredentialResolver.providerFor`.
6. [unit] The import `prepareSyncAllForRepo` prepares passes to `VcsSyncService.syncIssues` only the fetched issues whose `authorLogin` is in the record's `allowedAuthors`.
7. [unit] The import `prepareSyncAllForRepo` defers stops with a `VcsTargetDriftError` when `findVcsConnectionByRepoId(repoId, { lock: true })` answers a record whose `allowedAuthors` differ from the captured one.
8. [integration] `POST /projects/:slug/vcs/repo-imports/:repoId/sync`, when no approval policy requires approval for `vcs.sync.all` and `VcsCredentialResolver` is overridden to answer a provider whose `fetchIssues` answers one issue numbered 5, creates one ticket whose `externalVcsId` is `<record repoOwner>/<record repoName>#5`.
9. [integration] That sync writes one `VcsSyncLog` for the record with `syncType` `manual` and `issuesSynced` 1.
10. [unit] `VcsConnectionService.getRepoRecord(projectId, repoId, connectionId)` rejects with a `NotFoundAppException` when the repo's record has an id other than `connectionId`.

### US-009

1. [unit] `useRepoImports(() => 'demo').load()` issues `GET /projects/demo/vcs/repo-imports`.
2. [unit] Without `vcs.connection.read`, the Repositories page issues no `GET …/vcs/repo-imports`.
3. [unit] With `vcs.connection.read` held, a repo whose record has `syncMode` `polling` renders its Issue import switch checked.
4. [unit] A repo whose record has `syncMode` `off` renders its switch unchecked.
5. [unit] Turning on the switch of a repo without a record calls `useRepoImports().create` with that repo's id and `{ syncMode: 'polling' }`.
6. [unit] Turning on the switch of a repo whose record is `off` calls `useRepoImports().update` with that repo's id and `{ syncMode: 'polling' }`.
7. [unit] Turning off the switch of a repo whose record polls calls `useRepoImports().update` with that repo's id and `{ syncMode: 'off' }`.
8. [unit] The switch of a repo without a record is disabled when the caller lacks `vcs.connection.create`.
9. [unit] The switch of a repo with a record is disabled when the caller lacks `vcs.connection.update`.
10. [unit] When `create` answers a pending approval for `vcs.connection.create` (as `pendingApproval` reads it), the page shows the `vcs.repoImport.pending` toast and the `imports` ref stays unchanged.
11. [unit] When `update` rejects for a polling record whose switch was turned off, the switch returns to checked; when `create` rejects while enabling a repo with no record, that switch returns to unchecked.
12. [unit] When `create` or `update` rejects, the page shows the `vcs.repoImport.failed` toast.
13. [unit] When the imports `GET` rejects, each repo row shows the `vcs.repoImport.loadFailed` text.
14. [unit] When the imports `GET` rejects, each repo row's switch is disabled.
15. [unit] When `update` answers a pending approval for `vcs.connection.update`, the page shows the `vcs.repoImport.pending` toast and the `imports` ref stays unchanged.

### US-010

1. [unit] Sync now on a repo with a record, for a caller holding `vcs.sync.all`, calls `useRepoImports().sync` with that repo's id.
2. [unit] A caller lacking `vcs.sync.all` sees no Sync now button.
3. [unit] When `sync` rejects, the page shows the `vcs.repoImport.failed` toast.
4. [unit] When `sync` answers a pending approval for `vcs.sync.all`, the page shows the `vcs.repoImport.pending` toast.
5. [unit] A record whose `lastSync.errorMessage` is `app_permissions_insufficient` renders that text in its repo row.
6. [unit] A record whose `lastSyncedAt` is null renders the `vcs.repoImport.never` text in its repo row.
7. [unit] On a repo with a record, a caller lacking `vcs.connection.update` sees no Settings button.
8. [unit] `RepoImportDialog` saved with interval `15` minutes and authors `alice, bob` emits `submit` with `{ pollingIntervalMs: 900000, allowedAuthors: ['alice', 'bob'] }`.
9. [unit] `RepoImportDialog` saved with an interval of `0` minutes shows a validation message.
10. [unit] `RepoImportDialog` saved with an interval of `0` minutes emits no `submit`.
11. [unit] When `FleetRepoImportDialog` emits `submit` with `{ pollingIntervalMs: 900000, allowedAuthors: ['alice'] }` for a repo with a record, the page calls `useRepoImports().update` with that repo's id and that body.
12. [unit] When `FleetRepoImportDialog` emits `submit` for a repo without a record, the page calls `useRepoImports().create` with that repo's id and the emitted body.

### US-011

1. [unit] `SettingsVcsCard` with `connection` null renders a link to `/demo/repos`.
2. [unit] `SettingsVcsCard` with a legacy connection renders its `repoOwner/repoName`.
3. [unit] `SettingsVcsCard` with a legacy connection renders the `vcs.legacy.moved` note with a link to `/demo/repos`.
4. [unit] `SettingsVcsCard` with a legacy connection renders no input element.
5. [unit] `SettingsVcsCard` renders the Delete button when the caller holds `vcs.connection.delete`.
6. [unit] `SettingsVcsCard` renders no Delete button when the caller lacks `vcs.connection.delete`.
7. [unit] Confirming Delete sends `DELETE /projects/demo/vcs`.
8. [unit] After the confirmed delete resolves, `SettingsVcsCard` emits `changed`.
9. [unit] Declining the Delete confirmation sends no request.
10. [unit] When the delete answers a pending approval for `vcs.connection.delete`, `SettingsVcsCard` emits no `changed`.
11. [unit] The settings page mounted with a fetched legacy connection passes that connection to `SettingsVcsCard`.
12. [unit] The settings page renders no webhook secret panel.
13. [unit] The project dashboard renders no Import issue button when `GET /projects/demo/vcs` answers 404.
14. [unit] The project dashboard renders the Import issue button when `GET /projects/demo/vcs` answers a legacy record.
15. [unit] The project dashboard renders no Import issue button when `GET /projects/demo/vcs` answers 403 or fails for any other reason.

### US-012

1. [integration] `DELETE /projects/:slug/vcs` deletes a legacy record seeded through `seedVcsConnection`.
2. [integration] `GET /projects/:slug/vcs` answers the legacy record seeded through `seedVcsConnection`, without its token.

### US-013

1. [cli] `koda vcs status` calls the generated `vcsControllerGetConnection` with the project slug.
2. [cli] `koda vcs sync` calls the generated `vcsControllerSyncAll` with the project slug.
