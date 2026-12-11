<!-- spec-writing: completed-through-phase-5 -->
# SPEC: Project setup wizard (create-project wizard, setup checklist on the project home, project name in the header)

Closes: #605

## Summary

The second of three features split out of #607 (Round 4 UI/UX audit rows R4-1, R4-3, R4-5; owner rulings
2026-12-11). Feature `project-repositories` (#616) added the per-project Repositories page and the repo picker. This
feature adds the path that leads a new project to them:

1. **Create-project wizard** at `/projects/new`, replacing `CreateProjectDialog`. Step 1 *Basics* (name; slug and
   key derived from the name; description) creates the project. Steps 2-4 work on the created project and can each
   be skipped: *Repositories* (add repos through the #606 picker), *People and agents* (the existing members and
   invites panels), *Ready check* (setup status plus the Knowledge card).
2. **Setup checklist card** on the project home (the board at `/<slug>`) for every project, including those made
   without the wizard. It lists what is still missing (repositories, an agent, an online runner, knowledge indexing),
   links to where each is fixed, and goes away once everything is done or the viewer dismisses it.
3. **Project name instead of slug** in the board header and in the project breadcrumb (R4-5).

This closes #605: its Repositories step in the create-project flow is step 2, and its Repositories page and empty
states shipped in #616. Folding VCS Integration into repos stays in feature `repo-issue-import`, which closes #607.

## Motivation

- `CreateProjectDialog.vue` has three inputs (name, slug, key) and no description, although `CreateProjectDto`
  accepts `description`. The key is not derived from the name; an empty key shows "Key must be at least 2
  characters" with no word on what a key is (the ticket prefix). The shadcn `FormLabel` renders a `<label>` with no
  `for` and `FormControl` is a bare slot, so each input's accessible name is its placeholder ("My Awesome Project").
- After a successful create the user stays on the dashboard with a toast. Nothing leads to repositories, members,
  agents or runners, so the new project cannot run threads or dispatch until the user finds those pages.
- `POST /projects` is `@ApprovalGated()`: under an approval policy it answers 202 with an `ApprovalRequestSummary`
  instead of the project. The dialog treats every 2xx as created and toasts "Project created successfully".
- The dialog's zod schema allows a one-letter name and a slug like `a--b` or `-a`; the API rejects both
  (`@MinLength(2)` on name, `^[a-z0-9]+(-[a-z0-9]+)*$` on slug), so the user learns it only after submit.
- A new project has no first-run guidance: empty board columns, no hint about repos, agents or runners. The board
  `h1` and the project breadcrumb show the slug (`audit-probe`) while the sidebar switcher shows the name.

## Design

### Owner decisions (2026-12-11)

- The wizard is a page, `/projects/new`, not a dialog. Step 1 creates the project; steps 2-4 operate on the real
  project and reuse existing components. `CreateProjectDialog` is retired.
- Ready check covers an online runner and knowledge indexing. A model-availability check waits for #608 (Model
  access page).
- The setup checklist disappears when every item it shows is done, or when the viewer dismisses it. Dismissal is
  per browser (`localStorage`), with no API change.
- Key rule: two or more words give their initials (at most 6); one word gives its first 4 letters. Once the user
  edits the slug or key by hand, that field stops following the name.

### Limits and constants

