# SPEC: Project repositories (GitHub App repo picker, per-project Repositories page, empty states that lead there)

Closes: #606

## Summary

The first of three features split out of #607 (Round 4 UI/UX audit rows R4-1, R4-2, R4-4, owner ruling 2026-12-11).
It links a project to the repositories its agents work on:

1. **Available repos (#606).** A new read route, `GET /api/fleet/repos/available?provider=github`, lists every repo
   the instance's GitHub App can reach, across every installation (a user account and an org can both install it),
   and marks which ones are already registered and in which project. It is gated by the same global
   `fleet.repo.create` key that registering a repo needs.
2. **Repo picker (#606).** The add-repo dialog (`components/fleet/AddRepoDialog.vue`) offers a searchable picker of
   those repos for GitHub, grouped by account, instead of typed owner and name. Typing stays available as a fallback,
   and is the only way for GitLab.
3. **Repositories page (#605, R4-2).** Each project gets a `Repositories` sidebar entry and page,
   `/[project]/repos`, listing its fleet repos, with "Add repository" for callers holding the global
   `fleet.repo.create` key; the dialog opens with that project fixed.
4. **Empty states (#605, R4-4).** Dispatch and New thread say when the project has no repos and link to the
   Repositories page; the empty fleet jobs list always links to it (and to Dispatch for callers who may dispatch).

This feature covers #605's Repositories page and empty states but not its Repositories step in the create-project
flow, so #605 stays open for that step. The create-project wizard and setup checklist (feature
`project-setup-wizard`, which closes #605) and folding the per-project VCS
Integration into each repo (feature `repo-issue-import`, which closes #607) are separate features queued behind this
one.

## Motivation

- Registering a repo today means typing provider, owner and name on `/admin/fleet/repos`. koda learns whether the
  App can reach the repo only after submit, in `GitHubAppClient.verifyRepo` (`app_not_installed`,
  `repo_not_found`). koda already holds what it needs to list reachable repos: the App JWT
  (`GitHubAppClient.createAppJwt`) answers `GET /app/installations`, and an installation token answers
  `GET /installation/repositories`.
- Inside a project the repos appear only as re-index rows under Settings → Knowledge. There is no Repos entry in
  the project sidebar (`layouts/default.vue`), and `/admin/fleet/repos` is not linked from any project page.
- A project with no repos fails late: Dispatch shows the plain text "A global admin registers them on the Fleet
  repos page" with no link (`fleet.dispatch.noRepos`); New thread defaults Scope to Repo with an empty repository
  list; the fleet jobs list says "No fleet jobs yet" with no action.

## Design

### Owner decisions (2026-12-11)

- Keep 1 project : N repos; a repo belongs to one project (`FleetRepo.projectId`, unique per
  `provider, host, owner, name`).
- Adding a repo stays a **global** `fleet.repo.create` grant. The per-project page shows the list to any member
  with the project `fleet.repo.read` key; without the global create key it says to ask an admin.
- The per-project list is a sidebar page `/[project]/repos`, not a Settings tab.
- GitLab keeps the typed host/owner/name form; there is no GitLab listing in this feature.

### Limits and constants

| Name | Value | Where | Meaning |
|:---|:---|:---|:---|
| `AVAILABLE_PAGE_SIZE` | 100 | `apps/api/src/fleet/git-broker/github-available-repos.ts` | `per_page` on both GitHub list calls (GitHub's maximum) |
| `MAX_INSTALLATION_PAGES` | 5 | same file | pages of `GET /app/installations` read at most (500 installations) |
| `MAX_REPO_PAGES_PER_INSTALLATION` | 10 | same file | pages of `GET /installation/repositories` read per installation at most (1000 repos) |
| `AVAILABLE_REPOS_CACHE_TTL_MS` | 60000 | `apps/api/src/fleet/repos/fleet-available-repos.service.ts` | how long one successful forge listing is reused |

**GitHub response envelopes.** `GET /app/installations` answers a bare JSON array of installation objects
(`id`, `account.login`, `account.type`, `suspended_at`). `GET /installation/repositories` answers an object
`{ total_count, repositories: [...] }`; the page's entries are `body.repositories`. "Entries on a page" always means
the length of that array. A 200 whose body is not of that shape (installations not an array, `repositories` missing
or not an array) is malformed.

**Composition.** The listing runs in a fixed order: (1) read installation pages until a page holds fewer than
`AVAILABLE_PAGE_SIZE` entries or `MAX_INSTALLATION_PAGES` pages were read; (2) drop installations whose
`suspended_at` is non-null; (3) for each remaining installation, in the order GitHub listed them, one at a time,
mint one token and read repository pages until a page holds fewer than `AVAILABLE_PAGE_SIZE` entries or
`MAX_REPO_PAGES_PER_INSTALLATION` pages were read. `truncated` is true when either bound stopped a listing whose
last read page was full (exactly `AVAILABLE_PAGE_SIZE` entries); a bound reached on a short last page is not a
truncation. The cache (4) wraps the whole of (1)-(3): a fresh listing is stored only when (1)-(3) all succeed.
The `registered` marking (5) is computed from the database on every request, cached listing or not.

### Integration

Read-only (verified):

- `GitHubAppClient` (`apps/api/src/fleet/git-broker/github-app-client.ts`): `createAppJwt(now?: Date): string`
  throws `RepoCheckException('github_app_not_configured')` when `isGitHubAppConfigured(fleetConfig)` is false;
  private `api` getter (REST base from `VCS_CFG.githubApiUrl`), private `headers(bearer)`, private
  `mintScopedToken(installationId: bigint, repoName: string, permissions)`, which maps a 404 to
  `app_not_installed`, 403/422 to `app_permissions_insufficient`, any other non-201 to `provider_error`.
- `FleetHttpClient.request(method, url, headers, body?, options?): Promise<{ status: number; body: unknown }>`
  (`fleet-http-client.ts`): returns no response headers, so pagination cannot read a `Link` header and is driven by
  page size.
- `RepoCheckException(reason: RepoCheckReason)` (`repo-check.exception.ts`): a 422 whose body carries `reason`.
- `IFleetConfig.githubAppSlug: string | undefined` (`apps/api/src/config/fleet.config.ts`, env `GITHUB_APP_SLUG`).
- `ProjectFleetReposController` `GET /projects/:slug/fleet/repos` (project `fleet.repo.read`), page of
  `FleetRepoDto` (web type `FleetRepo` in `apps/web/lib/fleet-types.ts`: `id`, `provider`, `owner`, `name`,
  `host`, `defaultBranch`, `autoReview`, …).
- `useFleetDispatchOptions(slug)` (`apps/web/composables/useFleetDispatchOptions.ts`): `repos` ref filled from
  `GET /projects/:slug/fleet/repos`.
- `useGlobalPermissions()` / `useProjectPermissions(slug)` (`apps/web/composables/usePermissions.ts`): `permissions`
  ref with `has(key)`.
- `EmptyState.vue`: props `message`, `icon?`, slot `action`.
- `FLEET_LIST_SIZE = 100` (`apps/web/lib/fleet-types.ts`).

Changed (baseline only locates the code; implement the target):

- `IFleetRepoRepository` (`apps/api/src/fleet/repos/domain/fleet-repo.domain.ts`).
  Baseline: no method lists GitHub identities.
  Target: adds `listGithubComIdentities(): Promise<GithubComIdentity[]>` where
  `GithubComIdentity = { id: string; owner: string; name: string; project: { slug: string; name: string; deleted: boolean } }`, every
  row with `provider = 'github'` and host `https://github.com` (with or without a trailing slash, compared
  case-insensitively, as `findGithubByFullName` does), INCLUDING rows whose project is soft-deleted (they still
  hold the unique identity, so registering the repo again would answer 409). Each row carries
  `project: { slug: string; name: string; deleted: boolean }` (`deleted` = the project's `deletedAt` is set).
  Rows come ordered by `createdAt`, then `id`. When two rows match one listed repo (the unique key is
  case-sensitive, so `acme/app` and `ACME/App` can both exist), the oldest row wins, as in `findGithubByFullName`.
  `PrismaFleetRepoRepository` implements it.
- `GitHubAppClient`.
  Baseline: no listing method.
  Target: adds `listAvailableRepos(): Promise<AvailableRepoListing>` (types in `github-available-repos.ts`):
  ```ts
  export interface AvailableInstallation {
    installationId: bigint
    account: string                       // installation.account.login
    accountType: 'User' | 'Organization'  // installation.account.type
    repos: { owner: string; name: string; private: boolean; defaultBranch: string }[]
  }
  export interface AvailableRepoListing { installations: AvailableInstallation[]; truncated: boolean }
  ```
  Installation tokens for the listing are minted through a new private method that posts
  `{ permissions: { metadata: 'read' } }` (no `repositories` key, so the token covers every repo the installation
  was granted) and applies the same status mapping as `mintScopedToken`.
- `AddRepoDialog.vue`.
  Baseline: props `{ open: boolean; projects: ProjectOption[] }`; owner and name are always text inputs.
  Target: props `{ open: boolean; projects: ProjectOption[]; projectSlug?: string }`; for GitHub the owner and
  name come from the picker unless the listing is unavailable or the admin chose manual entry; the POST body is
  unchanged. The zod schema stays the single validator: it gains a form value `entry: 'picker' | 'manual'`
  (`'picker'` while the picker is shown, `'manual'` for typed inputs and for GitLab), `owner` and `name` become plain
  strings, and its `superRefine` adds, in picker mode, one `fleet.repos.picker.required` issue on `owner` when no repo
  is chosen, and in manual mode the existing `REPO_OWNER_PATTERN` / `REPO_NAME_PATTERN` checks with the existing
  `fleet.validation.ownerInvalid` / `nameInvalid` messages. With `projectSlug` set, the form's `projectSlug` initial
  value (and the value restored by `resetForm`) is that prop, so the schema's `min(1)` passes.
- `layouts/default.vue`: gains the `Repositories` project link and its breadcrumb leaf.
- `components/CommandPalette.vue`: gains the project entry `repos`.

New code:

- `apps/api/src/fleet/repos/fleet-available-repos.service.ts`: `FleetAvailableReposService.list(opts: { refresh: boolean }): Promise<AvailableReposDto>`,
  constructed with the repository (`FLEET_REPO_REPOSITORY`), `GitHubAppClient` and `FLEET_CFG` (for
  `githubAppSlug`); no clock is injected. It reads the time with `Date.now()`, so unit tests control it with the
  test runner's fake timers (`vi.useFakeTimers()` / `vi.setSystemTime`). It holds one in-process cache entry
  `{ listing, fetchedAt }`. The entry is reused while `Date.now() - fetchedAt < AVAILABLE_REPOS_CACHE_TTL_MS`
  (at exactly 60000 ms it is stale). A failed listing, `refresh=true` included, leaves the previous entry in place.
- `apps/api/src/fleet/repos/fleet-available-repos.controller.ts`: `@Controller('fleet/repos/available')`,
  one `@Get()` guarded by `RequiresGuard` + `@Requires('fleet.repo.create')`, query DTO
  `ListAvailableReposQuery { provider: 'github'; refresh?: 'true' | 'false' }` (both validated with `@IsIn`, so any
  other value is a 400), returns
  `JsonResponse.Ok(await service.list({ refresh: query.refresh === 'true' }))`. A separate controller keeps the
  constructor of `FleetReposController` (constructed positionally in `fleet-admin-gates.spec.ts`) unchanged.
  Registered in `FleetReposModule.controllers` and `providers`.
- `AvailableReposDto` (`apps/api/src/fleet/repos/dto/available-repos.dto.ts`), every field `@ApiProperty`:
  ```json
  {
    "provider": "github",
    "installUrl": "https://github.com/apps/koda-fleet-prod/installations/new",
    "truncated": false,
    "fetchedAt": "2026-12-11T09:00:00.000Z",
    "accounts": [
      {
        "installationId": "191331881",
        "account": "nathapp-io",
        "accountType": "Organization",
        "repos": [
          { "owner": "nathapp-io", "name": "koda", "private": false, "defaultBranch": "main",
            "registered": { "repoId": "cmx1", "projectSlug": "koda", "projectName": "Koda", "projectDeleted": false } },
          { "owner": "nathapp-io", "name": "pulse", "private": false, "defaultBranch": "main", "registered": null }
        ]
      }
    ]
  }
  ```
  `installationId` is the decimal string of the bigint. `accounts` are ordered by `account`, `repos` by `name`,
  both compared case-insensitively. `installUrl` is `https://github.com/apps/<githubAppSlug>/installations/new`.
- Web: `apps/web/composables/useAvailableRepos.ts` (`load(opts?: { refresh?: boolean })`, `listing`, `error`,
  `pending`), `apps/web/components/fleet/RepoPicker.vue`, `apps/web/pages/[project]/repos.vue`,
  `apps/web/composables/useProjectRepos.ts` (`load()`, `repos`, `hasMore`, `append(repo)`).

### API behaviour

- `GET /api/fleet/repos/available?provider=github[&refresh=true]`. `provider` is required and must be `github`;
  any other value, or none, is a 400 validation error. `refresh=true` skips the cache read (the fresh listing still
  replaces the cache entry on success).
- The minted listing tokens stay inside `GitHubAppClient`; no response field carries one.
- Listed repos are matched to registered rows by `owner` and `name` compared case-insensitively against
  `listGithubComIdentities()`; GitLab rows and GitHub rows on another host never match.

### Web behaviour

- **Picker.** The dialog loads the listing (`GET /fleet/repos/available`, query `{ provider: 'github' }`) on mount
  when `open` is already true and on every change of `open` from false to true (a `watch` with `immediate: true`),
  and again on Refresh with `{ provider: 'github', refresh: 'true' }`. While it loads, the line
  `fleet.repos.picker.loading` shows and neither the picker nor the owner and name inputs render. The search text
  is a list filter held in a local `ref`, not a form field, so it is outside the zod schema. Choosing GitLab
  always renders the typed GitLab form at once, loading or not. A listing response that arrives after the dialog
  closed, or after a newer request started, is ignored. On success `RepoPicker`
  (`data-testid="fleet-repo-picker"`) replaces the owner and name inputs: a search input
  (`fleet-repo-picker-search`), one group per account headed by the account login, one choice per repo
  (`fleet-repo-picker-option`, labelled `owner/name`, a `fleet.repos.picker.private` tag when `private`), and a Refresh button (`fleet.repos.picker.refresh`). A registered repo's choice is
  disabled and reads `fleet.repos.picker.registeredIn` with the project name (also when `projectDeleted` is true;
  no separate deleted label). Choosing a repo sets the form's
  `owner` and `name` values and shows the choice as selected. A link button `fleet.repos.picker.manual` switches
  to the typed owner and name inputs.
- **Unavailable listing.** When the GET rejects, or answers without an `accounts` array, the dialog shows the typed
  owner and name inputs with the note `fleet.repos.picker.unavailable`. The picker search input is not rendered in
  this state, so the owner input is the first text input, as before.
- **Empty listing.** Zero repos across all accounts shows `fleet.repos.picker.empty` and a link to `installUrl`
  (`target="_blank"`, `rel="noopener noreferrer"`).
- **Fixed project.** With `projectSlug` set, the project select is not rendered and the body's `projectSlug` is
  that prop. The Repositories page passes `projects: []` with it.
- **Repositories page** `/[project]/repos`: header `fleet.repos.project.title`; table with Repository
  (`owner/name` linking to `/<slug>/fleet/repos/<id>/config`; a GitLab row also shows its `host`), Default branch,
  Auto review (on/off), and a Dispatch link `/<slug>/fleet/dispatch?repoId=<id>`. An "Add repository" button
  (`fleet.repos.project.add`) when the global `fleet.repo.create` key is held, otherwise the text
  `fleet.repos.project.askAdmin`. A response with `hasNext` shows `fleet.repos.project.more` ("Showing the first
  100 repositories.").
- **New i18n keys.** `fleet.repos.picker.{loading, search, refresh, private, registeredIn, required, empty,
  install, truncated, unavailable, manual}`; `fleet.repos.project.{title, add, askAdmin, empty, noPermission, more,
  repository, defaultBranch, autoReview, on, off, dispatch}`; `nav.repositories`; `fleet.dispatch.addRepoLink`;
  `fleet.jobs.emptyRepos`, `fleet.jobs.emptyDispatch`; `fleet.threads.new.noRepos`, `fleet.threads.new.noReposLink`.
  All in both `en.json` and `zh.json`.
- **Sidebar.** The link is shown to every member, like its sibling project links; the page itself enforces the
  project `fleet.repo.read` key. The project block's Fleet section starts with a `Repositories` link (`nav.repositories`) to
  `/<slug>/repos`, before Fleet overview, inline in the template like its neighbours (the layout tests pin source
  order). Breadcrumb `Koda / <slug> / Repositories`.
- **Docs.** `docs/ux/redesign/MASTER-PLAN.md` gets a Decisions log row for the Repositories page (owned by US-004).

### Failure Handling

| Case | Behaviour |
|:---|:---|
| App not configured (`isGitHubAppConfigured` false) | `listAvailableRepos` rejects `RepoCheckException('github_app_not_configured')` before any HTTP call; the route answers 422 with that reason; the dialog falls back to typed inputs with the unavailable note |
| `GET /app/installations` answers non-200 | reject `provider_error` (fail-closed: no partial listing) |
| Listing token mint for one installation fails | reject with the mapped reason (`app_not_installed`, `app_permissions_insufficient`, `provider_error`); no partial listing |
| `GET /installation/repositories` answers non-200 | reject `provider_error` |
| A 200 list body of the wrong envelope (installations not an array; `repositories` missing or not an array) | reject `provider_error` |
| A list entry lacks a string `owner.login`, `name` or `default_branch`, or a boolean `private` | reject `provider_error` |
| Forge unreachable / timeout | `FleetHttpClient` already rejects `provider_unreachable`; propagated unchanged |
| Any listing failure | not cached; the next request lists again |
| Web: listing GET fails | typed owner/name inputs + `fleet.repos.picker.unavailable`; submit works as before |
| Web: project repos GET fails | `ErrorState`; Retry re-issues the GET |
| Web: no project `fleet.repo.read` | the Repositories page shows `fleet.repos.project.noPermission` and issues no GET |

## Out of Scope

- A GitLab listing in the picker (`/projects?membership=true`): GitLab keeps the typed host, owner, name and token form.
- GitHub Enterprise: `installUrl` always points at github.com and only github.com rows are matched as registered.
- A project-scoped `fleet.repo.create` grant: adding a repo stays a global grant (owner ruling 2026-12-11).
- The create-project wizard (including #605's Repositories step in the create-project flow), project setup checklist, Key derived from the name and the slug-vs-name header fixes (feature `project-setup-wizard`).
- Folding the per-project VCS Integration (`VcsConnection`) into repos, the App `issues: read` permission and retiring the PAT form (feature `repo-issue-import`, which closes #607).
- A no-repos notice on the workspace-level `/threads/new` page: only the project New thread page changes.
- Removing or editing a repo from the project Repositories page: delete and per-repo settings stay on `/admin/fleet/repos` and the repo config page.
- A partial listing when one installation fails: the listing is fail-closed.
- A shared or single-flight cache: the cache is one in-process entry, two concurrent misses may both list, and each API instance lists on its own.
- Paging the project Repositories page past `FLEET_LIST_SIZE` (100) rows: the `fleet.repos.project.more` note is shown instead.
- Hiding archived repos in the picker.
- US-002 only: per-user cache partitioning. Every caller of the route holds the same global `fleet.repo.create` key, so one shared listing does not widen access.
- US-002 only: rate limiting beyond the 60-second cache. The route is a global-admin read, and GitHub rate limits answer as `provider_error`.

## Stories

### US-001: List the repos every GitHub App installation can reach

No dependencies. Workdir: `apps/api`.

Adds `GitHubAppClient.listAvailableRepos()` and its types and constants in `github-available-repos.ts`: lists
installations with the App JWT, skips suspended ones, mints one metadata-read token per installation, pages
through its repositories, and reports truncation, in the order and with the bounds stated in Design → Limits and
constants.

### US-002: The available-repos route with registration marks and a short cache

Depends on US-001. Workdir: `apps/api`.

Adds `IFleetRepoRepository.listGithubComIdentities()` (Prisma implementation), `FleetAvailableReposService`,
`FleetAvailableReposController` (`GET /fleet/repos/available`, global `fleet.repo.create`), the query and response
DTOs, and registers both in `FleetReposModule`. Regenerates `openapi.json` with `bun run generate` run from the repo
root.

**Verification note:** `openapi.json` is regenerated, never hand-edited; `bun run type-check` in `apps/api` is the
static gate.

### US-003: Repo picker in the add-repo dialog

Depends on US-002. Workdir: `apps/web`.

Adds `useAvailableRepos` and `components/fleet/RepoPicker.vue`, wires them into `AddRepoDialog.vue` for GitHub with
the typed fallback, and adds the optional `projectSlug` prop. New keys under `fleet.repos.picker` in `en.json` and
`zh.json`.

### US-004: Repositories page in each project

Depends on US-003. Workdir: `apps/web`.

Adds `pages/[project]/repos.vue` and `useProjectRepos`, the `Repositories` link at the top of the project block's
Fleet section in `layouts/default.vue` with its breadcrumb leaf, the command palette entry `repos`, keys under
`fleet.repos.project` and `nav.repositories` in both locales, and a Decisions log row in
`docs/ux/redesign/MASTER-PLAN.md`.

### US-005: Empty states that lead to the Repositories page

Depends on US-004. Workdir: `apps/web`.

Dispatch, the project New thread page and the fleet jobs list link to `/<slug>/repos` when there is nothing to work
on. Changes the en text of `fleet.dispatch.noRepos` to "No repositories in this project yet." (zh to match) and adds
the link keys.

### Context Files

**US-001**
- `apps/api/src/fleet/git-broker/github-app-client.ts`
- `apps/api/src/fleet/git-broker/fleet-http-client.ts`
- `apps/api/src/fleet/git-broker/repo-check.exception.ts`
- `apps/api/src/config/fleet.config.ts`
- `apps/api/src/fleet/git-broker/github-app-client.spec.ts`

**US-002**
- `apps/api/src/fleet/repos/project-fleet-repos.controller.ts`
- `apps/api/src/fleet/repos/fleet-repos.module.ts`
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts`
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts`
- `apps/api/src/fleet/repos/dto/fleet-repo.dto.ts`

**US-003**
- `apps/web/components/fleet/AddRepoDialog.vue`
- `apps/web/composables/useFleetRepos.ts`
- `apps/web/lib/fleet-types.ts`
- `apps/web/tests/components/add-repo-dialog-gitlab.spec.ts`
- `apps/web/tests/helpers/fleet-harness.ts`

**US-004**
- `apps/web/layouts/default.vue`
- `apps/web/components/CommandPalette.vue`
- `apps/web/pages/admin/fleet/repos.vue`
- `apps/web/composables/usePermissions.ts`
- `apps/web/components/EmptyState.vue`

**US-005**
- `apps/web/pages/[project]/fleet/dispatch.vue`
- `apps/web/pages/[project]/threads/new.vue`
- `apps/web/pages/[project]/fleet/index.vue`
- `apps/web/tests/pages/fleet-dispatch-page.spec.ts`
- `apps/web/tests/pages/threads-new-page.spec.ts`

### Creates

**US-001**
- `apps/api/src/fleet/git-broker/github-available-repos.ts`
- `apps/api/src/fleet/git-broker/github-app-client.available-repos.spec.ts`

**US-002**
- `apps/api/src/fleet/repos/fleet-available-repos.service.ts`
- `apps/api/src/fleet/repos/fleet-available-repos.controller.ts`
- `apps/api/src/fleet/repos/dto/available-repos.dto.ts`
- `apps/api/src/fleet/repos/dto/list-available-repos.query.ts`
- `apps/api/src/fleet/repos/fleet-available-repos.service.spec.ts`
- `apps/api/test/integration/fleet/fleet-repos-available.integration.spec.ts`

**US-003**
- `apps/web/composables/useAvailableRepos.ts`
- `apps/web/components/fleet/RepoPicker.vue`
- `apps/web/tests/components/add-repo-dialog-picker.spec.ts`

**US-004**
- `apps/web/pages/[project]/repos.vue`
- `apps/web/composables/useProjectRepos.ts`
- `apps/web/tests/pages/project-repos-page.spec.ts`
- `apps/web/tests/layouts/project-repos-nav.spec.ts`

**US-005**
- `apps/web/tests/pages/project-no-repos-empty-states.spec.ts`

### Modifies

**US-001**
None. The new method and its private mint helper are additive; `mintScopedToken` and every existing caller keep their behaviour.

**US-002**
- `openapi.json` — regenerated by `bun run generate` from the repo root to add the available-repos route and the AvailableReposDto schema; never edited by hand (the generated CLI client is gitignored, so only this file changes in git).

Every existing test stays as it is: `fleet-repos.module.spec.ts` checks exports with `toContain` / `not.toContain` only, `IFleetRepoRepository` test doubles are cast (`as unknown as IFleetRepoRepository`), and `FleetReposController` keeps its constructor because the route lives on a new controller.

**US-003**
- `apps/web/tests/components/add-repo-dialog-gitlab.spec.ts` — its `apiMock().get` is a bare `jest.fn()` that answers `undefined`; that is the unavailable-listing case, so the typed owner and name inputs stay the first text inputs and AC-12's GitHub submit still posts exactly `{ projectSlug, provider, owner, name }`. Only fixture wiring a new global (for example the picker component or `useAvailableRepos`) may change; every assertion stays.
- `apps/web/tests/pages/admin-fleet-repos.spec.ts` — the `Fleet AddRepoDialog (behaviour)` mounts pass `get: jest.fn()`; the invariant that exactly two `fleet-select` stubs render (project and provider) stays, because the picker uses no `FleetNativeSelect`. Only mount globals the picker needs may be added.

**US-004**
- `docs/ux/redesign/MASTER-PLAN.md` — gains one Decisions log row: the per-project Repositories page, first link of the project Fleet section (owner ruling 2026-12-11, #605/#606); no other row changes.

Every existing test stays as it is: the layout tests (`sidebar-groups.spec.ts`, `fleet-jobs-nav.spec.ts`) assert links with `toContain` and relative order of named links (Fleet overview before Fleet jobs); a new link before Fleet overview keeps both true.

**US-005**
None. No existing test pins the `fleet.dispatch.noRepos` text or the `dispatch-no-repos` element, `threads-new-page.spec.ts` mounts with one repo by default (so its scope-default assertions are unaffected), and the jobs page's empty state only gains an action slot.

### Seams

- US-001 → US-002: `GitHubAppClient.listAvailableRepos()` and the `AvailableRepoListing` type, consumed by `FleetAvailableReposService.list`.
- US-002 → US-003: the `GET /fleet/repos/available` response shape in Design (`accounts[].repos[].registered`, `installUrl`, `truncated`), consumed by `useAvailableRepos`; the web type mirrors it in `lib/fleet-types.ts` as `FleetAvailableRepos`.
- US-003 → US-004: `AddRepoDialog`'s `projectSlug` prop and its `created` event, used by the Repositories page.
- US-004 → US-005: the route `/<slug>/repos`, which the empty states link to.

## Acceptance Criteria

### US-001

1. [unit] With the App configured and `FleetHttpClient.request` stubbed, `listAvailableRepos()` first calls `GET <api>/app/installations?per_page=100&page=1` with an `authorization` header of `Bearer <App JWT>`.
2. [unit] For a listed installation with `id` 7, `listAvailableRepos()` calls `POST <api>/app/installations/7/access_tokens` with a body equal to `{ permissions: { metadata: 'read' } }`, carrying no `repositories` key.
3. [unit] `listAvailableRepos()` reads `GET <api>/installation/repositories?per_page=100&page=1` with an `authorization` header of `Bearer <minted token>` for that installation.
4. [unit] An installation `{ id: 7, account: { login: 'acme', type: 'Organization' } }` whose repositories page holds `{ owner: { login: 'acme' }, name: 'app', private: true, default_branch: 'main' }` yields an installation entry `{ installationId: 7n, account: 'acme', accountType: 'Organization', repos: [{ owner: 'acme', name: 'app', private: true, defaultBranch: 'main' }] }`.
5. [unit] A repositories page whose `repositories` array holds exactly 100 entries is followed by a request for `page=2`, and the installation's `repos` hold the entries of both pages.
6. [unit] When `GET /app/installations` answers 200 with a body that is not an array, or `GET /installation/repositories` answers 200 with a body whose `repositories` is missing or not an array, `listAvailableRepos()` rejects with a `RepoCheckException` whose `reason` is `provider_error`.
7. [unit] An installation whose `suspended_at` is a non-null string gets no token mint and is absent from `installations`.
8. [unit] When every one of `MAX_REPO_PAGES_PER_INSTALLATION` (10) repository pages holds 100 entries, no 11th page is requested and the result has `truncated: true`.
9. [unit] When every one of `MAX_INSTALLATION_PAGES` (5) installation pages (each a bare array) holds 100 entries, pages 1 to 5 of `/app/installations` are requested, no 6th page is requested and the result has `truncated: true`.
10. [unit] When `GET /app/installations` answers any non-200 status (500 in the test), `listAvailableRepos()` rejects with a `RepoCheckException` whose `reason` is `provider_error`.
11. [unit] When the listing token mint answers status 404, `listAvailableRepos()` rejects with a `RepoCheckException` whose `reason` is `app_not_installed`.
12. [unit] When a repositories page answers any non-200 status (403 in the test), `listAvailableRepos()` rejects with a `RepoCheckException` whose `reason` is `provider_error`.
13. [unit] A repository entry that lacks a string `owner.login`, a string `name`, a string `default_branch` or a boolean `private` makes `listAvailableRepos()` reject with a `RepoCheckException` whose `reason` is `provider_error`.
14. [unit] With `githubAppSlug` unset, `listAvailableRepos()` rejects with a `RepoCheckException` whose `reason` is `github_app_not_configured` and `FleetHttpClient.request` is never called.
15. [unit] When the listing token mint answers 403 or 422, `listAvailableRepos()` rejects with a `RepoCheckException` whose `reason` is `app_permissions_insufficient`, and any other non-201 status rejects with `reason` `provider_error`.

### US-002

1. [integration] `GET /api/fleet/repos/available?provider=github` by a user without a global `fleet.repo.create` grant answers 403.
2. [integration] `GET /api/fleet/repos/available?provider=gitlab` by a global `fleet.repo.create` holder answers 400.
3. [integration] With `GitHubAppClient.listAvailableRepos` stubbed to return installation `7n` (`acme`, `Organization`) holding repo `acme/app`, the route answers 200 with `provider` `'github'`, `installationId` `'7'`, `account` `'acme'` and `installUrl` `https://github.com/apps/<githubAppSlug>/installations/new`.
4. [unit] `FleetAvailableReposService.list` orders `accounts` by `account` and each account's `repos` by `name`, case-insensitively (`beta` after `Alpha`).
5. [unit] A listed `acme/app` is returned with `registered` `{ repoId, projectSlug, projectName, projectDeleted }` taken from a `listGithubComIdentities()` row whose owner and name are `ACME` and `App`.
6. [integration] A GitLab `FleetRepo` row with owner `acme` and name `app` leaves the listed GitHub repo `acme/app` with `registered: null`.
7. [unit] Two `list({ refresh: false })` calls 59 seconds apart on the fake clock call `GitHubAppClient.listAvailableRepos` once and return the same `fetchedAt`.
8. [unit] When `listGithubComIdentities()` gains a row for `acme/app` between two cached calls, the second response marks `acme/app` registered while `listAvailableRepos` was still called once.
9. [unit] A `list({ refresh: false })` call exactly 60 seconds after the cached listing calls `GitHubAppClient.listAvailableRepos` again.
10. [unit] `list({ refresh: true })` within the TTL calls `GitHubAppClient.listAvailableRepos` again.
11. [integration] When `GitHubAppClient.listAvailableRepos` rejects `RepoCheckException('provider_error')`, the route answers 422 with `reason` `provider_error`, and when it rejects `RepoCheckException('github_app_not_configured')`, the route answers 422 with `reason` `github_app_not_configured`.
12. [unit] After a `list` call whose listing rejected, the next `list({ refresh: false })` call calls `GitHubAppClient.listAvailableRepos` again.
13. [unit] When the minted listing token is `ghs_secret` inside the stubbed client, no string field anywhere in the `list` result equals `ghs_secret`.
14. [integration] `listGithubComIdentities()` returns a GitHub row on host `https://github.com/` and omits a GitHub row on host `https://ghe.example.com`.
15. [integration] A GitHub row whose project is soft-deleted is returned by `listGithubComIdentities()` with `project.deleted` true, and the route marks that listed repo `registered` with `projectDeleted: true`.

### US-003

1. [unit] Mounting `AddRepoDialog` with `open: true` and the default provider `github` calls `$api.get('/fleet/repos/available', { query: { provider: 'github' } })` once.
2. [unit] When the listing answers with accounts `acme` and `beta`, the dialog renders `fleet-repo-picker` with two group headings `acme` and `beta` and renders no owner or name text input.
3. [unit] Typing `ap` into `fleet-repo-picker-search` keeps the option `acme/app` and hides the option `beta/tools`.
4. [unit] An option whose `registered` is `{ projectName: 'Koda', … }` is disabled and its text includes the en text of `fleet.repos.picker.registeredIn` with `Koda`.
5. [unit] Choosing `acme/app`, choosing project `koda`, then submitting posts `/fleet/repos` with exactly `{ projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'app' }`.
6. [unit] Submitting with no picker option chosen sends no POST and shows the en text of `fleet.repos.picker.required`.
7. [unit] A listing whose accounts hold zero repos in total shows `fleet.repos.picker.empty` and a link whose `href` is the listing's `installUrl`, with `target` `_blank` and `rel` `noopener noreferrer`.
8. [unit] A listing with `truncated: true` shows the en text of `fleet.repos.picker.truncated`.
9. [unit] Clicking the picker's Refresh button calls `$api.get('/fleet/repos/available', { query: { provider: 'github', refresh: 'true' } })`.
10. [unit] When the listing GET rejects, the dialog shows the `fleet.repos.picker.unavailable` note and the owner and name text inputs, and typing `acme` and `app` then submitting posts exactly `{ projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'app' }`.
11. [unit] Clicking `fleet.repos.picker.manual` hides `fleet-repo-picker` and shows the owner and name text inputs.
12. [unit] Switching the provider to `gitlab` hides `fleet-repo-picker` and shows the owner, name, host and token inputs.
13. [unit] With the prop `projectSlug: 'koda'`, no `fleet-repo-project` select is rendered and a GitHub submit posts `projectSlug` `'koda'`.
14. [unit] When the listing GET resolves `undefined`, the dialog shows the `fleet.repos.picker.unavailable` note and the owner and name text inputs, and no `fleet-repo-picker`.

### US-004

1. [unit] Rendering the default layout on route `/koda/repos` shows a sidebar link to `/koda/repos` labelled with the en text of `nav.repositories`.
2. [unit] On route `/koda/repos` the layout's breadcrumb items are `Koda` (to `/`), `koda` (to `/koda`) and the en text of `nav.repositories`.
3. [unit] Inside project `koda`, the command palette offers an entry with id `repos` whose run navigates to `/koda/repos`.
4. [unit] Mounting `pages/[project]/repos.vue` for `koda` with project `fleet.repo.read` calls `$api.get('/projects/koda/fleet/repos', { query: { size: '100' } })` and renders one row per returned repo.
5. [unit] A row for repo id `r1` named `acme/app` links `acme/app` to `/koda/fleet/repos/r1/config`.
6. [unit] A GitLab row shows its `host` next to its `owner/name`.
7. [unit] Each row has a link to `/koda/fleet/dispatch?repoId=r1` for repo id `r1`.
8. [unit] With the global `fleet.repo.create` key, the page shows an "Add repository" button, and clicking it opens `FleetAddRepoDialog` with the prop `projectSlug` `'koda'`.
9. [unit] A `created` event from the dialog appends the created repo as a row without a second GET.
10. [unit] Without the global `fleet.repo.create` key, no "Add repository" button renders and the en text of `fleet.repos.project.askAdmin` is shown.
11. [unit] An empty repo list renders `EmptyState` with the en text of `fleet.repos.project.empty`, and its action shows the "Add repository" button only when the global `fleet.repo.create` key is held.
12. [unit] Without the project `fleet.repo.read` key, the page shows the en text of `fleet.repos.project.noPermission` and issues no GET.
13. [unit] When the GET rejects, the page renders `ErrorState`, and its retry issues the GET again.
14. [unit] A response with `hasNext: true` shows the en text of `fleet.repos.project.more`.

### US-005

1. [unit] The dispatch page for project `koda` with zero repos shows `dispatch-no-repos` with the en text of `fleet.dispatch.noRepos` and a link `dispatch-no-repos-link` to `/koda/repos`.
2. [unit] The project New thread page for `koda`, with zero repos and scope `REPO`, shows `thread-new-no-repos` with a link to `/koda/repos`.
3. [unit] On the same page, choosing scope `PROJECT` hides `thread-new-no-repos`.
4. [unit] The project New thread page with one repo renders no `thread-new-no-repos`.
5. [unit] The project New thread page with zero repos still has scope `REPO` selected by default.
6. [unit] The fleet jobs page for `koda` with an empty job list renders an `EmptyState` action link `fleet-jobs-empty-repos` to `/koda/repos`.
7. [unit] With the project `fleet.job.dispatch` key, the same empty state also links `fleet-jobs-empty-dispatch` to `/koda/fleet/dispatch`.
8. [unit] Without the project `fleet.job.dispatch` key, the empty state renders no `fleet-jobs-empty-dispatch` link.
9. [unit] The en text of `fleet.dispatch.noRepos` is "No repositories in this project yet.", and every new link key is a non-empty string in both `en.json` and `zh.json`.
