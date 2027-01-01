# SPEC: The operator reports work that waits for a release or a deployment

UI impact: changes

## Summary

koda watches the repositories that have opted in. It reports commits on the default branch that have waited too long for a stable release, and environments that still run an older version than the latest stable release. Both are findings on the Operator page and a section of their own in the daily digest. koda never releases or deploys anything.

## Motivation

Finished work is easily forgotten between merge and release, and between release and deployment. Today a person compares the tags with the default branch and asks each environment for its version by hand. On 2027-01-01 koda itself had 14 commits waiting since v0.7.0.

## Design

### Background

Applies to: background.

This is the sixth slice of the always-on operator: rules on a schedule, no model. The owner decided on 2027-01-01: a repository is watched only when its switch is on, off by default, with a number of days that is 7 at first; only stable versions count as a release, so work that is only in a canary or a release candidate still waits; and koda's own health route says its version, so koda can watch its own environment.

GitHub was asked the same day. `GET /repos/{owner}/{repo}/compare/{tag}...{branch}?per_page=1` answers the number of commits as `total_commits`, the oldest of them as the only entry of `commits`, and the commit of the tag as `base_commit`. The App's existing read permission is enough.

### The version in koda's health answer (US-001)

`GET /health` and `GET /health/live` answer `version` beside `status` and `timestamp`: the `version` of the file `package.json` in the working directory of the process, read once when the module starts, or null when the file cannot be read or has no text there. In the image that file is the one of `apps/api`. A 503 stays as it is.

### Versions (US-002, US-006, US-007)

`apps/api/src/fleet/release-watch/release-version.ts` holds pure functions:

- `parseVersion(text: string): ReleaseVersion | null` takes an optional `v`, three numbers of at most 9 digits with dots between them, and optionally `-<prerelease>` and then `+<build>`, each at most 60 letters, digits, dots and hyphens. Surrounding spaces are dropped first. Everything else is null.
- `latestStableTag(names: readonly string[]): string | null`: the name with the highest version among those that parse, without a prerelease. Numbers are compared as numbers. Null when there is none.
- `isBehind(version: ReleaseVersion, release: ReleaseVersion): boolean`: true when its three numbers are lower, or are equal and only `version` has a prerelease. The build part is ignored.

### Reading releases on GitHub (US-002)

New `GithubReleasesClient` in `apps/api/src/fleet/release-watch/github-releases.client.ts`, built on `FleetHttpClient` like `GithubCiRunsClient`:

```ts
export interface UnreleasedFacts { commits: number; oldestAt: Date | null; taggedAt: Date }

listTagNames(token: string, owner: string, name: string): Promise<string[]>;
compareWithTag(token: string, owner: string, name: string, tag: string, branch: string): Promise<UnreleasedFacts>;
```

- `listTagNames` reads `/tags` with `per_page=100`, at most `TAG_PAGES_MAX`, 20, pages. A full last page is a `provider_error`, because the highest version could be missing.
- `compareWithTag` sends `GET /repos/{owner}/{name}/compare/{tag}...{branch}?per_page=1`, with the tag and the branch encoded, and answers `commits` from `total_commits`. `oldestAt` is the committer date of the only entry of `commits`, null when `total_commits` is 0. `taggedAt` is the committer date of `base_commit`.

An answer of 403 rejects with `app_permissions_insufficient`, any other unexpected status or shape with `provider_error`, both as `RepoCheckException`. No message holds the token. The token comes from the existing `mintReadOnlyToken`.

### The tables (US-003, US-004, US-006, US-007, US-008)

One migration, `20270305120000_release_watch`, in US-003. It adds to `FleetRepo`: `releaseWatch Boolean @default(false)`, `releaseWatchDays Int @default(7)` and `releaseWatchEnabledAt DateTime?`, and two tables:

- `FleetRepoRelease`, what koda last saw: `repoId` (primary key, relation to `FleetRepo`, cascade), `tag String?`, `taggedAt DateTime?`, `unreleasedCommits Int`, `oldestUnreleasedAt DateTime?`, `checkedAt DateTime`.
- `FleetEnvironment`: `id` (cuid), `repoId` (relation, cascade), `name`, `url`, `versionField @default("version")`, `watchedFrom DateTime`, `version String?`, `readAt DateTime?`, `behindSince DateTime?`, `createdAt`, `updatedAt`. Unique `[repoId, name]`.

### The switch of a repository (US-003)

`PATCH /fleet/repos/:id/release-watch` with `{ enabled: boolean, days?: number }`, built like the route `ci-rerun`: the new global key `fleet.repo.release.watch`, through the approval gate with the variant `rest:fleet-repos.release-watch`. The key has the risk the catalog derives from the prefix `fleet.repo.`, `high`, so an agent's request needs an approval by default. `FleetReposService.configureReleaseWatch(principal, id, dto)`:

- `days` is an integer from 1 to 90. Without it the stored number stays. With `enabled: false` it is checked and otherwise ignored.
- Enabling needs a GitHub repository with an App installation, else 422 with the reason `github app required`, as a `ReleaseWatchException`, `fleet.releaseWatch` in both languages.
- Switching on stores `releaseWatchEnabledAt` now and deletes the repository's `FleetRepoRelease`, and sets `version`, `readAt` and `behindSince` of its environments to null, so nothing old is reported. Switching off stores null there and keeps the rest. Changing only the days keeps `releaseWatchEnabledAt`.
- A request that changes nothing writes nothing and records nothing. Else one audit entry with the key, resource type `fleet-repo`, the repository's project and the summary `release watch on, <n> days` or `release watch off`, in the transaction of the write, which locks the row with `lockById`.

`FleetRepoDto` gains `releaseWatch: boolean` and `releaseWatchDays: number`.

### Environments (US-004)

An environment is a place where a repository's release runs, with an address that answers its version. Routes, built like those of the heartbeats, in `FleetEnvironmentsController`:

| Route | Key | Gated |
|---|---|---|
| `GET /fleet/environments` | `fleet.environment.read` | no |
| `POST /fleet/environments` | `fleet.environment.create` | yes |
| `PATCH /fleet/environments/:id` | `fleet.environment.update` | yes |
| `DELETE /fleet/environments/:id` | `fleet.environment.delete` | yes |