| Name | Value | Where | Meaning |
|:---|:---|:---|:---|
| `KEY_INITIALS_MAX` | 6 | `apps/web/lib/project-create.ts` | most initials taken from a multi-word name (the API's key maximum) |
| `KEY_WORD_PREFIX` | 4 | same file | letters taken from a one-word name |
| `KEY_MIN` | 2 | same file | a derived key shorter than this is returned as `''` |
| `WIZARD_STEPS` | `['basics', 'repos', 'people', 'ready']` | same file | step ids, in order; also the `?step=` values |
| `SETUP_DISMISS_PREFIX` | `'koda.projectSetup.dismissed.'` | `apps/web/components/ProjectSetupChecklist.vue` | `localStorage` key prefix; the slug is appended |

### Integration

Read-only (verified):

- `POST /projects` (`apps/api/src/projects/projects.controller.ts`): global `project.create`, `@ApprovalGated()`.
  Body `CreateProjectDto` = `name` (string, min 2), `slug` (`^[a-z0-9]+(-[a-z0-9]+)*$`), `key` (`^[A-Z]{2,6}$`),
  optional `description`. Answers the created `ProjectResponseDto` (`id`, `name`, `slug`, `key`, …), or 202 with an
  `ApprovalRequestSummary` (`permissionKey: 'project.create'`, `status: 'pending'`), or 409 for a taken slug or key.
  No API change in this feature.
- `pendingApproval(result, permissionKey)` (`apps/web/lib/approval-requests.ts`): true when `result` is a pending
  `ApprovalRequestSummary` for that key. `useAdminUsers.resetTwoFactor` shows the discriminated-outcome pattern this
  feature follows.
- `useProjectRepos(slug: () => string)` (`apps/web/composables/useProjectRepos.ts`): `repos`, `hasMore`,
  `loadFailed`, `pending`, `load()`, `append(repo)`.
- `FleetAddRepoDialog` (`apps/web/components/fleet/AddRepoDialog.vue`): props `open`, `projects`, `projectSlug?`;
  emits `created` with the new `FleetRepo`. With `projectSlug` set and `projects: []`, the project is fixed.
- `ProjectMembersPanel` (props `slug`, `projectId`) and `ProjectInvitesPanel` (prop `slug`, emits `member-added`):
  each gates its own actions on project permission keys, as on Settings → Members.
- `SettingsKnowledgeCard` (prop `slug`): per-repo index status and Re-index, gated on `fleet.knowledge.read`,
  `fleet.knowledge.repo.reindex`, `fleet.knowledge.patterns.update` inside the card.
- Reads used for setup status, each with the project permission key its route requires:
  - `GET /projects/:slug/fleet/repos` (`fleet.repo.read`), page `{ records: FleetRepo[], hasNext }`.
  - `GET /projects/:slug/members` (`member.read`), page `{ total, records, hasNext }`. With `principals=all` the
    listing is the user rows followed by the agent rows and `total` counts both; without it, users only.
  - `GET /projects/:slug/fleet/runners` (`fleet.runner.read`), page of `FleetRunnerSummary` (`enabled`, `online`).
  - `GET /projects/:slug/knowledge/repos` (`fleet.knowledge.read`): `{ enabled, repos: [{ repoId, status }] }`,
    `status` one of `idle | running | failed | skipped | never`.
- `useProjectPermissionsFor(slug: () => string | null)` and `useGlobalPermissions()`
  (`apps/web/composables/usePermissions.ts`): `permissions` ref with `has(key)`.
- `SETTINGS_TABS` (`apps/web/lib/settings-tabs.ts`): `members` and `knowledge` are valid `?tab=` values of
  `/<slug>/settings`.
- `ProjectSwitcher.vue` loads `GET /projects` (`id`, `slug`, `name`) and already resolves the current slug's name
  for its own label.

Changed (baseline only locates the code; implement the target):

- `useProjectRef(slug)` (`apps/web/composables/useProjectRef.ts`).
  Baseline: `useProjectRef(slug: string)` returns `{ id, load }`; `load()` reads `GET /projects/:slug` and sets `id`.
  Target: `useProjectRef(slug: string | (() => string))` returns `{ id, name, load }`. `load()` reads the slug at call
  time (calling the getter when one is given) and also sets `name` to the answer's `name` when it is a non-empty
  string, else `null`. Existing callers pass a string and read only `id` and `load`, so they keep working.
- `ProjectSwitcher.vue`.
  Baseline: no emits; `load()` reads `GET /projects` once per mount (`loading$` is reused).
  Target: emits `current-name` with `{ slug, name }` for the `current` slug (a) when its list load resolves and holds
  that slug, and (b) when `current` changes to a slug the loaded list holds. When `current` changes to a slug the
  loaded list does not hold (a project created after the first load), it reads `GET /projects` again once (dropping
  the reused `loading$`) and emits if the new list holds it. It never emits for a slug no list holds.
- `layouts/default.vue`.
  Baseline: the project crumb's label is the slug.
  Target: holds `currentProjectName = ref<{ slug: string; name: string } | null>(null)` and a function
  `onCurrentProjectName(payload)` that stores it, bound in the template as
  `<ProjectSwitcher :current="projectSlug" @current-name="onCurrentProjectName" />` (the listener after `:current`).
  Every project crumb's label is `currentProjectName.name` when `currentProjectName.slug` equals the route's project
  slug, else the slug. No watcher is needed: a stale name for another slug is simply not used. The layout uses no
  auto-import beyond those it already uses.
- `pages/[project]/index.vue` (the board).
  Baseline: `PageHeader :title="slug"`.
  Target: title is the project name from `useProjectRef(slug).load()`, called once in setup (not through
  `useAsyncData`, which the board specs stub with ticket data), once it resolves; the slug until then or when the
  read fails. Renders `ProjectSetupChecklist` above the board.
- `pages/index.vue` (dashboard).
  Baseline: both "New Project" buttons (page header, and the empty-workspace `EmptyState`) open `CreateProjectDialog`.
  Target: both call `navigateTo('/projects/new')` and render only when the global `project.create` key is held.
- `pages/projects.vue` moves to `pages/projects/index.vue` unchanged (the same 301 to `/`). With `projects.vue` beside
  a `projects/` directory Nuxt would make it the parent route of `/projects/new`, and its redirect would fire there.

New code:

- `apps/web/lib/project-create.ts`:
  ```ts
  export const KEY_INITIALS_MAX = 6
  export const KEY_WORD_PREFIX = 4
  export const KEY_MIN = 2
  export const WIZARD_STEPS = ['basics', 'repos', 'people', 'ready'] as const
  export type WizardStep = (typeof WIZARD_STEPS)[number]
  export function deriveProjectSlug(name: string): string
  export function deriveProjectKey(name: string): string
  export function wizardStep(query: unknown, hasProject: boolean): WizardStep
  export function createProjectSchema(t: (key: string) => string) // zod object: name, slug, key, description
  ```
  - `deriveProjectSlug`: lowercase; every run of characters outside `[a-z0-9]` becomes one `-`; leading and trailing
    `-` are removed. `'My  Awesome Project!'` gives `'my-awesome-project'`; `'测试'` gives `''`.
  - `deriveProjectKey`: the words are the maximal runs of ASCII letters `[A-Za-z]`. Two or more words: the first
    letter of each, uppercased, at most `KEY_INITIALS_MAX`. One word: its first `KEY_WORD_PREFIX` letters,
    uppercased. A result shorter than `KEY_MIN` is `''`. `'Audit Probe'` → `'AP'`, `'pulse'` → `'PULS'`,
    `'ui'` → `'UI'`, `'nax-agent v2'` → `'NAV'`, `'x'` → `''`, `'测试'` → `''`.
  - `wizardStep(query, hasProject)`: `query` is the `?step=` value (string or array, first element used). Without a
    project the step is always `'basics'`; `hasProject` is true when the first string value of `?project=` is
    non-empty. With a project, `'repos'`, `'people'` or `'ready'` is returned as given and
    anything else (missing, unknown, `'basics'`) is `'repos'`: step 1 is never shown again for a created project.
  - `createProjectSchema(t)`: `name` trimmed, min 2 (`projects.validation.nameMin`); `slug` matching
    `^[a-z0-9]+(-[a-z0-9]+)*$` (`projects.validation.slugFormat`); `key` matching `^[A-Z]{2,6}$` (existing
    `keyMin` / `keyMax` / `keyFormat` messages); `description` optional string.
- `apps/web/composables/useCreateProject.ts`:
  ```ts
  export interface CreateProjectInput { name: string; slug: string; key: string; description?: string }
  export type CreateProjectOutcome =
    | { kind: 'created'; project: { id: string; slug: string; name: string } }
    | { kind: 'pending'; request: ApprovalRequestSummary }
  export function useCreateProject(): { create(input: CreateProjectInput): Promise<CreateProjectOutcome> }
  ```
  `create` posts `/projects` with `name` (trimmed), `slug`, `key`, and `description` only when it is non-empty after
  trimming. A rejected request rejects `create` unchanged; the caller presents it with `extractApiError`. A 2xx
  answer that is neither a pending `project.create` request nor an object with string `id`, `slug` and `name` rejects
  with `new Error('Unexpected answer to POST /projects')`.
- `apps/web/pages/projects/new.vue`: the wizard. State lives in the URL: `?project=<slug>&step=<step>`. The Basics
  form uses `useForm` with `toTypedSchema(createProjectSchema(t))` (vee-validate + zod, as `CreateProjectDialog`
  does); hand-edit tracking is local state beside the form.

**Imports.** Pages and components import `useProjectRef`, `useCreateProject`, `useProjectSetupStatus` and
`useProjectRepos` explicitly from `~/composables/<name>` (as `pages/[project]/memory.vue` does for `useProjectRef`),
never as Nuxt auto-imports: the web test helper `mountSfc` injects only its fixed auto-import list, so specs stub
these composables through `mountSfc`'s `alias` option (as `tests/pages/memory-retire-visibility.spec.ts` does).
Project permissions come from `useProjectPermissionsFor` in both callers: the wizard passes
`() => <the ?project= slug>`, the checklist `() => props.slug`; specs stub it through `globals` with `permissions`
and `pending`. The `can` both callers pass to `useProjectSetupStatus` is `(key) => permissions.value.has(key)`, read
at call time, never a `has` captured at setup (that would keep the fail-closed empty set).
- `apps/web/composables/useProjectSetupStatus.ts`:
  ```ts
  export type SetupItemKey = 'repos' | 'agents' | 'runner' | 'knowledge'
  export interface SetupItem { key: SetupItemKey; done: boolean }
  export function useProjectSetupStatus(slug: () => string, can: (key: string) => boolean): {
    items: Ref<SetupItem[]>; pending: Ref<boolean>; load(): Promise<void>
  }
  ```
- `apps/web/components/ProjectSetupChecklist.vue`: props `{ slug: string }`.

### Setup status

`load()` runs the reads below in parallel, each only when `can(key)` is true, then sets `items` in the fixed order
repos, agents, runner, knowledge. An item whose key is not held, or whose read rejects, is left out of `items`.

| Item | Key | Read | Done when |
|:---|:---|:---|:---|
| `repos` | `fleet.repo.read` | `GET /projects/:slug/fleet/repos`, query `{ size: '100' }` | `records` is non-empty |
| `agents` | `member.read` | `GET /projects/:slug/members` twice, query `{ principals: 'all', size: '1' }` and `{ size: '1' }` | the first `total` is greater than the second (some principal is an agent) |
| `runner` | `fleet.runner.read` | `GET /projects/:slug/fleet/runners`, query `{ size: '100' }` | some runner has `enabled` and `online` both true |
| `knowledge` | `fleet.knowledge.read` | `GET /projects/:slug/knowledge/repos` | every repo's `status` is not `'never'`; the item is left out when `enabled` is false or `repos` is empty |

A `load()` whose slug changed before its reads settled does not write `items`.

**When to load.** Project permissions fail closed while they are being read (`useProjectPermissionsFor` exposes
`EMPTY_PERMISSIONS` while `pending`), so a load at mount would skip every read. Both callers (the checklist card and
the Ready check step) call `load()` from a `watch` on the permission set with `immediate: true`, skipping while the
permissions' `pending` is true: the reads run once the permissions have resolved, and again if they change.

### Wizard behaviour

- **Access.** Step 1 renders the form only when the global `project.create` key is held; otherwise it shows
  `projects.wizard.noPermission`. Steps 2-4 need no global key: their panels gate their own actions.
- **Steps nav** (`data-testid="project-wizard-steps"`): the four step labels `projects.wizard.steps.{basics, repos,
  people, ready}` in order, the current one with `aria-current="step"`. With a project, the labels of steps 2-4 are
  buttons that `router.replace` to that step; step 1 is never a button.
- **Basics** (step 1): inputs Name, Slug, Key, Description (a `Textarea`). Each input has an `id`
  (`project-wizard-name`, `-slug`, `-key`, `-description`) equal to the `for` of a `<label>` with the text
  `projects.form.name` / `slug` / `key` / `projects.wizard.description`. Slug hint `projects.wizard.slugHint` and key
  hint `projects.wizard.keyHint` (with the current key as an example ticket ref, `{key}-12`) render under their
  inputs. While the slug has not been edited by hand it equals `deriveProjectSlug(name)`; the same holds for the key
  with `deriveProjectKey(name)`. A field counts as edited by hand once its `Input`'s `update:modelValue` leaves it
  different from the derived value; it then keeps the user's value for the rest of the visit. The key input keeps uppercasing and
  dropping characters outside `A-Z`, as today. Submit (`projects.form.create`) calls `useCreateProject().create`.
- **Load failure (steps 2-4):** the block's Retry button reads `common.retry`.
- **After create:** `router.replace({ path: '/projects/new', query: { project: <slug>, step: 'repos' } })`.
- **Steps 2-4** construct `useProjectRef(() => <the ?project= slug>)` and call `load()` from a `watch` on that slug
  with `immediate: true`, so the read runs after create and after a reload alike. The project name is the
  `PageHeader` `title` once it resolves (`projects.wizard.title` until then); panels that need the project id render
  only once `id` is non-null. Steps 2 and 3 have *Continue* (`projects.wizard.continue`, next step) and *Finish later*
  (`projects.wizard.finishLater`, `router.push('/<slug>')`); step 4 has *Go to project*
  (`projects.wizard.goToProject`, `router.push('/<slug>')`). None of them is ever disabled: every step after the
  first can be skipped.
- **Repositories** (step 2): without the project `fleet.repo.read` key it shows `fleet.repos.project.noPermission` and
  issues no GET (as `pages/[project]/repos.vue` does). Otherwise, the project's repos from `useProjectRepos`, one row per repo (`owner/name`, plus `host`
  for GitLab), an *Add repository* button (`fleet.repos.project.add`) that opens `FleetAddRepoDialog` with
  `projects: []` and `projectSlug` set, its `created` event passed to `append`. A rejected `load()` is caught (it rethrows, as on the
  Repositories page) and shows `ErrorState`. Without the global
  `fleet.repo.create` key the button is replaced by `fleet.repos.project.askAdmin`.