All four keys are global. The body of a create is `{ repoId, name, url, versionField? }`; a patch takes any of the last three. After trimming, `name` has 1 to 80 characters and `url` 1 to 500. `versionField` is one to five names of letters, digits, hyphens and underscores with dots between them, at most 100 characters, and `version` without one. The repository must be on GitHub with an App installation, else 422 with the reason `github app required`, as a `FleetEnvironmentException`. A name that the repository already has, and the 101st environment of the installation, are a 409. An unknown environment or repository is a 404. The texts are under `fleet.environment` in both languages. A create takes a quota lock before it counts, as the heartbeats do.

The validation of the body, on a create and on a patch, refuses with a 400, before the approval gate, an address that does not parse as an `http` or `https` URL or that has a user name or a password. So no approval request ever stores one. Any other address is kept in the approval request and answered by the list, so it must hold no secret.

The address is checked with `OutboundUrlGuard.checkUrl`, the guard of the outgoing webhooks, on a create and when a patch changes it. A refusal is a 400 that names the reason. So a private address or plain `http` needs an entry in `WEBHOOK_ALLOWED_HOSTS`. To make the guard reachable, `DnsResolver` and `OutboundUrlGuard` move to a new `OutboundGuardModule` in `apps/api/src/webhook/outbound/`, which exports the guard and which `WebhookModule` imports. `FleetModule` imports `FleetEnvironmentsModule`.

A create sets `watchedFrom` now. A patch that changes `url` or `versionField` sets `watchedFrom` now and `version`, `readAt` and `behindSince` to null. Each write has one audit entry with its key, resource type `fleet-environment` and the repository's project. The address is in no audit summary and no log line.

`FleetEnvironmentDto` is `{ id, repoId, repo, name, url, versionField, version, readAt, releaseTag, watching }`: `repo` is `<owner>/<name>`, `releaseTag` the tag koda last saw or null, `watching` the switch of the repository. The list is ordered by `repo`, then `name`, and leaves out projects that are deleted.

### Reading a version (US-005)

New `EnvironmentVersionClient` in `apps/api/src/fleet/release-watch/environment-version.client.ts`:

```ts
export type VersionRead = { version: string } | { error: 'blocked' | 'unreachable' | 'no_version' };
read(url: string, versionField: string): Promise<VersionRead>;
```

It never rejects. It sends one `GET` with the native `http` or `https` module, `accept: application/json`, no credentials, a limit of 5 seconds for the whole exchange and at most 65536 bytes of body. Before the request it calls `assertStaticTarget` of the guard, and the request uses `createLookup` of the guard, so every resolved address is checked when the connection is made.

| What happens | Answer |
|---|---|
| The guard refuses the address, before or while connecting | `blocked` |
| No answer, too slow, any status but 200 (a redirect is not followed), or a longer body | `unreachable` |
| A body that is not JSON, without a text at the field, or with a text that `parseVersion` refuses | `no_version` |
| Else | the trimmed text |

The field is walked through own properties of objects only. The body and the address are never logged or stored: the log line has the environment's id and the error word.

### Watching releases (US-006, US-007)

New `ReleaseWatchPoller` in `apps/api/src/fleet/release-watch/release-watch.poller.ts`, `@SystemWriter('system.release.watch')`, a timer of its own like `CiRunPoller`: every `releasePollSec`, not with `sweepEnabled` false, and never two passes at once. It works by rules only and calls no model. `IFleetConfig` gains `releasePollSec` from `FLEET_RELEASE_POLL_SEC`, 900 when absent, validated in `env.validation.ts` from 300 to 21600, so that a healthy environment is read several times in the 24 hours of the unread rule. Its writes are bookkeeping under the new reason `fleet.release-watch`.

`poll(now)` reads the watched repositories, those with the switch on, on GitHub, with an installation and a project that is not deleted, by id in pages of 50, and handles them one after the other. At most 20 pages are read in one pass; the next pass goes on after the last repository read. For one repository:

1. Mint a read-only token and read the tag names.
2. With a latest stable tag, by `latestStableTag`, compare it with the repository's `defaultBranch`.
3. In one transaction, lock the repository's row, and store the `FleetRepoRelease` with `checkedAt` now. Without a stable tag the row has a null tag and 0 commits. When the switch is off by then, or `releaseWatchEnabledAt` has another value than when it was read, nothing is written.

The store is `IReleaseWatchRepository` behind `RELEASE_WATCH_REPOSITORY`, private to its modules as in `CiRunsCoreModule` and `CiRunsModule`: `ReleaseWatchCoreModule` has no forge client, `ReleaseWatchModule` has the clients and the poller. `FleetModule` imports `ReleaseWatchModule` (US-006); `ReleaseWatchModule` imports `OutboundGuardModule` and provides `EnvironmentVersionClient` (US-007).

### Watching environments (US-007)

In the same pass, after the release of a repository was stored, each of its environments is read with `EnvironmentVersionClient`, one after the other, also when GitHub could not be read.

- An error changes nothing in the row. The poller logs the environment's id and the error word. The body and the address are never logged or stored by a read.
- A version is stored with `readAt` now. `behindSince` becomes null when there is no stable tag or the version is not behind it, by `parseVersion` and `isBehind`. When it is behind, `behindSince` keeps its value, or becomes the earlier of `taggedAt` and now when it is null. So a second release does not start the days again.
- The write is one transaction that locks the repository's row. Nothing is written when the switch is off, when `releaseWatchEnabledAt` has another value than when the pass read it, or when the environment is gone or has another `url` or `versionField`. The stored release and `behindSince` are read inside that transaction.

The tag is the stored one, so a pass that could not read GitHub compares with the last known release. Without a stored `FleetRepoRelease` only `version` and `readAt` are stored.

### The checks (US-008)

`ATTENTION_KINDS` gains `work_unreleased` and `release_undeployed` at its end, and with them the operator gains two checks. The digest calls them `Unreleased work` and `Undeployed releases`. `SUBJECT_TYPES` gains `repo` and `environment`.

New `ReleaseWatchReader`, `read(projectId: string | null, now: Date): Promise<{ unreleased: UnreleasedWork[]; undeployed: UndeployedRelease[]; partial: boolean }>`, in `ReleaseWatchCoreModule`, which `DashboardModule` imports. It reads watched repositories only, as `poll` defines them: the switch is on, on GitHub, with an installation and a project that is not deleted. Each list has at most `RELEASE_ITEMS_MAX`, 200, entries, the oldest first. With `days` the repository's `releaseWatchDays`:

- A repository is **unreleased** when its stored tag is not null, it has at least one unreleased commit, and `oldestUnreleasedAt` is at least `days` days ago.
- An environment is **unread** when the latest of `readAt`, `watchedFrom` and the repository's `releaseWatchEnabledAt` is at least 24 hours ago.
- An environment is **behind** when it is not unread, `behindSince` is at least `days` days ago, and the repository has a stored `FleetRepoRelease` with a tag.

`partial` is true when a list has 200 entries, or when a watched repository was not checked for three times `releasePollSec`, counted from `releaseWatchEnabledAt` while it has no stored row. Then neither check closes a finding.

`FleetDashboardService` takes the reader as a further constructor parameter, the last one, and reads it in both scopes; a read that rejects fails the whole read. `AttentionInput` gains `releaseWatch`, the two lists. All items are warnings:

| | `work_unreleased` | `release_undeployed` |
|---|---|---|
| Key | `work_unreleased:<repo id>` | `release_undeployed:<environment id>` |
| Subject type, id | `repo`, the repository | `environment`, the environment |
| Subject name | `<owner>/<name>` | `<environment> of <owner>/<name>` |
| Project slug | of the repository's project | of the repository's project |
| Since | `oldestUnreleasedAt` | `behindSince`, or the time the unread rule counts from |
| New field | `release?: { tag: string; commits: number; url: string }` | `environment?: { state: 'behind' \| 'unread'; version: string \| null; tag: string \| null }` |

`url` is `https://github.com/<owner>/<name>/compare/<tag>...<default branch>`, with the tag and the branch encoded. The address of an environment is in no item.

### The digest (US-009)

A new section `Waiting on you` comes between `Needs you` and `What ran`, for users who hold `fleet.operator.read` globally. It lists the open findings of the two checks, of projects that are not deleted, by `openedAt` with the oldest first, at most 5 and then `- and <n> more`:

- `- Unreleased: acme/web, 14 commits since v0.7.0, waiting 9 days`, with `1 commit` and `1 day` in the singular
- `- Not deployed: production of acme/web runs 0.6.0, latest is v0.7.0`
- `- No version: production of acme/web could not be read`

The days are whole days from the item's `since` to the end of the period. The `Operator` section leaves these two checks out of its counts and its list, so nothing is said twice. The checks are called `Unreleased work` and `Undeployed releases`. A digest in minimal text stays as it is.

### The mock (US-010, US-011, US-012)

The mock is `.nax/features/operator-release-watch/mocks/release-watch.html`. Where the mock and this text differ, this text decides. Every new text is an i18n key in `i18n/locales/en.json` and `i18n/locales/zh.json`.

### The switch in the web (US-010)

New `RepoReleaseWatch.vue`, built like `RepoCiRerun.vue`, on `/admin/fleet/repos` and on the project's page of repositories, at the same places and under the same conditions, with the key `fleet.repo.release.watch`. Label `Report unreleased work`. While the switch is on, a number field `Days to wait`, 1 to 90, and a button `Save` follow it. Switching sends `PATCH /fleet/repos/<id>/release-watch` with `{ enabled }`; saving sends it with `{ enabled: true, days }`. The repository answers `releaseWatch` and `releaseWatchDays`. A number outside the range shows an error and sends nothing. The hint says that koda reports commits that wait longer than this for a stable release, and environments that run an older one, and that it never releases or deploys.

### Environments in the web (US-011)

New section `Environments` on the Operator page, after the heartbeats, in `EnvironmentList.vue` and `EnvironmentForm.vue`, built like `HeartbeatList.vue` and `HeartbeatForm.vue`. It is shown to users with `fleet.environment.read`; adding, editing and deleting need `fleet.environment.create`, `fleet.environment.update` and `fleet.environment.delete`. The routes are `GET` and `POST /fleet/environments`, and `PATCH` and `DELETE /fleet/environments/:id`.

A row shows the name, the repository, the version or `Not read yet`, the latest release, when it was last read, and `Not watched` when `watching` is false. The form asks for the repository, out of the GitHub repositories with an installation among those `useFleetRepos` lists, the name, the address and the field. An edit does not offer the repository. The hint of the address says that it must hold no secret. When the repositories cannot be listed, the form shows the refusal and cannot be submitted. Deleting asks first.

### The findings in the web (US-012)

- The web's own `ATTENTION_KINDS` and its subject types, in `lib/fleet-dashboard-types.ts`, gain the new values.
- `attentionMessage` words `work_unreleased` with the number of commits, the tag and the age, and `release_undeployed` by its state: the version and the latest tag, or that koda could not read a version. An unknown state needs attention, like the other kinds.
- `attentionLink` answers `release.url` for a `repo`, only when it begins with `https://`, and `/admin/operator` for an `environment` in the global scope, else null.
- Both checks have a name and a sentence. All of it is in both languages.

### The CLI (US-013)

`koda fleet status` words `work_unreleased` with the number of commits and the tag of `release`, and `release_undeployed` by the `state` of `environment`: at `behind` the version and the latest tag, at `unread` that koda could not read a version.

### Failure Handling

Applies to: US-006, US-007, US-008.

- When GitHub cannot be read for one repository, the error is logged as a warning without the token, its stored row stays as it is, and the pass goes on (US-006).
- When the version of an environment cannot be read, the row stays as it is, and after 24 hours without a version the environment is reported as unread (US-007, US-008).
- When storing an environment fails, the error is logged with the environment's id and the error's name only, and the pass goes on (US-007).
- When a repository cannot be checked for three intervals, both checks are partial and their findings stay open (US-008).

### Integration

Applies to: US-001, US-003, US-004, US-006, US-008, US-009.

Symbols this feature changes. The baselines only locate the code:

- **`HealthController`**. Baseline: one constructor parameter. Target: a provider of the version as the second (US-001).
- **`IFleetRepoRepository`**. Target: also `updateReleaseWatch(id, { releaseWatch, releaseWatchDays, releaseWatchEnabledAt, forgetRelease })`; with `forgetRelease` it deletes the repository's `FleetRepoRelease` and sets `version`, `readAt` and `behindSince` of its environments to null (US-003).
- **`WebhookModule`**. Baseline: provides `DnsResolver` and `OutboundUrlGuard`. Target: imports `OutboundGuardModule` (US-004).
- **`NEW_KEY_SCOPES`**. Target: also `fleet.repo.release.watch` (US-003) and the four keys of the environments (US-004) with `global`, and `system.release.watch` with `any` (US-006).
- **`BOOKKEEPING_REASONS`**. Target: also `fleet.release-watch` (US-006).
- **`FleetDashboardService`**. Baseline: nine constructor parameters. Target: `ReleaseWatchReader` as the tenth (US-008).
- **`AttentionInput`**. Target: also `releaseWatch` (US-008).
- **`ITelegramDigestRepository`**. Target: also `waitingFindings(limit)`, which answers at most `limit` items and the total; `findingCounts` and `openFindings` leave the two checks out (US-009).

Used as they are: `FleetHttpClient`, `RepoCheckException`, `mintReadOnlyToken`, `OutboundUrlGuard`, `ApprovalRouteGate`, `AuditRecorder`, `bookkeeping`, `runAsSystemWriter`, `planFindings`, `extractApiError`.

## Out of Scope

- Releasing, tagging, publishing or deploying anything.
- GitLab repositories. The switch and an environment are refused for them.
- Release tags of one package in a monorepo, such as `web@1.2.0`, and version numbers that are not three numbers.
- Judging which commits matter. A commit that only changes documents counts like any other.
- Repositories without a stable release tag. They are watched and never reported as unreleased.
- A separate number of days per environment. The repository's number holds for both checks.
- Environments whose address needs credentials or a request header, and addresses that answer anything but JSON.
- Logging in to a cluster or a server, and reading a version from an image registry.
- A new setting for allowed addresses. The entries of `WEBHOOK_ALLOWED_HOSTS` count for both uses.
- An immediate notification for these findings. The page and the digest show them.
- A web page or a CLI command for a single environment, and CLI commands that change the switch or an environment.
- Processes and containers that a job left behind.
- Editing `.nax/`, the guides and the changeset file. A person does that after the run, no story does.
- US-001 only: hiding the version from people who are not signed in. The health routes are public and the owner accepted it.
- US-006 only: more than one API process running the poller. Each pass stores the same facts again.
- US-006 only: a commit whose committer date is older than its merge. It counts from its own date.

## Stories

Thirteen stories, one capability: work that waits for a release or a deployment is noticed, shown and put in the digest.

### US-001: Say koda's version in the health answer

Workdir: `apps/api`

No dependencies.

Add the field to both routes. Run `bun run generate:spec` at the repository root.

### US-002: Read releases and compare versions

Workdir: `apps/api`

No dependencies.

Add the version functions and the client.

### US-003: Switch the release watch on for a repository

Workdir: `apps/api`

No dependencies.

Add the migration with all of its parts, the route, the key and the two fields of the answer. Run `bun run generate:spec` at the repository root.

### US-004: Manage environments

Workdir: `apps/api`

Depends on US-003.

Add the guard's module, the store, the service and the four routes with their keys. Run `bun run generate:spec` at the repository root.

### US-005: Read the version of an environment

Workdir: `apps/api`

Depends on US-002, US-004.

Add the client.

### US-006: Watch the releases of a repository

Workdir: `apps/api`

Depends on US-002, US-003.

Add the store, the poller with its timer, its setting and its system key, and the two modules.

### US-007: Watch the environments of a repository

Workdir: `apps/api`

Depends on US-004, US-005, US-006.

Add reading and storing the versions to the pass.

### US-008: Report waiting work

Workdir: `apps/api`

Depends on US-007.

Add the reader, the two kinds with their items, and their names in the digest. Run `bun run generate:spec` at the repository root.

### US-009: Put waiting work in the digest

Workdir: `apps/api`

Depends on US-008.

Add the section and take the two checks out of the section of the operator.

### US-010: Switch the release watch on in the web

Workdir: `apps/web`

Depends on US-003.

Add the component, the call and the words in both languages.

### US-011: Manage environments in the web

Workdir: `apps/web`

Depends on US-004.

Add the section, the form, the calls and the words in both languages.

### US-012: Show waiting work on the Operator page

Workdir: `apps/web`

Depends on US-008.

Add the words and the links in both languages.

### US-013: Word waiting work in the CLI

Workdir: `apps/cli`

Depends on US-008.

Run `bun run generate:cli` at the repository root before the work, so that the types know the new fields.

### Context Files

**US-001**
- `apps/api/src/health/health.controller.ts` — the two routes
- `apps/api/src/health/health.module.ts` — its providers

**US-002**
- `apps/api/src/fleet/ci-runs/github-ci-runs.client.ts` — such a client, its headers and its errors
- `apps/api/src/fleet/git-broker/fleet-http-client.ts` — what a request answers and when it rejects

**US-003**
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — `configureCiRerun` is the model
- `apps/api/src/fleet/repos/fleet-repos.controller.ts` — the route `ci-rerun`
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts` — the writes of a switch; the gated command is in `fleet-repo-route.commands.ts` beside it
- `apps/api/src/permissions/catalog.ts` — key scopes and the risk
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts` — the record and the repository; the answer is in `dto/fleet-repo.dto.ts` beside it

**US-004**
- `apps/api/src/fleet/heartbeats/heartbeats.controller.ts` — such routes; the service and the gated commands are beside it
- `apps/api/src/fleet/heartbeats/prisma-heartbeat.repository.ts` — such a store
- `apps/api/src/webhook/webhook.module.ts` — who provides the guard today
- `apps/api/src/webhook/outbound/outbound-url-guard.ts` — the guard and its reasons
- `apps/api/src/webhook/webhook.service.ts` — how a refusal becomes an answer

**US-005**
- `apps/api/src/webhook/outbound/outbound-http-client.ts` — a guarded request with the native modules
- `apps/api/src/webhook/outbound/outbound-url-guard.ts` — `assertStaticTarget` and `createLookup`
- `apps/api/src/fleet/release-watch/release-version.ts` — created by US-002

**US-006**
- `apps/api/src/fleet/ci-runs/ci-run.poller.ts` — the model: timer, guard, pages and the locked write
- `apps/api/src/fleet/ci-runs/prisma-ci-run.repository.ts` — the watched repositories and the row lock
- `apps/api/src/config/fleet.config.ts` — the settings; their validation is in `env.validation.ts` beside it
- `apps/api/src/fleet/release-watch/github-releases.client.ts` — created by US-002
- `apps/api/src/fleet/release-watch/release-version.ts` — created by US-002

**US-007**
- `apps/api/src/fleet/release-watch/release-watch.poller.ts` — created by US-006
- `apps/api/src/fleet/release-watch/prisma-release-watch.repository.ts` — created by US-006
- `apps/api/src/fleet/release-watch/environment-version.client.ts` — created by US-005
- `apps/api/src/fleet/release-watch/release-version.ts` — created by US-002

**US-008**
- `apps/api/src/fleet/dashboard/attention-ci-timeouts.ts` — such an item; `attention-rules.ts` beside it joins the rules
- `apps/api/src/fleet/dashboard/dashboard.service.ts` — the reads and partial kinds
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — kinds and the item; `dto/fleet-dashboard.dto.ts` beside it has the answer
- `apps/api/src/fleet/ci-runs/ci-timeout.reader.ts` — such a reader
- `apps/api/src/fleet/release-watch/prisma-release-watch.repository.ts` — created by US-006

**US-009**
- `apps/api/src/telegram/telegram-digest.builder.ts` — the sections
- `apps/api/src/telegram/prisma-telegram-digest.repository.ts` — the reads of findings
- `apps/api/src/fleet/dashboard/attention-releases.ts` — created by US-008, the evidence of a finding

**US-010**
- `apps/web/components/fleet/RepoCiRerun.vue` — the model
- `apps/web/composables/useFleetRepos.ts` — `setCiRerun`; the type `FleetRepo` is in `apps/web/lib/fleet-types.ts`
- `apps/web/pages/admin/fleet/repos.vue` — a place of the switch
- `apps/web/pages/[project]/repos.vue` — the other place
- `.nax/features/operator-release-watch/mocks/release-watch.html` — the mock

**US-011**
- `apps/web/components/fleet/operator/HeartbeatList.vue` — the model of the section
- `apps/web/components/fleet/operator/HeartbeatForm.vue` — the model of the form
- `apps/web/pages/admin/operator.vue` — where the section goes
- `.nax/features/operator-release-watch/mocks/release-watch.html` — the mock
- `apps/api/src/fleet/environments/dto/fleet-environment.dto.ts` — created by US-004

**US-012**
- `apps/web/lib/fleet-dashboard.ts` — words and links of an item
- `apps/web/lib/fleet-dashboard-types.ts` — the types of an item
- `.nax/features/operator-release-watch/mocks/release-watch.html` — the mock
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — the new fields of an item, changed by US-008

**US-013**
- `apps/cli/src/commands/fleet-status.ts` — the words

### Creates

**US-001**
- `apps/api/src/health/app-version.ts` — reads the version once

**US-002**
- `apps/api/src/fleet/release-watch/release-version.ts` — the version functions
- `apps/api/src/fleet/release-watch/release-version.spec.ts` — their tests
- `apps/api/src/fleet/release-watch/github-releases.client.ts` — the client
- `apps/api/src/fleet/release-watch/github-releases.client.spec.ts` — its tests

**US-003**
- `apps/api/prisma/migrations/20270305120000_release_watch/migration.sql` — the columns and the tables
- `apps/api/src/fleet/repos/dto/update-release-watch.dto.ts` — the body
- `apps/api/src/fleet/repos/release-watch.exception.ts` — the refusal
- `apps/api/test/integration/fleet/fleet-repo-release-watch-route.integration.spec.ts` — the route

**US-004**
- `apps/api/src/webhook/outbound/outbound-guard.module.ts` — the guard for other modules
- `apps/api/src/fleet/environments/domain/fleet-environment.domain.ts` — the record and the token
- `apps/api/src/fleet/environments/dto/fleet-environment.dto.ts` — bodies and answers
- `apps/api/src/fleet/environments/fleet-environment.exception.ts` — the refusals
- `apps/api/src/fleet/environments/prisma-fleet-environment.repository.ts` — the store
- `apps/api/src/fleet/environments/fleet-environments.service.ts` — the rules
- `apps/api/src/fleet/environments/fleet-environment-route.commands.ts` — the gated commands
- `apps/api/src/fleet/environments/fleet-environments.controller.ts` — the routes
- `apps/api/src/fleet/environments/fleet-environments.module.ts` — the module
- `apps/api/test/integration/fleet/environments/fleet-environments-api.integration.spec.ts` — the routes against PostgreSQL

**US-005**
- `apps/api/src/fleet/release-watch/environment-version.client.ts` — the client
- `apps/api/src/fleet/release-watch/environment-version.client.spec.ts` — its tests against a local server

**US-006**
- `apps/api/src/fleet/release-watch/release-watch.domain.ts` — records and the token
- `apps/api/src/fleet/release-watch/prisma-release-watch.repository.ts` — the store
- `apps/api/src/fleet/release-watch/release-watch-core.module.ts` — the store without a forge client
- `apps/api/src/fleet/release-watch/release-watch.module.ts` — the clients and the poller
- `apps/api/src/fleet/release-watch/release-watch.poller.ts` — the pass
- `apps/api/test/integration/fleet/release-watch/release-watch-poller.integration.spec.ts` — passes against PostgreSQL with a fake GitHub

**US-007**
- `apps/api/test/integration/fleet/release-watch/environment-watch.integration.spec.ts` — environments that fall behind and catch up

**US-008**
- `apps/api/src/fleet/release-watch/release-watch.reader.ts` — the read of the dashboard
- `apps/api/src/fleet/dashboard/attention-releases.ts` — the items
- `apps/api/src/fleet/dashboard/attention-releases.spec.ts` — their tests
- `apps/api/test/integration/fleet/release-watch/release-watch-check.integration.spec.ts` — waiting work that becomes a finding

**US-010**
- `apps/web/components/fleet/RepoReleaseWatch.vue` — the switch
- `apps/web/tests/components/repo-release-watch.spec.ts` — its tests

**US-011**
- `apps/web/components/fleet/operator/EnvironmentList.vue` — the section
- `apps/web/components/fleet/operator/EnvironmentForm.vue` — the form
- `apps/web/composables/useFleetEnvironments.ts` — the calls
- `apps/web/lib/fleet-environment-types.ts` — the types
- `apps/web/tests/components/fleet-environment-list.spec.ts` — the tests of the section
- `apps/web/tests/components/fleet-environment-form.spec.ts` — the tests of the form

### Modifies