- **People and agents** (step 3): hint `projects.wizard.peopleHint`, `ProjectMembersPanel` (`slug`, `projectId`)
  and `ProjectInvitesPanel` (`slug`). When the global `agent.create` key is held, a link `projects.wizard.createAgent`
  to `/agents`.
- **Ready check** (step 4): one row per item of `useProjectSetupStatus` (`data-testid="project-ready-<key>"`) with
  its label `projects.setup.items.<key>` and a done or to-do state, then `SettingsKnowledgeCard` (`slug`).

### Checklist behaviour

- `ProjectSetupChecklist` (`data-testid="project-setup-checklist"`) loads `useProjectSetupStatus(() => props.slug, can)` with the
  project permissions, as Design → Setup status → When to load says. It renders nothing while loading, when `items` is empty, when every item is done, or
  when `localStorage` holds `SETUP_DISMISS_PREFIX + slug`.
- Each item row (`project-setup-item-<key>`) shows `projects.setup.items.<key>` and, when not done, an action:
  `repos` links to `/<slug>/repos`; `agents` to `/<slug>/settings?tab=members`; `knowledge` to
  `/<slug>/settings?tab=knowledge`; `runner` shows the text `projects.setup.runnerHint` and no link.
- A *Continue setup* link (`projects.setup.continue`) goes to `/projects/new?project=<slug>&step=repos`.
- *Dismiss* (`projects.setup.dismiss`) writes `'1'` under `SETUP_DISMISS_PREFIX + slug` and hides the card. When
  the write throws (storage blocked), the card still hides for the rest of the visit.

### New i18n keys (en and zh)

`projects.validation.nameMin`; `projects.wizard.{title, noPermission, description, slugHint, keyHint,
pendingApproval, viewApprovals, continue, finishLater, goToProject, peopleHint, createAgent, loadFailed}`;
`projects.wizard.steps.{basics, repos, people, ready}`; `projects.setup.{title, continue, dismiss, runnerHint,
done, todo}`; `projects.setup.items.{repos, agents, runner, knowledge}`.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| `POST /projects` answers 202 (approval pending) | `create` resolves `{ kind: 'pending' }`; the wizard stays on step 1 with the form values, shows `projects.wizard.pendingApproval` and a link `projects.wizard.viewApprovals` to `/approvals`; no navigation, no "created" toast |
| `POST /projects` rejects (409 slug or key taken, 400, 403, network) | the wizard stays on step 1 with the form values and shows `extractApiError(error)` in `data-testid="project-wizard-error"` |
| `GET /projects/:slug` fails for `?project=<slug>` on steps 2-4 | the wizard renders its own block (`data-testid="project-wizard-load-failed"`): the text `projects.wizard.loadFailed` and a Retry button that re-reads (`ErrorState` takes no message) |
| Step 2: `GET /projects/:slug/fleet/repos` rejects | `ErrorState`; its Retry re-issues the GET |
| `POST /projects` answers 2xx with an unexpected body | `create` rejects; the wizard shows `extractApiError(error)` as for any rejection |
| A setup-status read rejects | that item is left out; the other items still show |
| A setup-status read answers for a slug the page no longer shows | ignored |
| Board: `GET /projects/:slug` for the header fails | the header keeps the slug; no toast |
| `localStorage` read or write throws | the card treats the project as not dismissed on read; a dismiss still hides it for the visit |

## Out of Scope