**US-001**
- `apps/api/src/health/health.controller.spec.ts` — it compares the whole answer of both routes. The answers gain `version`.

**US-003**
- `apps/api/src/permissions/catalog.spec.ts` — its closed list of key scopes gains `fleet.repo.release.watch` with `global`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `fleet.repo.release.watch`.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — it pins the list and the number, 190, of the gated operations. The list gains the new write, and the number is 191.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it pins 190 gated routes. The number is 191.
- `apps/api/src/fleet/repos/fleet-repo-route.commands.spec.ts` — its closed list of variants gains `rest:fleet-repos.release-watch`.
- `apps/api/test/integration/fleet/thread-worktree-cleanup-migration.integration.spec.ts` — it creates a `FleetRepo` in a schema that stops at an older migration. It also applies the new migration, as it does for `ciRerun`.
- `apps/api/test/integration/fleet/thread-worktree-spec-refusal-migration.integration.spec.ts` — it creates a `FleetRepo` in a schema that stops at an older migration. It also applies the new migration, as it does for `ciRerun`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the route. It gains a good and a refused case.

**US-004**
- `apps/api/src/permissions/catalog.spec.ts` — its closed list of key scopes gains the four keys of the environments with `global`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot gains the rows of the four keys.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — the list of gated operations gains the three writes, and the number is 194.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — the number of gated routes is 194.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the four routes. It gains them.

**US-006**
- `apps/api/src/common/test-helpers/fleet-config.ts` — the complete test configuration gains `releasePollSec: 900`.
- `apps/api/src/config/fleet.config.spec.ts` — it goes through the settings and their defaults. It gains `releasePollSec`.
- `apps/api/src/permissions/catalog.spec.ts` — its closed list of key scopes gains `system.release.watch` with `any`.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its closed list of system writers gains `ReleaseWatchPoller` with `system.release.watch`, and the pinned number grows from 66 to 67.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot gains the rows of `system.release.watch`.
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — `EXPECTED_REASON_IDS` is a closed list. It gains `fleet.release-watch`.

**US-008**
- `apps/api/src/fleet/dashboard/attention-heartbeats.spec.ts` — it pins `OPERATOR_CHECK_IDS` as a closed list with `ci_timed_out` last, and builds a complete `AttentionInput`. The list gains the two kinds at its end, and the input gains an empty `releaseWatch`.
- `apps/api/src/fleet/dashboard/attention-ci-timeouts.spec.ts` — it pins `OPERATOR_CHECK_IDS` as a closed list of nine and builds a complete `AttentionInput`. The list gains the two kinds at its end, the number is 11, and the input gains an empty `releaseWatch`.
- `apps/api/src/fleet/dashboard/attention-rules.spec.ts` — its complete `AttentionInput` gains an empty `releaseWatch`.
- `apps/api/src/fleet/dashboard/dashboard.service.spec.ts` — it builds the service with nine arguments. Each gains a reader that answers two empty lists and `partial` false, and the expectations stay the same.

**US-009**
- `apps/api/src/telegram/telegram-digest.builder.spec.ts` — its fake repository gains `waitingFindings` with no items, and every other digest stays the same.

**US-010**
- `apps/web/tests/helpers/mount-sfc.ts` — its closed list of components gains `FleetRepoReleaseWatch`.
- `apps/web/tests/pages/project-repos-page.spec.ts` — its table of stubbed components gains `FleetRepoReleaseWatch`.
- `apps/web/tests/pages/admin-fleet-repos.spec.ts` — its list of mounted components gains `FleetRepoReleaseWatch`.

**US-011**
- `apps/web/tests/helpers/mount-sfc.ts` — its closed list of components gains `FleetOperatorEnvironmentList`.
- `apps/web/tests/pages/admin-operator.spec.ts` — it mounts the whole page with a closed list of components. The list gains the new section.
- `apps/web/tests/pages/admin-operator-checks.spec.ts` — it mounts the whole page with a closed list of components. The list gains the new section.
- `apps/web/tests/pages/admin-operator-actions.spec.ts` — it mounts the whole page with a closed list of components. The list gains the new section.
- `apps/web/tests/pages/admin-operator-heartbeats.spec.ts` — it mounts the whole page with a closed list of components. The list gains the new section.

**US-012**
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — its closed lists gain the words of the two kinds and their states.
- `apps/web/tests/components/fleet-operator-check-list.spec.ts` — it goes through the known checks and their names. It gains the two kinds.

### Seams

- S-1: `ReleaseWatchPoller.poll` reaches `GithubReleasesClient` and `latestStableTag` of US-002, and stores a row (US-006).
- S-2: `ReleaseWatchPoller.poll` reaches `EnvironmentVersionClient.read` of US-005 and stores what it answers (US-007).
- S-3: a stored row becomes an open finding through `OperatorTicker.run` (US-008).
- S-4: an open finding of US-008 reaches the text of `TelegramDigestBuilder.build` (US-009).

## Acceptance Criteria

### US-001

1. [unit] `HealthController.check` answers `version` `1.2.3` when the working directory has a `package.json` with that version.
2. [unit] `HealthController.live` answers the same `version`.
3. [unit] `version` is null when the working directory has no `package.json`.
4. [unit] `version` is null when the `package.json` is not valid JSON.
5. [integration] `GET /api/health` without a token answers 200 with the `version` of `apps/api/package.json`.

### US-002

1. [unit] `parseVersion` takes `v1.2.3`, `1.2.3`, `1.2.3-rc.1` and `1.2.3+build.5`.
2. [unit] `parseVersion` answers null for `1.2`, `v1.2.3.4`, `web@1.2.3`, `latest` and an empty text.
3. [unit] `latestStableTag` answers `v0.10.0` for `v0.9.0`, `v0.10.0` and `v0.2.0`.
4. [unit] `latestStableTag` answers `v0.96.28` for `v0.96.29-canary.6` and `v0.96.28`.
5. [unit] `latestStableTag` answers null when every name has a prerelease or does not parse.
6. [unit] `isBehind` is true for `0.6.0` against `v0.7.0`, and false for `0.7.0` and for `0.8.0`.
7. [unit] `isBehind` is true for `0.7.0-rc.1` against `v0.7.0`, and false for `0.7.0+build.5`.
8. [unit] `listTagNames` requests `/repos/acme/web/tags` with `per_page=100` and answers the names of both pages when the first page has 100.
9. [unit] `listTagNames` rejects with `provider_error` when the twentieth page has 100 tags.
10. [unit] `compareWithTag` requests `/repos/acme/web/compare/v0.7.0...main` with `per_page=1` and answers `commits` from `total_commits`, `oldestAt` from the only commit and `taggedAt` from `base_commit`.
11. [unit] `compareWithTag` answers 0 commits and a null `oldestAt` when `total_commits` is 0.
12. [unit] `listTagNames` rejects with `app_permissions_insufficient` when GitHub answers 403.
13. [unit] `compareWithTag` rejects with `provider_error` when GitHub answers 200 without `total_commits`.

### US-003

1. [integration] `PATCH /fleet/repos/:id/release-watch` with `{ enabled: true }` by a user who holds `fleet.repo.release.watch` globally answers 200 with `releaseWatch` true and `releaseWatchDays` 7.
2. [integration] That request stores `releaseWatchEnabledAt`.
3. [integration] Switching on deletes the stored `FleetRepoRelease` of the repository.
4. [integration] `{ enabled: true, days: 14 }` on a repository that is switched on stores 14 and keeps `releaseWatchEnabledAt`.
5. [integration] `{ enabled: false }` stores `releaseWatch` false and `releaseWatchEnabledAt` null, and keeps `releaseWatchDays`, also when the request has `days` 30.
6. [integration] `days` of 0, 91 and 1.5 each answer 400.
7. [integration] The request answers 403 to a user without the key.
8. [integration] Enabling answers 422 with the reason `github app required` for a GitLab repository.
9. [integration] Enabling answers 422 with the same reason for a GitHub repository without an installation.
10. [integration] Enabling writes one audit entry with the key, the repository's project and the summary `release watch on, 7 days`.
11. [integration] A request that changes nothing writes no audit entry.
12. [integration] With a policy that requires an approval the request answers 202 and the repository stays as it was.
13. [integration] Switching on sets `version`, `readAt` and `behindSince` of the repository's environments to null.

### US-004

1. [integration] `POST /fleet/environments` answers 201 with the environment, `versionField` `version` and `version` null.
2. [integration] `GET /fleet/environments` answers the environments by `repo` and then `name`, each with `watching` and `releaseTag`.
3. [integration] `GET /fleet/environments` leaves out an environment of a deleted project.
4. [integration] Each of the four routes answers 403 to a user without its key.
5. [integration] `POST /fleet/environments`, and `PATCH /fleet/environments/:id` of an existing one, answer 400 with the reason `blocked_destination` for `https://10.0.0.5/health` when nothing is allow-listed, and the stored address stays.
6. [integration] `PATCH` and `DELETE /fleet/environments/:id` with an unknown id answer 404.
7. [integration] With a policy that requires an approval, `POST /fleet/environments` with `https://user:secret@app.example.com/` or `user:secret@app.example.com`, and `PATCH /fleet/environments/:id` with the first, answer 400 and store no approval request.
8. [integration] `POST /fleet/environments` answers 400 for the `versionField` `a..b` and for one with six names.
9. [integration] `POST /fleet/environments` answers 409 for a name the repository already has.
10. [integration] `POST /fleet/environments` answers 409 when there are 100 environments.
11. [integration] `POST /fleet/environments` answers 422 with the reason `github app required` for a GitLab repository.
12. [integration] `PATCH /fleet/environments/:id` with a new `url` sets `version`, `readAt` and `behindSince` to null and `watchedFrom` to now.
13. [integration] `PATCH /fleet/environments/:id` with a new `name` only keeps `version`, `readAt`, `behindSince` and `watchedFrom`.
14. [integration] `DELETE /fleet/environments/:id` answers 204 and the environment is gone.
15. [integration] Each write records one audit entry with its key, whose summary does not hold the address.

### US-005

1. [unit] `read` answers the version when the address answers 200 with `{"version":"0.7.0"}`.
2. [unit] `read` with the field `app.version` answers the version of `{"app":{"version":"v1.2.3"}}`.
3. [unit] `read` answers `blocked` without a request when `assertStaticTarget` of the guard refuses the address.
4. [unit] `read` answers `blocked` when the lookup of the guard refuses the resolved address.
5. [unit] `read` answers `unreachable` for a 302 and does not request its `Location`.
6. [unit] `read` answers `unreachable` for a 503 that has a version in its body.
7. [unit] `read` answers `unreachable` when the body is longer than 65536 bytes.
8. [unit] `read` answers `unreachable` when the body has not ended after 5 seconds.
9. [unit] `read` answers `no_version` for a body that is not JSON.
10. [unit] `read` answers `no_version` when the field is absent or a number.
11. [unit] `read` answers `no_version` for the text `not a version`.
12. [unit] `read` answers `no_version` for the field `constructor.name`.

### US-006

1. [integration] `ReleaseWatchPoller.poll` stores the tag `v0.7.0`, its date, 14 commits and the oldest commit's date for a repository with the switch on.
2. [integration] `poll` compares the latest stable tag with the `defaultBranch` of the repository.
3. [integration] `poll` stores a null tag and 0 commits for a repository whose tags are all prereleases, and sends no comparison.
4. [integration] `poll` replaces the stored facts at the next pass.
5. [integration] `poll` sends no request for a repository with the switch off, nor for one of a deleted project.
6. [integration] When GitHub rejects for one repository, its stored row stays the same and the next repository is stored.
7. [integration] When GitHub rejects, the warning in the log does not hold the token.
8. [integration] When the switch is turned off while GitHub is being read, `poll` writes no `FleetRepoRelease`.
9. [integration] When the switch is turned off and on again while GitHub is being read, `poll` writes no `FleetRepoRelease`.
10. [unit] A second `poll` while one is running sends no request.
11. [unit] `ReleaseWatchPoller` starts no timer when `sweepEnabled` is false.
12. [unit] `releasePollSec` is 900 without `FLEET_RELEASE_POLL_SEC`.
13. [unit] The validation of the environment refuses `FLEET_RELEASE_POLL_SEC` of 299 and of 21601.

### US-007