- A model-availability check in the Ready check or the checklist: it waits for #608 (Model access page).
- Folding VCS Integration (`VcsConnection`) into repos, the App `issues: read` permission and retiring the PAT form (feature `repo-issue-import`, which closes #607).
- Creating an agent account inside the wizard: step 3 links to `/agents`; the connect-ready agent create flow is #609.
- Starting or registering a runner from the wizard or the checklist: the runner item only reports and explains.
- Editing a created project's name, slug or key in the wizard: step 1 is not shown again; edits stay on Settings → General.
- A server-side or per-user dismissal of the setup checklist: dismissal is per browser through `localStorage`.
- Changing the shared shadcn `FormLabel` / `FormControl` to link labels and inputs everywhere: the wizard sets `id` and `for` itself.
- Any API change: `POST /projects` and every read already exist.
- The workspace-level `/threads/new` page and the board's empty columns: the checklist card is the project's first-run guidance.
- Rewording the dashboard's empty-workspace hint for viewers without `project.create`: only the buttons are gated.
- A breadcrumb on `/projects/new`: the page keeps the layout's no-crumb branch for unknown global paths.
- US-003 only: client-side checks that a slug or key is free before submit; the API's 409 is shown instead.

## Stories

Ten stories, one capability: the path from "New Project" to a project that can run work. They are split by the
15-AC cap (counted as assertions) and by file, not by independent arcs.

### US-001: Derivation rules and the create schema

No dependencies. Workdir: `apps/web`.

Adds `lib/project-create.ts` with `deriveProjectSlug`, `deriveProjectKey`, `createProjectSchema` and the key
constants. Adds the `projects.validation.nameMin` key in `en.json` and `zh.json`.

### US-002: The step rule, the create call and the project name read

Depends on US-001. Workdir: `apps/web`.

Adds `WIZARD_STEPS` and `wizardStep` to `lib/project-create.ts`, `composables/useCreateProject.ts` with its
created-or-pending outcome, and extends `useProjectRef` with `name` and a getter slug.

### US-003: Wizard page shell and the Basics fields

Depends on US-002. Workdir: `apps/web`.

Adds `pages/projects/new.vue` with the steps nav, the step-1 access gate and the Basics fields: labelled inputs,
hints, and slug/key derivation with the hand-edit stop, on `useForm` with `createProjectSchema`. Moves
`pages/projects.vue` to `pages/projects/index.vue`. Adds the `projects.wizard.*` keys in both locales.

### US-004: Basics submit, the dashboard entry and retiring the dialog

Depends on US-003. Workdir: `apps/web`.

The Basics submit calls `useCreateProject` and handles the created, pending and rejected outcomes. Both dashboard
New Project buttons call `navigateTo('/projects/new')` and are gated on the global `project.create` key. Deletes
`components/CreateProjectDialog.vue` and its spec once the dashboard no longer uses it.

**Verification note:** the deletion is checked by the static gate, `bun run type-check` and `bun run build` in
`apps/web` (Nuxt fails to resolve a removed component that is still used), not by an AC.

### US-005: Setup status

Depends on US-001. Workdir: `apps/web`.

Adds `useProjectSetupStatus` with the four reads of Design → Setup status. Adds the `projects.setup.items.*`,
`projects.setup.done` and `projects.setup.todo` keys.

### US-006: Steps 2-4 frame

Depends on US-004. Workdir: `apps/web`.

With `?project=<slug>`, the wizard reads the project through `useProjectRef` on every slug change, shows its name as
the `PageHeader` title, and gives steps 2-4 their step buttons and Continue / Finish later / Go to project; a failed
read shows the wizard's own load-failed block.

### US-007: Wizard step 2 (Repositories)

Depends on US-006. Workdir: `apps/web`.

Fills step 2 with the project's repos, its `fleet.repo.read` gate, the load-failure state and the Add repository
dialog.

### US-008: Wizard steps 3 and 4 (People and agents, Ready check)

Depends on US-005, US-006. Workdir: `apps/web`.

Fills step 3 with the members and invites panels and the create-agent link, and step 4 with the setup-status rows
and `SettingsKnowledgeCard`, loading the status once the project permissions resolve.

### US-009: Project name in the board header and the breadcrumb

Depends on US-002. Workdir: `apps/web`.

The board header shows the project name through `useProjectRef`; `ProjectSwitcher` emits `current-name` and the
layout's project crumbs use it.

### US-010: Setup checklist card on the project home

Depends on US-005, US-009. Workdir: `apps/web`.

Adds `components/ProjectSetupChecklist.vue` and renders it above the board in `pages/[project]/index.vue`. Adds the
remaining `projects.setup.*` keys.

### Context Files

**US-001**
- `apps/web/components/CreateProjectDialog.vue`
- `apps/api/src/projects/dto/create-project.dto.ts`

**US-002**
- `apps/web/lib/approval-requests.ts`
- `apps/web/composables/useAdminUsers.ts`
- `apps/web/composables/useProjectRef.ts`
- `apps/web/tests/composables/useProjectRef.spec.ts`

**US-003**
- `apps/web/components/CreateProjectDialog.vue`
- `apps/web/pages/projects.vue`
- `apps/web/tests/helpers/mount-sfc.ts`
- `apps/web/tests/helpers/fleet-harness.ts`
- `apps/web/tests/pages/memory-retire-visibility.spec.ts`

**US-004**
- `apps/web/pages/index.vue`
- `apps/web/components/CreateProjectDialog.vue`
- `apps/web/tests/pages/home-dashboard.spec.ts`
- `apps/web/tests/e2e/projects.spec.ts`
- `apps/web/lib/approval-requests.ts`

**US-005**
- `apps/web/composables/useProjectMembers.ts`
- `apps/web/composables/useProjectRunnerSummaries.ts`
- `apps/web/components/SettingsKnowledgeCard.vue`
- `apps/web/lib/fleet-types.ts`

**US-006**
- `apps/web/composables/useProjectRef.ts`
- `apps/web/components/ErrorState.vue`
- `apps/web/components/PageHeader.vue`

**US-007**
- `apps/web/pages/[project]/repos.vue`
- `apps/web/composables/useProjectRepos.ts`
- `apps/web/tests/pages/project-repos-page.spec.ts`

**US-008**
- `apps/web/components/ProjectMembersPanel.vue`
- `apps/web/components/ProjectInvitesPanel.vue`
- `apps/web/components/SettingsKnowledgeCard.vue`
- `apps/web/composables/usePermissions.ts`
- `apps/web/pages/[project]/settings.vue`

**US-009**
- `apps/web/components/ProjectSwitcher.vue`
- `apps/web/layouts/default.vue`
- `apps/web/tests/layouts/default-breadcrumb-leaves.spec.ts`
- `apps/web/tests/components/page-titles.spec.ts`
- `apps/web/tests/layouts/sidebar-groups.spec.ts`

**US-010**
- `apps/web/pages/[project]/index.vue`
- `apps/web/composables/usePermissions.ts`
- `apps/web/lib/settings-tabs.ts`
- `apps/web/tests/components/board-layout.spec.ts`

### Creates

**US-001**
- `apps/web/lib/project-create.ts`
- `apps/web/tests/lib/project-create.spec.ts`

**US-002**
- `apps/web/composables/useCreateProject.ts`
- `apps/web/tests/composables/useCreateProject.spec.ts`
- `apps/web/tests/lib/project-wizard-step.spec.ts`

**US-003**
- `apps/web/pages/projects/new.vue`
- `apps/web/pages/projects/index.vue`
- `apps/web/tests/pages/project-wizard-basics.spec.ts`

**US-004**
- `apps/web/tests/pages/project-wizard-submit.spec.ts`

**US-005**
- `apps/web/composables/useProjectSetupStatus.ts`
- `apps/web/tests/composables/useProjectSetupStatus.spec.ts`

**US-006**
- `apps/web/tests/pages/project-wizard-frame.spec.ts`

**US-007**
- `apps/web/tests/pages/project-wizard-repos.spec.ts`

**US-008**
- `apps/web/tests/pages/project-wizard-people-ready.spec.ts`

**US-009**
- `apps/web/tests/pages/project-name-header.spec.ts`

**US-010**
- `apps/web/components/ProjectSetupChecklist.vue`
- `apps/web/tests/components/project-setup-checklist.spec.ts`

### Modifies

**US-001**
- `apps/web/i18n/locales/en.json` — gains the key `projects.validation.nameMin`; no existing key changes.
- `apps/web/i18n/locales/zh.json` — gains the key `projects.validation.nameMin`; no existing key changes.

**US-002**
None. `lib/project-create.ts` is this feature's own file from US-001; `useProjectRef` gains `name` and a getter overload additively; `useProjectRef.spec.ts` reads `id` and the issued GET only, and its existing callers (`BudgetBanner.vue`, `pages/[project]/memory.vue`, `pages/[project]/approvals.vue`) pass a string and read `id` and `load` only.

**US-003**
- `apps/web/pages/projects.vue` — removed and replaced by the new index page of the projects directory with the same body (the 301 to the dashboard), so that the wizard route is not a child route of a redirecting parent.
- `apps/web/i18n/locales/en.json` — gains the `projects.wizard` keys of Design → New i18n keys; no existing key changes.
- `apps/web/i18n/locales/zh.json` — gains the `projects.wizard` keys of Design → New i18n keys; no existing key changes.

**US-004**
- `apps/web/pages/index.vue` — both New Project buttons (page header and the empty-workspace `EmptyState`) call `navigateTo` with the wizard path and are gated on the global `project.create` key; the `CreateProjectDialog` element, `showCreateDialog` and `onProjectCreated` are removed from the page.
- `apps/web/tests/pages/home-dashboard.spec.ts` — the page now reads `useGlobalPermissions()`; BOTH mount sites (the `mountPage` helper and the inline `mountSfc` in the error test) gain a `useGlobalPermissions` stub holding `project.create`, and a `navigateTo` stub. Every assertion stays, including the New Project button text and the empty-workspace single primary action.
- `apps/web/tests/e2e/projects.spec.ts` — the test "can open the new project dialog" becomes "New Project opens the wizard": after clicking New Project it expects the wizard URL and the input labelled "Name" to accept the typed project name. The other two tests stay.
- `apps/web/components/CreateProjectDialog.vue` — deleted; this story removes its only caller, the dashboard page.
- `apps/web/tests/components/CreateProjectDialog.spec.ts` — deleted with the component it tests; its derivation and validation cases are covered by the US-001 spec of the project-create lib, and its keyboard and submit cases are not carried over because the dialog no longer exists.

**US-005**
- `apps/web/i18n/locales/en.json` — gains `projects.setup.items.*`, `projects.setup.done` and `projects.setup.todo`; no existing key changes.
- `apps/web/i18n/locales/zh.json` — gains `projects.setup.items.*`, `projects.setup.done` and `projects.setup.todo`; no existing key changes.

**US-006**
None. All code is in the wizard page and its new spec.

**US-007**
None. `pages/[project]/repos.vue` is not changed; step 2 uses `useProjectRepos` and `FleetAddRepoDialog` directly.

**US-008**
None. All code is in the wizard page and its new spec; the panels and the Knowledge card are used unchanged.

**US-009**
None. The board title test (`page-titles.spec.ts` AC-13) answers every GET with `{ records: [], hasNext: false }`, which has no `name`, so the title stays `web · Koda`, and the board page imports `useProjectRef` explicitly, so no auto-import is missing in `mountSfc`. The layout breadcrumb harness compiles the script only and never calls `onCurrentProjectName`, so every crumb keeps the slug label; `ref` and `computed` are already provided there. `sidebar-groups.spec.ts` matches `<ProjectSwitcher[^>]*:current="projectSlug"`, which still holds with the listener placed after `:current`.

**US-010**
- `apps/web/i18n/locales/en.json` — gains the remaining `projects.setup` keys (`title`, `continue`, `dismiss`, `runnerHint`); no existing key changes.
- `apps/web/i18n/locales/zh.json` — gains the remaining `projects.setup` keys (`title`, `continue`, `dismiss`, `runnerHint`); no existing key changes.

The board specs (`board-layout.spec.ts`, `page-titles.spec.ts`) mount `pages/[project]/index.vue` with explicit component maps; an unlisted `ProjectSetupChecklist` renders as an inert element, issues no request, and `board-layout` counts only button and link nodes, so their assertions stay green.

### Seams

- US-001 → US-003: `createProjectSchema`, `deriveProjectSlug` and `deriveProjectKey` are called by
  `pages/projects/new.vue`; US-003's ACs drive the page through its inputs.
- US-002 → US-003, US-004, US-006: `wizardStep` picks the step, `useCreateProject` is called by the Basics submit
  (US-004's ACs stub it through `alias` and assert the call), and `useProjectRef(...).name` is the wizard title.
- US-002 → US-009: `useProjectRef(...).name` is the board title; US-009's ACs answer `GET /projects/:slug` and assert
  the rendered title.
- US-005 → US-008 and US-010: `useProjectSetupStatus` is called by the Ready check step and the checklist card; their
  ACs stub it through `alias` and assert the `load()` call and the `can` it was given.
- US-009 → layout: `ProjectSwitcher`'s `current-name` reaches `onCurrentProjectName` through the layout template;
  US-009 AC-9 mounts the layout with an emitting `ProjectSwitcher` stub.
- US-010 → board: `pages/[project]/index.vue` renders `ProjectSetupChecklist` with the route slug.

## Acceptance Criteria

### US-001

1. [unit] `deriveProjectSlug('My  Awesome Project!')` returns `'my-awesome-project'`.
2. [unit] `deriveProjectSlug('--Pulse--')` returns `'pulse'`.
3. [unit] `deriveProjectSlug('测试')` returns `''`.
4. [unit] `deriveProjectKey('Audit Probe')` returns `'AP'`.
5. [unit] `deriveProjectKey('pulse')` returns `'PULS'`.
6. [unit] `deriveProjectKey('nax-agent v2')` returns `'NAV'` (digits split words and are dropped).
7. [unit] `deriveProjectKey('a b c d e f g h')` returns `'ABCDEF'` (at most `KEY_INITIALS_MAX` initials).
8. [unit] `deriveProjectKey('x')` returns `''` (shorter than `KEY_MIN`).
9. [unit] `createProjectSchema(t)` rejects `{ name: ' A ', slug: 'a', key: 'AB' }` with the `name` message `projects.validation.nameMin`.
10. [unit] `createProjectSchema(t)` rejects slug `'a--b'` (with a valid name and key) with the `slug` message `projects.validation.slugFormat`.
11. [unit] `createProjectSchema(t)` rejects key `'A'` (with a valid name and slug) with the `key` message `projects.validation.keyMin`.
12. [unit] `createProjectSchema(t)` rejects key `'ABCDEFG'` (with a valid name and slug) with the `key` message `projects.validation.keyMax`.
13. [unit] `createProjectSchema(t)` rejects key `'AB1'` (with a valid name and slug) with the `key` message `projects.validation.keyFormat`.
14. [unit] `createProjectSchema(t)` accepts `{ name: 'Pulse', slug: 'pulse', key: 'PULS' }` with no `description`.

### US-002

1. [unit] `wizardStep('people', false)` returns `'basics'`: without a project the step is always Basics.
2. [unit] `wizardStep(['ready'], true)` returns `'ready'` (the first element of an array query is used).
3. [unit] `wizardStep('basics', true)` returns `'repos'`: a created project never shows Basics again.
4. [unit] `wizardStep(undefined, true)` returns `'repos'`.
5. [unit] `useCreateProject().create({ name: ' Pulse ', slug: 'pulse', key: 'PULS', description: '  ' })` posts `/projects` with exactly `{ name: 'Pulse', slug: 'pulse', key: 'PULS' }`.
6. [unit] `create` with `description: 'Alerts'` posts a body whose `description` is `'Alerts'`.
7. [unit] When the stubbed `$api.post` answers `{ id: 'p1', slug: 'pulse', name: 'Pulse', key: 'PULS' }`, `create` resolves `{ kind: 'created', project: { id: 'p1', slug: 'pulse', name: 'Pulse' } }`.
8. [unit] When the stubbed `$api.post` answers an `ApprovalRequestSummary` with `permissionKey: 'project.create'` and `status: 'pending'`, `create` resolves `{ kind: 'pending', request }` carrying that summary.
9. [unit] When the stubbed `$api.post` rejects with an error, `create` rejects with that same error.
10. [unit] When the stubbed `$api.post` answers `{ ok: true }` (neither a pending request nor a project), `create` rejects with an `Error` whose message is `'Unexpected answer to POST /projects'`.
11. [unit] `useProjectRef('pulse').load()` with `GET /projects/pulse` answering `{ id: 'p1', name: 'Pulse' }` sets `name` to `'Pulse'`.
12. [unit] `useProjectRef('pulse').load()` with an answer lacking `name` leaves `name` at `null`.
13. [unit] `useProjectRef(() => current)` with `current` changed from `'a'` to `'b'` before `load()` issues `GET /projects/b`.

### US-003

1. [unit] Mounting `pages/projects/new.vue` with no query and the global `project.create` key renders the steps nav (`project-wizard-steps`) whose labels, in order, equal `['projects.wizard.steps.basics', 'projects.wizard.steps.repos', 'projects.wizard.steps.people', 'projects.wizard.steps.ready']`.
2. [unit] On that mount the `basics` label carries `aria-current="step"`.
3. [unit] Without the global `project.create` key and no `?project=`, the page renders `projects.wizard.noPermission` instead of the Basics form.
4. [unit] The `<label>` showing `projects.form.name` has a `for` equal to the Name input's `id`, `project-wizard-name`.
5. [unit] The labels of Slug, Key and Description have `for` values equal to their inputs' ids `project-wizard-slug`, `project-wizard-key` and `project-wizard-description`, checked as one table-driven test.
6. [unit] Emitting `update:modelValue` `'Audit Probe'` from the Name `Input` sets the Slug value to `audit-probe`.
7. [unit] Emitting `update:modelValue` `'Audit Probe'` from the Name `Input` sets the Key value to `AP`.
8. [unit] With Key `AP`, the key hint renders `projects.wizard.keyHint` with the example `AP-12`.
9. [unit] The slug hint `projects.wizard.slugHint` renders under the Slug input.
10. [unit] After the Slug `Input` emits `update:modelValue` `'ops'`, a Name change to `Audit Probe Two` leaves Slug at `ops`.
11. [unit] After the Key `Input` emits `update:modelValue` `'QA'`, a Name change to `Audit Probe Two` leaves Key at `QA`.
12. [unit] After the Key `Input` emits `update:modelValue` `'QA'`, a Name change to `Audit Probe Two` sets Slug to `audit-probe-two`.
13. [unit] The Key `Input` emitting `update:modelValue` `'ab1-c'` leaves the Key value at `ABC`.
14. [unit] With Name `A` (one letter), submitting shows the validation message `projects.validation.nameMin`.

### US-004

1. [unit] Submitting `Pulse` / `pulse` / `PULS` / `Alerts` calls the alias-stubbed `useCreateProject().create` once with `{ name: 'Pulse', slug: 'pulse', key: 'PULS', description: 'Alerts' }`.
2. [unit] When `create` resolves `created` with slug `pulse`, the page calls `router.replace` with `{ path: '/projects/new', query: { project: 'pulse', step: 'repos' } }`.
3. [unit] When `create` resolves `pending`, the page shows `projects.wizard.pendingApproval`.
4. [unit] When `create` resolves `pending`, the page renders a link `projects.wizard.viewApprovals` to `/approvals`.
5. [unit] When `create` resolves `pending`, `router.replace` is not called.
6. [unit] When `create` resolves `pending`, the Name input still holds the typed value.
7. [unit] When `create` rejects, `data-testid="project-wizard-error"` shows `extractApiError(error)`.
8. [unit] When `create` rejects, the Name input still holds the typed value.
9. [unit] On the dashboard (`pages/index.vue`) with the global `project.create` key, clicking the page-header New Project button calls `navigateTo('/projects/new')`.
10. [unit] On the dashboard with no projects and the global `project.create` key, clicking the `EmptyState` New Project button calls `navigateTo('/projects/new')`.
11. [unit] On the dashboard without the global `project.create` key, the page header renders no New Project button.
12. [unit] On the dashboard with no projects and without the global `project.create` key, the `EmptyState` renders no New Project button.

### US-005

1. [unit] With every key held and each read answering, `useProjectSetupStatus` sets `items` to entries whose keys are `['repos', 'agents', 'runner', 'knowledge']` in that order.
2. [unit] `repos` is done when `GET /projects/:slug/fleet/repos` (query `{ size: '100' }`) answers at least one record.
3. [unit] `repos` is not done when that GET answers an empty page.
4. [unit] `agents` is done when the members read with `{ principals: 'all', size: '1' }` answers `total: 3` while the read with `{ size: '1' }` answers `total: 2`.
5. [unit] `agents` is not done when both members reads answer `total: 2`.
6. [unit] `runner` is done when one runner of `GET /projects/:slug/fleet/runners` has `enabled: true` and `online: true`.
7. [unit] `runner` is not done when the only runners are `{ enabled: true, online: false }` and `{ enabled: false, online: true }`.
8. [unit] `knowledge` is done when every repo of `GET /projects/:slug/knowledge/repos` has a status other than `never`.
9. [unit] `knowledge` is not done when one repo's status is `never`.
10. [unit] `knowledge` is left out of `items` when the answer has `enabled: false`.
11. [unit] `knowledge` is left out of `items` when the answer has `repos: []`.
12. [unit] With `can` false for `member.read`, `$api.get` is never called with the members path.
13. [unit] When the runners GET rejects, the keys of `items` equal `['repos', 'agents', 'knowledge']`.
14. [unit] When the slug getter changes while a `load()` is in flight, that load's answers do not change `items`.

### US-006

1. [unit] Mounted with `?project=pulse&step=people` and `GET /projects/pulse` answering `name: 'Pulse'`, the page passes `title: 'Pulse'` to `PageHeader`.
2. [unit] On that mount the `people` label carries `aria-current="step"`.
3. [unit] On that mount, clicking the `ready` step label calls `router.replace` with `{ path: '/projects/new', query: { project: 'pulse', step: 'ready' } }`.
4. [unit] On that mount the `basics` label is not a button.
5. [unit] On that mount, *Continue* calls `router.replace` with `{ path: '/projects/new', query: { project: 'pulse', step: 'ready' } }`.
6. [unit] Mounted with `?project=pulse&step=repos`, *Finish later* calls `router.push('/pulse')`.
7. [unit] Mounted with `?project=pulse&step=ready`, *Go to project* calls `router.push('/pulse')`.
8. [unit] Mounted with `?project=pulse&step=ready`, no *Continue* button renders.
9. [unit] When the route's `project` query changes from `pulse` to `ops`, the page issues `GET /projects/ops`.
10. [unit] Mounted with `?project=pulse` when `GET /projects/pulse` rejects, `data-testid="project-wizard-load-failed"` shows `projects.wizard.loadFailed`.
11. [unit] Clicking that block's `common.retry` button issues `GET /projects/pulse` again.
12. [unit] Mounted with `?project=pulse&step=repos` without the global `project.create` key, the page does not render `projects.wizard.noPermission`.
13. [unit] Mounted with `?project=pulse&step=repos` without the global `project.create` key, the `repos` label carries `aria-current="step"`.

### US-007

1. [unit] Mounted with `?project=pulse&step=repos`, project `fleet.repo.read` and `GET /projects/pulse/fleet/repos` answering two repos, step 2 renders two rows reading `owner/name`.
2. [unit] A GitLab repo row in step 2 also shows its `host`.
3. [unit] Without the project `fleet.repo.read` key, step 2 shows `fleet.repos.project.noPermission`.
4. [unit] Without the project `fleet.repo.read` key, `$api.get` is never called with the repos path.
5. [unit] With the global `fleet.repo.create` key, clicking *Add repository* renders `FleetAddRepoDialog` with `open: true`.
6. [unit] That dialog receives the props `projectSlug: 'pulse'` and `projects: []`.
7. [unit] A `created` event from that dialog with a new repo adds a row for it without a second GET.
8. [unit] Without the global `fleet.repo.create` key, step 2 shows `fleet.repos.project.askAdmin`.
9. [unit] Without the global `fleet.repo.create` key, no *Add repository* button renders.
10. [unit] When the repos GET rejects, step 2 shows `ErrorState` and the rejection does not escape the page.
11. [unit] That `ErrorState`'s retry issues the repos GET again.

### US-008

1. [unit] Mounted with `?project=pulse&step=people` after `GET /projects/pulse` answers `id: 'p1'`, step 3 renders `ProjectMembersPanel` with the props `{ slug: 'pulse', projectId: 'p1' }`.
2. [unit] Before `GET /projects/pulse` has answered, step 3 does not render `ProjectMembersPanel`.
3. [unit] On the step-3 mount, step 3 renders `ProjectInvitesPanel` with `slug: 'pulse'`.
4. [unit] With the global `agent.create` key, step 3 renders a link `projects.wizard.createAgent` to `/agents`.
5. [unit] Without the global `agent.create` key, step 3 renders no link to `/agents`.
6. [unit] Step 3 renders the hint `projects.wizard.peopleHint`.
7. [unit] Mounted with `?project=pulse&step=ready` while the project permissions are pending, the alias-stubbed `useProjectSetupStatus().load` is not called.
8. [unit] When those permissions resolve, `load` is called once.
9. [unit] The `can` passed to `useProjectSetupStatus` answers true for `fleet.repo.read` after the permissions resolve with that key.
10. [unit] Step 4 renders one row per setup item (`project-ready-<key>`) labelled `projects.setup.items.<key>`.
11. [unit] A step-4 row shows `projects.setup.done` for a done item.
12. [unit] A step-4 row shows `projects.setup.todo` for an item not done.
13. [unit] Step 4 renders `SettingsKnowledgeCard` with `slug: 'pulse'`.

### US-009

1. [unit] The board page (`pages/[project]/index.vue`) for slug `audit-probe` passes `title: 'Audit Probe'` to `PageHeader` once `GET /projects/audit-probe` answers `name: 'Audit Probe'`.
2. [unit] The board page passes `title: 'audit-probe'` to `PageHeader` when `GET /projects/audit-probe` rejects.
3. [unit] When `GET /projects/audit-probe` rejects, the board shows no toast.
4. [unit] `ProjectSwitcher` with `current: 'pulse'` and `GET /projects` answering `[{ id: 'p1', slug: 'pulse', name: 'Pulse' }]` emits `current-name` with `{ slug: 'pulse', name: 'Pulse' }`.
5. [unit] After that load, changing `current` to `'ops'`, which the same list holds as `{ slug: 'ops', name: 'Ops' }`, emits `current-name` with `{ slug: 'ops', name: 'Ops' }` without a second `GET /projects`.
6. [unit] After that load, changing `current` to `'new-one'`, which the list lacks, emits `{ slug: 'new-one', name: 'New One' }` after a second `GET /projects` answers it.
7. [unit] `ProjectSwitcher` with `current: 'gone'` and lists that never hold `gone` emits no `current-name`.
8. [unit] The layout's `breadcrumbItems` for `/pulse/timeline` is `[{ label: 'Koda', to: '/' }, { label: 'Pulse', to: '/pulse' }, { label: 'nav.timeline' }]` after `onCurrentProjectName({ slug: 'pulse', name: 'Pulse' })`.
9. [unit] Mounting `layouts/default.vue` on `/pulse/timeline` with a `ProjectSwitcher` stub that emits `current-name` `{ slug: 'pulse', name: 'Pulse' }` renders a breadcrumb item `Pulse` linking to `/pulse`.
10. [unit] The layout's project crumb label for `/pulse` is `'pulse'` after `onCurrentProjectName({ slug: 'ops', name: 'Ops' })` (a name for another slug is not used).

### US-010

1. [unit] `ProjectSetupChecklist` with an alias-stubbed `useProjectSetupStatus` holding `repos` not done and `runner` done renders `project-setup-checklist` with one row per item.
2. [unit] The `repos` row, when not done, links to `/<slug>/repos`.
3. [unit] The `agents` row, when not done, links to `/<slug>/settings?tab=members`.
4. [unit] The `knowledge` row, when not done, links to `/<slug>/settings?tab=knowledge`.
5. [unit] The `runner` row, when not done, shows `projects.setup.runnerHint`.
6. [unit] A done row shows `projects.setup.done`.
7. [unit] The card renders a link `projects.setup.continue` to `/projects/new?project=<slug>&step=repos`.
8. [unit] The card renders nothing when every item is done.
9. [unit] The card renders nothing when `items` is empty.
10. [unit] The card renders nothing when `localStorage` holds `'koda.projectSetup.dismissed.<slug>'`.
11. [unit] Clicking *Dismiss* writes `'1'` under `'koda.projectSetup.dismissed.<slug>'`.
12. [unit] When `localStorage.setItem` throws, clicking *Dismiss* still hides the card.
13. [unit] When `localStorage.getItem` throws, the card renders as not dismissed.
14. [unit] Mounted while the project permissions are pending, the card calls `load()` only after they resolve.
15. [unit] The board page (`pages/[project]/index.vue`) for slug `pulse` renders `ProjectSetupChecklist` with `slug: 'pulse'`.