1. [integration] `ReleaseWatchPoller.poll` stores the `version` and `readAt` of an environment whose address answers `0.7.0`.
2. [integration] When the version is behind, `behindSince` becomes the date of the tag.
3. [integration] When the version is still behind after a newer tag, `behindSince` keeps its value.
4. [integration] When the version has caught up, `behindSince` becomes null.
5. [integration] When `EnvironmentVersionClient.read` answers an error, `version`, `readAt` and `behindSince` stay the same.
6. [integration] When GitHub rejects, the environments of the repository are read all the same and compared with the stored tag.
7. [integration] Without a stored `FleetRepoRelease`, `version` and `readAt` are stored and `behindSince` stays null.
8. [integration] When the address of an environment is changed while it is being read, `poll` does not store the version.
9. [integration] An environment of a repository with the switch off is not read.
10. [unit] The log line of a failed read holds the environment's id and the error word, and not the address.
11. [integration] When the switch is turned off and on again while an address is being read, `poll` writes no `version` and no `behindSince`.
12. [integration] When the stored row has a null tag, a version that is read makes `behindSince` null.
13. [integration] When storing one environment fails, `poll` logs its id without the address and reads the next environment.

### US-008

1. [integration] `OperatorTicker.run` opens the finding `work_unreleased:<repo id>` for a repository whose oldest unreleased commit is 7 days old.
2. [integration] No finding opens when that commit is 6 days old.
3. [integration] With `releaseWatchDays` 14 no finding opens when that commit is 13 days old.
4. [integration] The finding closes when the repository has no unreleased commits any more.
5. [integration] `OperatorTicker.run` opens the finding `release_undeployed:<environment id>` with the state `behind` when `behindSince` is 7 days ago.
6. [integration] An environment whose last version was read 24 hours ago gets the state `unread`, also when it is behind for longer than the days.
7. [integration] An environment that was never read is not reported in the first 24 hours after `watchedFrom`.
8. [integration] Nothing is reported for a repository with the switch off.
9. [integration] The findings stay open, and the check's outcome is `partial`, when a watched repository was not checked for three times `releasePollSec`.
10. [unit] The item of `work_unreleased` has the severity `warning`, the subject `acme/web`, `since` the oldest commit, the slug of the repository's project, and `release` with the tag, the number and the comparison's address.
11. [unit] The comparison's address encodes a branch `release/next` as `release%2Fnext`.
12. [unit] The item of `release_undeployed` has the subject `production of acme/web`, the slug of the repository's project, and `environment` with the state, the version and the tag.
13. [integration] The dashboard of a project answers only the items of its own repositories.
14. [integration] The check's outcome is `ok` with a switched-on repository of a deleted project that was never checked, and with one without a stored row that was switched on less than three times `releasePollSec` ago.
15. [integration] With `releaseWatchDays` 14 no finding with the state `behind` opens when `behindSince` is 13 days ago.

### US-009

1. [unit] `TelegramDigestBuilder.build` puts `Waiting on you` between `Needs you` and `What ran`.
2. [unit] An unreleased repository reads `- Unreleased: acme/web, 14 commits since v0.7.0, waiting 9 days`.
3. [unit] One commit that waits one day reads `1 commit since v0.7.0, waiting 1 day`.
4. [unit] An environment that is behind reads `- Not deployed: production of acme/web runs 0.6.0, latest is v0.7.0`.
5. [unit] An unread environment reads `- No version: production of acme/web could not be read`.
6. [unit] Seven findings read as five lines and `- and 2 more`.
7. [unit] A user without `fleet.operator.read` gets no such section.
8. [unit] Without such findings the section is left out.
9. [integration] `TelegramDigestBuilder.build` with the real repository words an open `work_unreleased` finding as its `Unreleased:` line and a `release_undeployed` one as its `Not deployed:` line, by `openedAt` with the oldest first, without those of a deleted project.
10. [integration] `findingCounts` counts no finding of the two checks.
11. [integration] `openFindings` answers no finding of the two checks.

### US-010

1. [unit] `RepoReleaseWatch` sends `{ enabled: true }` to `/fleet/repos/<id>/release-watch` when it is switched on.
2. [unit] The field for the days is shown only while the switch is on, with the stored number.
3. [unit] Saving 14 sends `{ enabled: true, days: 14 }`.
4. [unit] Saving 0 or 91 shows an error and sends nothing.
5. [unit] The switch and the field are disabled without `fleet.repo.release.watch`.
6. [unit] An answer that waits for an approval shows a notice and keeps the switch as it was.
7. [unit] A refusal of the API is shown with the text of `extractApiError`.
8. [unit] `/admin/fleet/repos` shows the component for a GitHub repository with an installation, and not for a GitLab one.
9. [unit] The project's page of repositories shows the component to a user with the key.

### US-011

1. [unit] The Operator page shows the section to a user with `fleet.environment.read`, and not to one without it.
2. [unit] A row shows the name, the repository, the version and the latest release.
3. [unit] A row without a version shows `Not read yet`.
4. [unit] A row with `watching` false shows `Not watched`.
5. [unit] The form offers only GitHub repositories with an installation.
6. [unit] Submitting the form sends `repoId`, `name`, `url` and `versionField` to `POST /fleet/environments`.
7. [unit] An empty name or address shows an error and sends nothing.
8. [unit] An edit sends only the changed fields and does not offer the repository.
9. [unit] Deleting sends the request only after the confirmation.
10. [unit] Each of the controls for adding, editing and deleting is missing without its key.
11. [unit] A refusal of the API is shown and keeps what was typed.
12. [unit] An answer that waits for an approval shows a notice.
13. [unit] The form cannot be submitted when the repositories cannot be listed.

### US-012

1. [unit] `attentionMessage` words `work_unreleased` with the number of commits, the tag and the age.
2. [unit] `attentionMessage` words `release_undeployed` at `behind` with the version and the latest tag.
3. [unit] `attentionMessage` words `release_undeployed` at `unread` as a version that could not be read.
4. [unit] `attentionMessage` words an unknown state as an item that needs attention.
5. [unit] `attentionLink` answers the comparison's address for a `repo`.
6. [unit] `attentionLink` answers null for a `repo` whose address begins with `http://`.
7. [unit] `attentionLink` answers `/admin/operator` for an `environment` in the global scope, and null in a project.
8. [unit] The list of checks shows a name and a sentence for both checks.

### US-013

1. [unit] `koda fleet status` shows an unreleased repository with the number of commits and the tag.
2. [unit] `koda fleet status` shows an environment that is behind with its version and the latest tag.
3. [unit] `koda fleet status` shows an unread environment as one whose version could not be read.
