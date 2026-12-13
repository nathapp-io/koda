# SPEC: Dispatch form (spec picker, repo preselect, typed ticket search, profile defaults and descriptions, plain labels)

Closes: #611

## Summary

The Dispatch form stops asking for things koda already knows. For a Plan, the spec path becomes a picker of the spec files in the chosen repo and ref (`.nax/features/*/spec.md` and `.nax/specs/*.md`), read through a new API route, with a free-text path kept as a fallback. A project with one repo has it selected. Ticket suggestions appear only while the person types. The profile chain starts from a per-project recommended chain, each profile shows the one-line description its runner reports, and the full profile list stays collapsed until asked for. Commands read "Plan", "Implement", "Review PR" and "Fix PR", and ticket states use their display names.

This is part B of #611 (R4-8, R4-9). Part A (`ticket-spec-step`, merged in #621) gave the ticket page its state-aware next step and linked spec threads to tickets. With this feature #611 is done.

## Motivation

From the Round 4 audit (R4-8, R4-9) on the Dispatch form:

- A Plan needs a repo-relative spec path typed by hand. Nothing lists the specs the repo already has, so a person has to know the path.
- The repo is not preselected, even when the project has exactly one.
- Eight unrelated ticket suggestions are always shown under the chosen ticket.
- The profile chain shows every machine profile (about 70 on a real runner) as chips with no description and no recommended default.
- Command labels read `nax run` / `nax plan`, and the tickets hint reads raw `CREATED and VERIFIED`.

## Design

### Owner decisions (2026-12-12)

1. Spec picker: a NEW API route reads the forge tree (`.nax/features/*/spec.md` and `.nax/specs/*.md` on the chosen ref), reusing the existing forge tree reads. The picker also offers a free-text path.
2. Profiles: the runner reports an optional one-line `description` read from the profile JSON. A NEW per-project setting holds the recommended default chain. The full list is collapsed.
3. Part B is a separate feature from part A; part A (ticket side) shipped first.
4. (Drafter's call, recorded) The "drafted spec" of the ruling is `.nax/features/<feature>/spec.md` for the feature the form already carries (a ticket prefill sets it). When the listed files hold that path, the picker labels it "Spec for this feature" and selects it while the spec path is empty. A spec a thread drafted on another branch is found by setting the form's Ref to that branch.
5. (Drafter's call, recorded) The spec list route requires `fleet.job.dispatch`, the key the Dispatch form already requires. It lists paths only, never file content.
6. (Drafter's call, recorded) The recommended chain is edited on the project Settings page and saved through the existing `PATCH /projects/:slug` (`project.update`, approval-gated), like `threadPrKodaLink`.
7. (Drafter's call, recorded) The feature is one capability (the Dispatch form) in 15 stories: six API, one runner, eight web. The split follows packages and the 15-AC story gate counted per assertion.
8. (Drafter's call, recorded) The spec list route accepts the same refs a dispatch accepts (`GIT_REF_RE`), so a listed ref is always dispatchable.
9. (Drafter's call, recorded) The GitHub spec reader mints its token the same way the class's `list` and `read` do (the private `token(repo)` helper), so the class has one token path.
10. (Drafter's call, recorded) A malformed description refuses the runner's report like any malformed profile field; the runner guarantees it never sends one.

### Terms

- **Spec file**: a blob at `.nax/features/<feature>/spec.md`, where `<feature>` matches `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$` and holds no `..`; or a blob at `.nax/specs/<name>.md` directly under `.nax/specs/` (no deeper folder) whose path is at most 512 characters and holds no backslash or NUL character (the rules `checkPlanFrom` in `apps/api/src/fleet/jobs/dispatch-input.ts` applies at dispatch).
- **Recommended chain**: `Project.recommendedProfiles`, an ordered list of at most 8 profile names.
- **Profile description**: a string whose JavaScript `.length` is 1 to 200 and which holds no lone surrogate (a high surrogate not followed by a low one, or a low surrogate not preceded by a high one), reported by a runner for one machine profile. Postgres refuses a lone surrogate in a jsonb value, so one would fail the runner's enroll or sync with a 500.

### Protocol and API: profile descriptions (`packages/fleet-protocol/src/index.ts`, `apps/api/src/fleet/common/capabilities-core.ts`, `apps/api/src/fleet/runners/dto/runner-summary.dto.ts`, `apps/api/src/fleet/dashboard/credential-board.ts`)

- `ProfileNeeds` gains `description?: string`.
- `capabilities-core.ts` exports `MAX_PROFILE_DESCRIPTION = 200`. `parseProfile(name, v)` reads `v.description`:
  - `undefined`: the parsed profile has no `description` key.
  - a string whose `.length` is 1 to `MAX_PROFILE_DESCRIPTION` and which holds no lone surrogate: the parsed profile carries it unchanged.
  - anything else (empty string, longer string, a string with a lone surrogate, non-string): `fail(\`profile ${name} description\`)`, the existing `CapabilityValidationError` path that refuses the whole report. `parseCapabilities` (`capabilities.ts`) wraps that error as `ValidationAppException({ reason }, 'fleet.capabilities')`, unchanged.
- A report from an older runner has no descriptions and parses as before. An older API drops the key (its `parseProfile` builds a new object), so no protocol version bump is needed.
- `RunnerSummaryDto` gains `profileDescriptions: Record<string, string>`: for each stored profile whose `description` is a string of `.length` 1 to 200 with no lone surrogate, name to description. Profiles without one are absent. Stored capabilities are re-checked here because they are stored input (as `profileNames` already does). `RunnerSummaryDto.from` fills it from `r.capabilities`.
- The credential board's `profileCell` (`credential-board.ts`) copies `protocol`, `providers`, `sandbox` and `interaction` (when present) into the cell's `needs`, and never `description`, so the board's `ProfileNeedsDto` contract is unchanged.

### Runner: read the description (`apps/runner/src/capabilities/`)

- New `profile-description.ts` exports `readProfileDescription(naxHome: string, name: string): Promise<string | undefined>`. It reads `<naxHome>/profiles/<name>.json` and parses it as JSON. When the top-level `description` is a string, it replaces lone surrogates with U+FFFD (`String.prototype.toWellFormed()`), collapses every run of whitespace to one space and trims. An empty result is `undefined`. A result whose `.length` is over 200 is cut to at most 200 UTF-16 code units, one code unit shorter when the 200th would be the high half of a surrogate pair, then trimmed at the end. A missing or unreadable file, JSON that does not parse, or a non-string `description` gives `undefined`. It never throws.
- nax drops unknown top-level keys from a profile (zod strip), so a `description` key in a profile file does not change how nax resolves it. The runner reads the file itself because `nax config --profile <name> --json` does not echo the key.
- `NaxCapabilityProbe.resolveProfile` adds `description` to the resolved `ProfileNeeds` when `readProfileDescription` returns a string. A profile whose resolve fails is skipped as today; its description is not read.
- `boundReport` is unchanged: descriptions count toward the 64 KiB report like every other byte.

### API: recommended chain (`apps/api/prisma/schema.prisma`, `apps/api/src/projects/`)

- Prisma: `Project.recommendedProfiles String[] @default([])`. The migration `apps/api/prisma/migrations/20270115090000_project_recommended_profiles/migration.sql` is written by hand (`ALTER TABLE "Project" ADD COLUMN "recommendedProfiles" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];`); then run `bun run db:generate`. Do not run `prisma migrate dev`, which would create a second migration.
- `ProjectDomain` gains `recommendedProfiles?: string[]`. `PrismaProjectRepository`'s mapper copies it, and `updateBySlug` writes it when present.
- `UpdateProjectDto` gains `recommendedProfiles?: string[]`, validated only when not `undefined`: an array (`common.validation.isArray`) of at most 8 entries, each a string matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` that does not start with `koda-job-`, with no duplicates. A refused value answers 400 through the existing `parseBody` validation. An explicit `null` is refused. `[]` clears the chain.
- `ProjectsService.update` passes `recommendedProfiles: updateProjectDto.recommendedProfiles` to `updateBySlug`, beside `threadPrKodaLink`.
- `ProjectResponseDto` gains `recommendedProfiles: string[]` (`project.recommendedProfiles ?? []`).
- The route, its `project.update` key and its approval gate are unchanged; an approval replays the same parsed patch.

### API: spec selection and the bounded GitLab listing (`apps/api/src/fleet/repo-config/spec-files.ts`, `apps/api/src/fleet/git-broker/gitlab-access-checker.ts`)

- New `spec-files.ts`:
  - `export interface SpecFileEntry { path: string; feature: string | null }`
  - `export interface SpecFileList { ref: string; files: SpecFileEntry[]; truncated: boolean }`
  - `export const MAX_SPEC_FILES = 200`
  - `export function selectSpecFiles(entries: readonly ForgeTreeEntry[]): { files: SpecFileEntry[]; truncated: boolean }`: keeps only blob entries that are spec files (see Terms). A feature spec carries `feature: <feature>`; a `.nax/specs/` file carries `feature: null`. Feature specs come first, then `.nax/specs/` files, each group sorted by path with `localeCompare`. More than `MAX_SPEC_FILES` matches keeps the first 200 and sets `truncated: true`.
- `GitLabAccessChecker` gains `listTreeBounded(access: GitLabAccess, path: string, ref: string, maxPages: number): Promise<{ entries: ForgeTreeEntry[]; truncated: boolean }>`. It pages exactly like `listTree` (the same host guard before every page, the same request, `GitLabAccessChecker.TREE_PAGE` per page, stops at the first short page, a 404 answers no entries, any other non-200 fails through `this.fail(status)`) with one difference: after `maxPages` full pages it answers what it read with `truncated: true` instead of failing, and logs a `warn` naming the path and the page bound. `listTree` itself is unchanged (the config reader keeps its refusal).

### API: spec readers (`apps/api/src/fleet/repo-config/`)

- `FleetRepoFilesReader` gains `listSpecs(repo: FleetRepoRef, ref: string): Promise<SpecFileList>`. `ref` is a branch name the caller already validated.
- `GithubFleetRepoFilesReader.listSpecs`: inside `forgeCall`, take the token from the class's private `token(repo)` helper (as `list` does), resolve `getBranchHead(token, owner, name, ref)`, then `getSubtree(token, owner, name, head, '.nax', true)`. A null subtree is `files: []`. Entry paths get the `.nax/` prefix (as `list` does). A truncated subtree sets `truncated: true` on the result; it is not an error (unlike `list`).
- `GitlabFleetRepoFilesReader.listSpecs`: inside `forgeCall` and one `credentials.call(repo, 'read', ...)`, `getBranchHead(access, ref)`, then `listTreeBounded(access, '.nax/specs', head, 10)` and `listTreeBounded(access, '.nax/features', head, 30)`. GitLab paths are already repo-relative. The result is `selectSpecFiles` over both entry lists; `truncated` is true when either listing or the selection was truncated. (A real `.nax/features` folder holds hundreds of files, more than `listTree`'s 1000-entry cap.)
- `FleetRepoFilesRouter.listSpecs` picks the reader by provider. `FakeFleetRepoFilesReader.listSpecs` answers `{ ref, files: [], truncated: false }` (the E2E fake seeds only allowlisted config paths).

### API: spec list route (`apps/api/src/fleet/repo-config/`)

- `GET /projects/:slug/fleet/repos/:repoId/specs?ref=<branch>` on `ProjectRepoConfigController`, guarded `ProjectMembershipGuard, RequiresGuard` with `@Requires('fleet.job.dispatch')`. It passes the raw `@Query('ref')` value (typed `unknown`) to the service and answers `JsonResponse.Ok(SpecFileListDto)`.
- `ConfigJobsService.listSpecs(projectId: string, repoId: string, ref: unknown): Promise<SpecFileList>`:
  - Resolves the repo with the existing `repoIn` (404 for a repo outside the project).
  - `ref` `undefined`, or a string that is empty after trimming: the repo's `defaultBranch`.
  - A non-string `ref` (for example an array from `?ref=a&ref=b`): 400 `ValidationAppException({ reason: 'ref' }, 'fleet.dispatchInput')`.
  - Otherwise the trimmed string must match `GIT_REF_RE` (imported from `apps/api/src/fleet/jobs/dispatch-input.ts`); else the same 400.
  - Calls `reader.listSpecs(repo, resolvedRef)` only after the ref is accepted.
- An unknown branch makes `getBranchHead` throw `RepoCheckException('repo_not_found')`, which `forgeCall` maps to 409 `fleet.repoUnreachable`. The web treats every failure the same way (free-text fallback), so no new error class is added.
- New `dto/spec-files.dto.ts`: `SpecFileEntryDto { path; feature (nullable) }` and `SpecFileListDto { ref; files; truncated }` with Swagger decorators.

### Web: form basics (`apps/web`)

- Command labels: `fleet.dispatch.commandRun` "Implement", `commandPlan` "Plan", `commandReview` "Review PR", `commandFix` "Fix PR". zh: "实现", "计划", "审查 PR", "修复 PR".
- `fleet.dispatch.ticketsHint`: en "The job is linked to these tickets. Implement moves Created and Verified tickets to In progress."; zh "任务将关联这些工单。实现会将已创建和已验证的工单移至进行中。"
- `fleet.dispatch.validation.planFromRequired`: en "Plan needs a spec path"; zh "计划需要规格路径".
- `fleet.dispatch.prefilled`: en "Pre-filled from the Plan job. Check the ref before dispatching."; zh "已从计划任务预填。派发前请检查引用分支。"
- `fleet.dispatch.prefilledTicket`: en "Pre-filled from the ticket. Pick the repo, and for a Plan the spec, before dispatching."; zh "已根据工单预填。派发前请选择仓库；计划还需选择规格文件。"
- Repo preselect (`pages/[project]/fleet/dispatch.vue`): in `onMounted`, right after `options.load()` settles and the query prefill runs (before any later `await`), when the query did not apply a `repoId` and `options.repos.value` holds exactly one repo, the page sets `repoId` to that repo's id. This does not count as a prefill: the prefilled notice is unchanged by it.
- `components/fleet/TicketPicker.vue`: while the trimmed query is empty, the `matches` computed is empty and `hiddenMatchCount` is 0. So no suggestions, no hidden-match line, and Enter's first-match fallback adds nothing. The ticket list still loads once on mount.

### Web: spec list composable and picker (`apps/web`)

- `lib/fleet-types.ts` gains `SpecFileEntry { path: string; feature: string | null }` and `SpecFileList { ref: string; files: SpecFileEntry[]; truncated: boolean }`.
- New `composables/useDispatchSpecs.ts` exports `useDispatchSpecs(slug: string)` returning `{ files, truncated, status, load, reset }`:
  - `status`: `'idle' | 'loading' | 'ready' | 'failed'`.
  - `load(repoId: string, ref: string): Promise<void>` first sets `status: 'loading'`, `files: []` and `truncated: false` synchronously, then calls `GET /projects/${slug}/fleet/repos/${repoId}/specs` (built with `apiPath`) with `query: { ref }` when the trimmed ref is non-empty and no query otherwise. Success sets `files`, `truncated` and `status: 'ready'`; any error sets `files: []` and `status: 'failed'`, with no toast.
  - `reset()` sets `status: 'idle'`, `files: []`, `truncated: false`, and drops any answer still in flight.
  - Latest wins: a sequence token drops the answer of any call that is not the newest.
- New `components/fleet/DispatchSpecPicker.vue`, props `{ files: SpecFileEntry[]; status: 'idle' | 'loading' | 'ready' | 'failed'; truncated: boolean; feature: string; modelValue: string; testId: string; id: string; invalid?: boolean; describedby?: string }`, emits `update:modelValue` (string) and `pick` (the chosen `SpecFileEntry`):
  - `status: 'ready'` with files: a `FleetNativeSelect` (`${testId}-select`) with the placeholder `fleet.dispatch.specPlaceholder` ("Choose a spec"), then one option per file by path, then `__other__` reading `fleet.dispatch.specOther` ("Other path…"). The file at `.nax/features/<feature>/spec.md` for the current non-empty `feature` is the first file option, with the label suffix ` (Spec for this feature)` from `fleet.dispatch.specThisFeature`.
  - A local `otherChosen` flag is set when `__other__` is chosen, and cleared when a listed file is chosen or `files` changes.
  - The select's value: `__other__` when `otherChosen` is set, or when `modelValue` is non-empty and not listed; else `modelValue` when it is a listed path; else the placeholder (empty `modelValue`).
  - The free-text input (`${testId}-input`, bound to `modelValue`) shows when the select's value is `__other__`.
  - Choosing a listed file emits `update:modelValue` with its path and `pick` with the entry.
  - `status: 'failed'`, or `'ready'` with no files: the free-text input only, with `${testId}-hint` reading `fleet.dispatch.specsUnavailable` ("Could not list specs for this ref. Type the path.") or `fleet.dispatch.specsNone` ("No specs on this ref. Type the path.").
  - `status: 'loading'` or `'idle'`: the free-text input only.
  - `truncated: true`: `${testId}-truncated` reading `fleet.dispatch.specsTruncated` ("Showing the first specs only. Type the path if yours is missing.").
  - The component sets `inheritAttrs: false`, so attributes the form wrapper injects never land on its root element.
  - Accessibility: the `id` prop, `aria-invalid` (from `invalid`) and `aria-describedby` (from `describedby`) go on the select while the select is the main control, and on the free-text input when the input is the only control. When both show, the input gets `${id}-other` as its id.

### Web: spec picker on the page (`apps/web/pages/[project]/fleet/dispatch.vue`)

- The page imports the picker explicitly (`import DispatchSpecPicker from '~/components/fleet/DispatchSpecPicker.vue'`) and the composable explicitly (`import { useDispatchSpecs } from '~/composables/useDispatchSpecs'`).
- The PLAN branch's `planFrom` `Input` is replaced by `<DispatchSpecPicker test-id="dispatch-plan-from" id="dispatch-plan-from" :invalid="!!errors.planFrom" describedby="dispatch-plan-from-error dispatch-plan-from-hint">`, passing `specs.files.value`, `specs.status.value`, `specs.truncated.value`, the form's `feature`, and `planFrom` as `modelValue`; its `update:modelValue` sets `planFrom`. `<FormLabel for="dispatch-plan-from">` and `<FormMessage id="dispatch-plan-from-error" />` stay.
- The page watches getters for the command, `repoId` and `ref`. On any change it calls `specs.reset()` at once and clears the pending timer. Then, when the command is `PLAN` and `repoId` is non-empty, it calls `specs.load(repoId, ref ?? '')` 500 ms after the last change (one debounce timer, cleared on unmount).
- The page watches getters for `specs.files.value` and the form's `feature`: when `planFrom` is empty and the files hold `.nax/features/<feature>/spec.md` for the trimmed non-empty `feature`, it sets `planFrom` to that path.
- On `pick` of an entry with a non-null `feature` while the form's `feature` is empty after trimming, the page sets `feature` to it.
- `fleet.dispatch.planFrom` becomes "Spec" (zh "规格"); `planFromHint` becomes "Pick a spec from the repo, or choose Other path to type one." (zh "从仓库中选择规格，或选择“其他路径”手动输入。"). The page keeps the hint paragraph `id="dispatch-plan-from-hint"` under the picker.

### Web: profile chain parts (`apps/web`)

- `FleetRunnerSummary` (`lib/fleet-types.ts`) gains `profileDescriptions?: Record<string, string>` (optional: an older API omits it).
- `useFleetDispatchOptions` gains `profileDescriptions`: a computed map from profile name to description, taking for each name the first runner in `runners` order whose map holds it.
- `FleetTokenListInput.vue` gains three optional props, all off by default so the schedule dialog is unchanged:
  - `descriptions?: Record<string, string>`: a suggestion with a description shows it after the name in muted text, in both the grouped and the flat layout; a chosen chip with one carries it as its `title`.
  - `collapsible?: boolean`: when true, the suggestion block shows only while the draft is non-empty or after the person presses `${testId}-show-all`. The button reads "Show all profiles ({count})" (`fleet.dispatch.profilesShowAll`, `count` = the number of unused suggestions) and, once pressed, "Hide profiles" (`fleet.dispatch.profilesHideAll`); pressing it again hides the block. The button is not rendered when there are no unused suggestions or while the draft is non-empty.
  - `disabled?: boolean`: disables the draft input, the add button, chip removal, suggestion buttons and the show-all button.
- New `composables/useProjectDispatchDefaults.ts` exports `useProjectDispatchDefaults(slug)` returning `{ recommendedProfiles, load }`: `load()` reads `GET /projects/${slug}` and sets `recommendedProfiles` to its `recommendedProfiles` when that is an array of strings, else `[]`. A failed read leaves `[]` and resolves.
- New i18n keys `fleet.dispatch.profilesShowAll`, `profilesHideAll`, `profilesRecommended` ("Recommended for this project"); `profilesHint` becomes "Later profiles override earlier ones. Type to search, or show all profiles." (zh "后面的配置覆盖前面的。输入以搜索，或显示全部配置。").

### Web: profile chain on the page (`apps/web/pages/[project]/fleet/dispatch.vue`)

- The page imports `useProjectDispatchDefaults` explicitly (`import { useProjectDispatchDefaults } from '~/composables/useProjectDispatchDefaults'`).
- The profile chain input gets `:descriptions="options.profileDescriptions.value"` and `collapsible`.
- In `onMounted`, after the repo preselect, the page awaits `defaults.load()`; then, when the query applied no `profiles`, the `profiles` field is still empty and the recommended chain is non-empty, it sets `profiles` to a copy of the chain.
- While the chosen chain equals the recommended chain (same names, same order) and is non-empty, the page shows `fleet.dispatch.profilesRecommended` as `dispatch-profiles-recommended`.

### Web: settings card (`apps/web`)

- New `components/SettingsDispatchCard.vue`, prop `project: { slug: string; recommendedProfiles?: string[] }`, emits `saved`. It loads runner profiles with `useFleetDispatchOptions(slug).load()` and shows a `FleetTokenListInput` (`settings-dispatch-profiles`, imported explicitly from `~/components/fleet/FleetTokenListInput.vue`) with `suggestions` (`profileOptions`), `descriptions` (`profileDescriptions`) and `collapsible`, holding a local copy of `project.recommendedProfiles ?? []` that re-syncs when the `project` prop changes.
- Save (`settings-dispatch-save`) sends `PATCH /projects/${slug}` with `{ recommendedProfiles: <chain> }`. A saved project toasts `projects.settings.updated` and emits `saved`. An `ApprovalRequestSummary` (`pendingApproval(result, 'project.update')`) shows `projects.settings.dispatch.pending` with the request id as `settings-dispatch-pending` and emits nothing. An error toasts `extractApiError(err)`.
- Without `project.update` (from `useProjectPermissions`) the token input gets `disabled` and Save is disabled.
- A failed runner load leaves suggestions empty; typing names still works.
- `pages/[project]/settings.vue` imports the card explicitly (`import SettingsDispatchCard from '~/components/SettingsDispatchCard.vue'`, like `SettingsWebCard`) and mounts it after `SettingsWebCard`, under the same `v-if="projectData"`, refreshing the project on `saved`. `ProjectDetails` gains `recommendedProfiles?: string[]`.
- New i18n keys under `projects.settings.dispatch`: `title` ("Dispatch defaults"), `description` ("The profile chain the Dispatch form starts with."), `save` ("Save"), `pending` ("Waiting for approval (request {id})."), each in en and zh.

### Test harnesses (`apps/web/tests`)

- `apps/web/tests/helpers/mount-sfc.ts` intercepts explicit imports through each suite's `alias` map, keyed by the exact import specifier. Neither new composable is a Nuxt auto-import there, so every suite that mounts `dispatch.vue` must alias them.
- Six suites mount `dispatch.vue`: `fleet-dispatch-page`, `fleet-dispatch-placement-runtime`, `fleet-dispatch-pr-page`, `fleet-dispatch-pr-submit`, `fleet-job-budget-gates` and `project-no-repos-empty-states` (all under `apps/web/tests/pages/`). `fleet-job-budget-gates` and `project-no-repos-empty-states` pass no `alias` today and gain one.
- Alias keys and stub shapes:
  - `~/composables/useDispatchSpecs` maps to a module exporting `useDispatchSpecs` that returns `{ files: ref([]), truncated: ref(false), status: ref('idle'), load: async () => undefined, reset: () => undefined }`.
  - `~/components/fleet/DispatchSpecPicker.vue` maps to a stub component that renders one element carrying `data-testid` from its `testId` prop and `id` from its `id` prop, and records its props.
  - `~/composables/useProjectDispatchDefaults` maps to a module exporting `useProjectDispatchDefaults` that returns `{ recommendedProfiles: ref([]), load: async () => undefined }`.
  - Each suite's `useFleetDispatchOptions` stub gains `profileDescriptions: ref({})`.
- `settingsPageCardsStub` in `apps/web/tests/helpers/fleet-harness.ts` gains a `~/components/SettingsDispatchCard.vue` stub, so the settings-page suites that spread it never mount the real card.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Runner profile file missing, unreadable, not JSON, or `description` not a string | no `description` for that profile; the profile itself is reported as before |
| Report carries an empty, over-200, lone-surrogate or non-string `description` | the API refuses the report (`CapabilityValidationError`), as for any malformed profile |
| Stored capabilities hold a malformed description | `profileDescriptions` leaves that profile out |
| `recommendedProfiles` with a bad name, a `koda-job-` name, a duplicate, over 8 entries, or `null` | 400 from `PATCH /projects/:slug`; nothing stored |
| Spec list `ref` not a string, or not matching `GIT_REF_RE` | 400 `fleet.dispatchInput`, `reason: 'ref'`; the forge is not read |
| Spec list for a repo outside the project | 404 (existing `repoIn`) |
| Spec list branch unknown, or no repo access | 409 `fleet.repoUnreachable` (existing `forgeCall` mapping) |
| Forge fault | 502 `fleet.forge` (existing mapping) |
| GitHub `.nax` subtree truncated, or GitLab listing over its page bound | 200 with the entries read and `truncated: true` |
| No `.nax` folder at the ref | 200 with `files: []` |
| Spec list fails in the browser | free-text spec input with the `specsUnavailable` hint; no toast |
| Project read for the recommended chain fails | the chain starts empty; no toast |
| Settings save waits for approval | `settings-dispatch-pending` names the request; the stored chain is unchanged |

## Out of Scope

- The schedule dialog's profile chain input (`ScheduleEditDialog.vue`) gets no descriptions, collapsing or recommended default.
- Profiles from a runner's static config file (`capabilities.profiles` in the runner config) carry no description.
- Repo-level profiles (`.nax/profiles/` inside the repo) are not listed or described; only machine profiles are.
- The credential board does not show profile descriptions.
- The spec picker lists paths only; it never previews spec content.
- REVIEW and FIX keep the typed PR number; no PR picker is added.
- The Dispatch form does not choose its command from the ticket's state; the ticket page's next step (part A) already links with the right command.
- A spec drafted in a thread but not pushed to a branch is not listed.
- The E2E fake repo reader lists no specs; no web E2E covers the picker.
- No new error code separates an unknown branch from an unreachable repo on the spec list route.
- The recommended chain is not checked against the profiles runners report; a name no runner has is kept and shown like any typed name.
- A truncated spec listing does not say which specs are missing, and it may leave out the "Spec for this feature" file; the person types the path.
- US-007 only: the spec list route has no rate limit beyond the existing API defaults; it reads the forge once per call with no cache, like the nax-files route.

## Stories

### US-001: API accepts and surfaces profile descriptions

No dependencies. Workdir: `apps/api`.

`ProfileNeeds.description` in the protocol package, `parseProfile` validation with `MAX_PROFILE_DESCRIPTION`, `RunnerSummaryDto.profileDescriptions`, and the credential board keeping descriptions out of its cells. Runs `bun run generate`.

### US-002: Runner reports profile descriptions

Depends on US-001. Workdir: `apps/runner`.

New `readProfileDescription`, wired into `NaxCapabilityProbe.resolveProfile`.

### US-003: Project recommended profile chain

No dependencies. Workdir: `apps/api`.

Schema and hand-written migration, domain and repository mapping, `UpdateProjectDto` validation, service pass-through and the response field. Runs `bun run generate`.

### US-004: Spec file selection

No dependencies. Workdir: `apps/api`.

`spec-files.ts` with `selectSpecFiles`, `SpecFileEntry`, `SpecFileList` and `MAX_SPEC_FILES`.

### US-005: Bounded GitLab tree listing

No dependencies. Workdir: `apps/api`.

`GitLabAccessChecker.listTreeBounded`.

### US-006: Spec readers

Depends on US-004, US-005. Workdir: `apps/api`.

`listSpecs` on the reader interface and its four implementations (GitHub, GitLab, router, fake).

### US-007: Spec list route

Depends on US-006. Workdir: `apps/api`.

`ConfigJobsService.listSpecs` with ref validation, the controller route and its DTO, and the route's integration and endpoint coverage. Runs `bun run generate`.

### US-008: Dispatch form basics

No dependencies. Workdir: `apps/web`.

Plain command labels and hint texts, the single-repo preselect, and ticket suggestions only while typing.

### US-009: Spec list composable

Depends on US-007. Workdir: `apps/web`.

`SpecFileEntry` / `SpecFileList` web types and `useDispatchSpecs`.

### US-010: Spec picker component: the list

Depends on US-009. Workdir: `apps/web`.

`DispatchSpecPicker` in its ready state: the select, the placeholder, "Spec for this feature", Other path and the `otherChosen` flag, and its i18n keys.

### US-011: Spec picker component: fallbacks and accessibility

Depends on US-010. Workdir: `apps/web`.

`DispatchSpecPicker`'s failed, empty, loading and truncated states, and where its `id`, `aria-invalid` and `aria-describedby` land.

### US-012: Spec picker on the Dispatch page

Depends on US-008, US-011. Workdir: `apps/web`.

The PLAN branch of `dispatch.vue` mounts the picker; the specs watches, the feature fill, the label texts, and the dispatch-suite alias stubs for the picker and its composable.

### US-013: Profile chain parts

Depends on US-001. Workdir: `apps/web`.

`FleetRunnerSummary.profileDescriptions`, `useFleetDispatchOptions.profileDescriptions`, and the three new `FleetTokenListInput` props.

### US-014: Profile chain on the Dispatch page

Depends on US-003, US-012, US-013. Workdir: `apps/web`.

`useProjectDispatchDefaults`; `dispatch.vue` passes descriptions and `collapsible`, prefills the recommended chain and shows the recommended note; the dispatch-suite alias stubs for `useProjectDispatchDefaults` and the `profileDescriptions` stub field.

### US-015: Recommended chain on the Settings page

Depends on US-003, US-013. Workdir: `apps/web`.

`SettingsDispatchCard`, its mount on the Settings page, and the shared settings card stub.

### Context Files

**US-001**
- `apps/api/src/fleet/runners/project-fleet-runners.controller.ts` — the project runner summary list route the endpoint case exercises.
- `apps/api/src/fleet/common/capabilities.ts` — `parseCapabilities`, the entry point the parse ACs call.
- `apps/api/src/fleet/dashboard/dto/credential-board.dto.ts` — `ProfileNeedsDto`, the board contract that stays unchanged.

**US-002**
- `apps/runner/src/capabilities/nax-json.ts` — `toProfileNeeds`.
- `apps/runner/src/capabilities/nax-probe.ts` — `resolveProfile` and `scanProfiles`.

**US-003**
- `apps/api/src/projects/projects.controller.ts` — `PATCH :slug` and `parseBody`.
- `apps/api/src/projects/prisma-project.repository.ts` — the mapper and `updateBySlug`.

**US-004**
- `apps/api/src/fleet/git-broker/forge-tree.ts` — `ForgeTreeEntry`.
- `apps/api/src/fleet/jobs/dispatch-input.ts` — `checkPlanFrom`, whose rules the spec-file filter mirrors.

**US-005**
- `apps/api/src/fleet/git-broker/forge-tree.ts` — `ForgeTreeEntry`.
- `apps/api/src/fleet/git-broker/gitlab-access-checker.ts` — `listTree`, the paging and host guard to mirror.

**US-006**
- `apps/api/src/fleet/git-broker/github-app-client.ts` — `getBranchHead`, `getSubtree`.
- `apps/api/src/fleet/repo-config/spec-files.ts` — created by US-004, used here.

**US-007**
- `apps/api/src/fleet/jobs/dispatch-input.ts` — `GIT_REF_RE`.
- `apps/api/test/integration/fleet/fleet-repo-config-api.integration.spec.ts` — the fake-forge harness for the nax-files routes.
- `apps/api/test/helpers/fake-forge.ts` — the fake GitHub the integration test drives.

**US-008**
- `apps/web/lib/fleet-ticket-links.ts` — `matchTicketOptions`, `countTicketMatches`, `normalizeTicketRef`.
- `apps/web/tests/helpers/mount-sfc.ts` — what the page harness injects.

**US-009**
- `apps/web/lib/api-path.ts` — `apiPath`.
- `apps/web/tests/composables/useFleetDispatchOptions.spec.ts` — the composable harness to mirror.

**US-010**
- `apps/web/components/fleet/NativeSelect.vue` — `FleetNativeSelect`, the select used for the list.
- `apps/web/tests/helpers/mount-sfc.ts` — the component mounting harness.

**US-011**
- `apps/web/components/fleet/DispatchSpecPicker.vue` — created by US-010, extended here.
- `apps/web/tests/components/dispatch-spec-picker.spec.ts` — created by US-010, extended here.

**US-012**
- `apps/web/tests/helpers/mount-sfc.ts` — how `alias` intercepts explicit imports.
- `apps/web/composables/useDispatchSpecs.ts` — created by US-009, wired here.
- `apps/web/components/fleet/DispatchSpecPicker.vue` — created by US-010, mounted here.

**US-013**
- `apps/web/lib/fleet-dispatch.ts` — `filterSuggestions`, `groupSuggestionsByPrefix`.
- `apps/web/components/fleet/ScheduleEditDialog.vue` — another caller of `FleetTokenListInput` (with `ThreadHandoffDialog.vue`), which must stay unchanged.

**US-014**
- `apps/web/tests/helpers/mount-sfc.ts` — how `alias` intercepts explicit imports.
- `apps/web/composables/useFleetDispatchOptions.ts` — the options composable whose `profileDescriptions` US-013 adds.

**US-015**
- `apps/web/components/SettingsWebCard.vue` — the settings card pattern (permissions, PATCH, saved event).
- `apps/web/lib/approval-requests.ts` — `pendingApproval`.
- `apps/web/composables/usePermissions.ts` — `useProjectPermissions`, the permission read.

### Creates

**US-002**
- `apps/runner/src/capabilities/profile-description.ts`
- `apps/runner/src/capabilities/profile-description.spec.ts`

**US-003**
- `apps/api/prisma/migrations/20270115090000_project_recommended_profiles/migration.sql`

**US-004**
- `apps/api/src/fleet/repo-config/spec-files.ts`
- `apps/api/src/fleet/repo-config/spec-files.spec.ts`

**US-007**
- `apps/api/src/fleet/repo-config/dto/spec-files.dto.ts`
- `apps/api/test/integration/fleet/fleet-repo-specs.integration.spec.ts`

**US-009**
- `apps/web/composables/useDispatchSpecs.ts`
- `apps/web/tests/composables/useDispatchSpecs.spec.ts`

**US-010**
- `apps/web/components/fleet/DispatchSpecPicker.vue`
- `apps/web/tests/components/dispatch-spec-picker.spec.ts`

**US-012**
- `apps/web/tests/pages/fleet-dispatch-spec-picker.spec.ts`

**US-014**
- `apps/web/composables/useProjectDispatchDefaults.ts`
- `apps/web/tests/composables/useProjectDispatchDefaults.spec.ts`
- `apps/web/tests/pages/fleet-dispatch-profiles.spec.ts`

**US-015**
- `apps/web/components/SettingsDispatchCard.vue`
- `apps/web/tests/components/settings-dispatch-card.spec.ts`
- `apps/web/tests/pages/settings-dispatch-card-mount.spec.ts`

### Modifies

**US-001**
- `packages/fleet-protocol/src/index.ts` — `ProfileNeeds` gains `description?: string`.
- `apps/api/src/fleet/common/capabilities-core.ts` — exports `MAX_PROFILE_DESCRIPTION`; `parseProfile` validates and keeps `description`.
- `apps/api/src/fleet/common/capabilities.spec.ts` — new cases for profile descriptions; existing assertions are unchanged.
- `apps/api/src/fleet/runners/dto/runner-summary.dto.ts` — `RunnerSummaryDto` gains `profileDescriptions`, filled in `from`.
- `apps/api/src/fleet/runners/dto/runner-summary.dto.spec.ts` — the exact `toEqual` at line 14 gains `profileDescriptions: {}`, and the exact sorted key list at line 117 gains `'profileDescriptions'`; every other field is unchanged.
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — the exact sorted `RunnerSummaryDto` property list at line 118 gains `'profileDescriptions'` (sorted before `'profiles'`); every other assertion is unchanged.
- `apps/api/src/fleet/dashboard/credential-board.ts` — `profileCell` copies the known `ProfileNeeds` fields and never `description`.
- `apps/api/src/fleet/dashboard/credential-board.spec.ts` — a new case with a described profile; existing assertions are unchanged.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the project runners list case (around line 6227, capabilities seeded through Prisma) gains a described profile and asserts `profileDescriptions`, as the api-testing rule requires.
- `openapi.json` — regenerated by `bun run generate` for `RunnerSummaryDto.profileDescriptions`.
- `apps/cli/src/generated/types.gen.ts` — regenerated by `bun run generate`; never hand-edited.

**US-002**
- `apps/runner/src/capabilities/nax-probe.ts` — `resolveProfile` adds `description` from `readProfileDescription`.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — new cases with a described profile; existing assertions on profile files without a `description` are unchanged.

**US-003**
- `apps/api/prisma/schema.prisma` — `Project` gains `recommendedProfiles String[] @default([])`.
- `apps/api/src/projects/domain/project.domain.ts` — `ProjectDomain` gains `recommendedProfiles?: string[]`.
- `apps/api/src/projects/prisma-project.repository.ts` — the mapper copies `recommendedProfiles`.
- `apps/api/src/projects/dto/update-project.dto.ts` — `UpdateProjectDto` gains the validated `recommendedProfiles`.
- `apps/api/src/projects/dto/update-project.dto.spec.ts` — new `recommendedProfiles` cases; existing assertions are unchanged.
- `apps/api/src/projects/dto/project-response.dto.ts` — `ProjectResponseDto` gains `recommendedProfiles`.
- `apps/api/src/projects/dto/project-response.dto.spec.ts` — new `recommendedProfiles` cases; existing `toMatchObject` assertions are unchanged.
- `apps/api/src/projects/projects.service.ts` — `update` passes `recommendedProfiles` to `updateBySlug`.
- `apps/api/src/projects/projects.service.spec.ts` — a new `recommendedProfiles` case beside the `webEnabled` cases; existing `objectContaining` assertions are unchanged.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the project PATCH case gains a `recommendedProfiles` request and a refused case, as the api-testing rule requires.
- `apps/api/test/integration/permissions/role-bindings-migration.integration.spec.ts` — applies `20270115090000_project_recommended_profiles` after its existing later-migration calls, because the generated client now selects `recommendedProfiles`; assertions are unchanged.
- `apps/api/test/integration/fleet/thread-modes-migration.integration.spec.ts` — applies `20270115090000_project_recommended_profiles` after its existing later-migration calls, because the generated client now selects `recommendedProfiles`; assertions are unchanged.
- `apps/api/test/integration/fleet/assistant-action-request.repository.integration.spec.ts` — applies `20270115090000_project_recommended_profiles` after its existing later-migration calls, because the generated client now selects `recommendedProfiles`; assertions are unchanged.
- `openapi.json` — regenerated by `bun run generate` for `UpdateProjectDto.recommendedProfiles` and `ProjectResponseDto.recommendedProfiles`.
- `apps/cli/src/generated/types.gen.ts` — regenerated by `bun run generate`; never hand-edited.

**US-005**
- `apps/api/src/fleet/git-broker/gitlab-access-checker.ts` — gains `listTreeBounded`; `listTree` is unchanged.
- `apps/api/src/fleet/git-broker/gitlab-access-checker.spec.ts` — new `listTreeBounded` cases; existing assertions are unchanged.

**US-006**
- `apps/api/src/fleet/repo-config/fleet-repo-files.reader.ts` — `FleetRepoFilesReader` gains `listSpecs`.
- `apps/api/src/fleet/repo-config/github-fleet-repo-files.reader.ts` — implements `listSpecs` through the class's `token(repo)` helper.
- `apps/api/src/fleet/repo-config/gitlab-fleet-repo-files.reader.ts` — implements `listSpecs`.
- `apps/api/src/fleet/repo-config/fleet-repo-files.router.ts` — routes `listSpecs` by provider.
- `apps/api/src/fleet/repo-config/fake-fleet-repo-files.reader.ts` — `listSpecs` answers an empty list.
- `apps/api/src/fleet/repo-config/fleet-repo-files.reader.spec.ts` — new `listSpecs` cases for both forge readers and the router (the GitHub double gains `getSubtree` answers, the GitLab double gains `listTreeBounded`); existing assertions are unchanged.
- `apps/api/src/fleet/repo-config/fake-fleet-repo-files.reader.spec.ts` — a new `listSpecs` case; existing assertions are unchanged.

**US-007**
- `apps/api/src/fleet/repo-config/config-jobs.service.ts` — gains `listSpecs` with ref validation.
- `apps/api/src/fleet/repo-config/config-jobs.service.spec.ts` — its reader mock gains `listSpecs`; new `listSpecs` cases; existing assertions are unchanged.
- `apps/api/src/fleet/repo-config/project-repo-config.controller.ts` — gains `GET specs`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — gains the spec list happy path and its 400 case, as the api-testing rule requires; the happy path sits in the describe whose `beforeAll` already spies `mintInstallationToken` and `getBranchHead` on the GitHub client (around line 4693), reuses those spies, adds only a `getSubtree` spy, and restores `getBranchHead`'s saved implementation afterwards as the flow cases do (around lines 5804-5812).
- `openapi.json` — regenerated by `bun run generate` for the spec list route.
- `apps/cli/src/generated/types.gen.ts` — regenerated by `bun run generate`; never hand-edited.

**US-008**
- `apps/web/pages/[project]/fleet/dispatch.vue` — preselects the single repo.
- `apps/web/components/fleet/TicketPicker.vue` — `matches` and `hiddenMatchCount` are empty and 0 while the query is empty.
- `apps/web/i18n/locales/en.json` — the command labels, `ticketsHint`, `planFromRequired`, `prefilled` and `prefilledTicket` texts.
- `apps/web/i18n/locales/zh.json` — the same keys.
- `apps/web/tests/components/fleet-ticket-picker.spec.ts` — the "loads 100 newest tickets once and suggests open ones only" case (around line 38) and the "a suggestion click emits the longer list" case (around line 45) set a query before reading suggestions; the invariant is the same: only linkable, unchosen tickets are suggested and a click emits the longer list.
- `apps/web/tests/pages/fleet-dispatch-page.spec.ts` — new cases for the preselect and the rendered labels; existing assertions are unchanged.

**US-009**
- `apps/web/lib/fleet-types.ts` — gains `SpecFileEntry` and `SpecFileList`.

**US-010**
- `apps/web/i18n/locales/en.json` — the new `specPlaceholder`, `specOther`, `specThisFeature`, `specsUnavailable`, `specsNone`, `specsTruncated` keys under `fleet.dispatch`.
- `apps/web/i18n/locales/zh.json` — the same keys.

**US-012**
- `apps/web/pages/[project]/fleet/dispatch.vue` — the PLAN branch mounts `DispatchSpecPicker`; the specs watches and the feature fill.
- `apps/web/i18n/locales/en.json` — `planFrom` and `planFromHint`.
- `apps/web/i18n/locales/zh.json` — the same keys.
- `apps/web/tests/pages/fleet-dispatch-page.spec.ts` — its `alias` map gains the useDispatchSpecs composable stub and the DispatchSpecPicker stub described under Test harnesses; existing assertions are unchanged.
- `apps/web/tests/pages/fleet-dispatch-placement-runtime.spec.ts` — its `alias` map gains the useDispatchSpecs composable stub and the DispatchSpecPicker stub described under Test harnesses; assertions are unchanged.
- `apps/web/tests/pages/fleet-dispatch-pr-page.spec.ts` — its `alias` map gains the useDispatchSpecs composable stub and the DispatchSpecPicker stub described under Test harnesses (the picker stub renders an element with the test id and id from its props, so the PLAN label-pairing case at lines 89-95 keeps passing); assertions are unchanged.
- `apps/web/tests/pages/fleet-dispatch-pr-submit.spec.ts` — its `alias` map gains the useDispatchSpecs composable stub and the DispatchSpecPicker stub described under Test harnesses; assertions are unchanged.
- `apps/web/tests/pages/fleet-job-budget-gates.spec.ts` — its dispatch-page mount gains an `alias` map with the useDispatchSpecs composable stub and the DispatchSpecPicker stub described under Test harnesses; assertions are unchanged.
- `apps/web/tests/pages/project-no-repos-empty-states.spec.ts` — its dispatch-page mount gains an `alias` map with the useDispatchSpecs composable stub and the DispatchSpecPicker stub described under Test harnesses; assertions are unchanged.

**US-013**
- `apps/web/lib/fleet-types.ts` — `FleetRunnerSummary` gains `profileDescriptions?`.
- `apps/web/composables/useFleetDispatchOptions.ts` — gains `profileDescriptions`.
- `apps/web/tests/composables/useFleetDispatchOptions.spec.ts` — new `profileDescriptions` cases; existing assertions are unchanged.
- `apps/web/components/fleet/FleetTokenListInput.vue` — gains `descriptions`, `collapsible` and `disabled`.
- `apps/web/tests/components/fleet-token-list-input.spec.ts` — new cases for the three props; the existing suggestion assertions (with none of them) are unchanged.
- `apps/web/i18n/locales/en.json` — `profilesHint` and the new `profilesShowAll`, `profilesHideAll`, `profilesRecommended` keys.
- `apps/web/i18n/locales/zh.json` — the same keys.

**US-014**
- `apps/web/pages/[project]/fleet/dispatch.vue` — passes the new props; prefills the recommended chain; the recommended note.
- `apps/web/tests/pages/fleet-dispatch-page.spec.ts` — its `alias` map gains the useProjectDispatchDefaults composable stub described under Test harnesses and its `useFleetDispatchOptions` stub gains `profileDescriptions`; existing assertions are unchanged.
- `apps/web/tests/pages/fleet-dispatch-placement-runtime.spec.ts` — its `alias` map gains the useProjectDispatchDefaults composable stub and its `useFleetDispatchOptions` stub gains `profileDescriptions: ref({})`; assertions are unchanged.
- `apps/web/tests/pages/fleet-dispatch-pr-page.spec.ts` — its `alias` map gains the useProjectDispatchDefaults composable stub and its `useFleetDispatchOptions` stub gains `profileDescriptions: ref({})`; assertions are unchanged.
- `apps/web/tests/pages/fleet-dispatch-pr-submit.spec.ts` — its `alias` map gains the useProjectDispatchDefaults composable stub and its `useFleetDispatchOptions` stub gains `profileDescriptions: ref({})`; assertions are unchanged.
- `apps/web/tests/pages/fleet-job-budget-gates.spec.ts` — its dispatch-page `alias` map gains the useProjectDispatchDefaults composable stub and its `useFleetDispatchOptions` stub gains `profileDescriptions: ref({})`; assertions are unchanged.
- `apps/web/tests/pages/project-no-repos-empty-states.spec.ts` — its dispatch-page `alias` map gains the useProjectDispatchDefaults composable stub and its `useFleetDispatchOptions` stub gains `profileDescriptions: ref({})`; assertions are unchanged.

**US-015**
- `apps/web/pages/[project]/settings.vue` — imports and mounts `SettingsDispatchCard`; `ProjectDetails` gains `recommendedProfiles?`.
- `apps/web/tests/helpers/fleet-harness.ts` — `settingsPageCardsStub` gains a stub for the SettingsDispatchCard component module, so settings-page suites that spread it never mount the real card.
- `apps/web/i18n/locales/en.json` — adds `projects.settings.dispatch.*`.
- `apps/web/i18n/locales/zh.json` — adds `projects.settings.dispatch.*`.

### Seams

- US-002 produces the `description` that US-001's `parseProfile` keeps; US-001's tests feed reports with descriptions directly, and US-002's probe test asserts the report shape the API accepts.
- US-006 consumes US-004's `selectSpecFiles` and US-005's `listTreeBounded`: the GitLab reader test asserts the `listTreeBounded` calls it makes and the selected files it returns.
- US-007 consumes US-006's `FleetRepoFilesReader.listSpecs`: the service test asserts the reader call it makes, and the integration test drives the real GitHub reader through the fake forge.
- US-009 consumes US-007's route: `useDispatchSpecs` calls `GET /projects/:slug/fleet/repos/:repoId/specs`, and its test asserts the path and query it sends.
- US-012 consumes US-009's composable and US-010/US-011's picker through the page: the page test asserts the props it passes to the picker and the `specs.load` / `specs.reset` calls it makes.
- US-014 consumes US-013's `profileDescriptions` and token-input props through the page, and US-003's `ProjectResponseDto.recommendedProfiles` through `useProjectDispatchDefaults` (`GET /projects/:slug`).
- US-013 consumes US-001's `RunnerSummaryDto.profileDescriptions` through `FleetRunnerSummary` and `useFleetDispatchOptions`.
- US-015 consumes US-003's `recommendedProfiles` on `PATCH /projects/:slug` and US-013's `FleetTokenListInput` props.

## Acceptance Criteria

### US-001

1. [unit] `parseCapabilities` of a report whose profile `native` has `description: "Native Opus, high effort"` returns `profiles.native.description` equal to `"Native Opus, high effort"`.
2. [unit] `parseCapabilities` of a report whose profile has no `description` returns a profile object without a `description` key.
3. [unit] `parseCapabilitiesCore` (the pure parser `parseCapabilities` calls) of a report whose profile has `description: ""` throws `CapabilityValidationError`.
4. [unit] `parseCapabilitiesCore` (the pure parser `parseCapabilities` calls) of a report whose profile has a 201-character `description` throws `CapabilityValidationError`.
5. [unit] `parseCapabilities` of a report whose profile has a 200-character `description` keeps it.
6. [unit] `parseCapabilitiesCore` (the pure parser `parseCapabilities` calls) of a report whose profile has `description: 42` throws `CapabilityValidationError`.
7. [unit] `MAX_PROFILE_DESCRIPTION` imported from `capabilities-core` equals `200`.
8. [unit] `parseCapabilitiesCore` (the pure parser `parseCapabilities` calls) of a report whose profile has `description: "a\ud83d"` (a lone high surrogate) throws `CapabilityValidationError`.
9. [unit] `RunnerSummaryDto.from` on a runner whose stored capabilities hold profiles `a` (description `"Alpha"`) and `b` (no description) returns `profileDescriptions` equal to `{ a: "Alpha" }`.
10. [unit] `RunnerSummaryDto.from` on a runner whose stored profile `a` has a non-string `description` returns `profileDescriptions` equal to `{}`.
11. [unit] `RunnerSummaryDto.from` on a runner with no stored capabilities returns `profileDescriptions` equal to `{}`.
12. [unit] `buildCredentialBoard` over a runner whose profile `native` carries `description: "Native Opus"` returns a `native` cell whose `needs` has no `description` key.
13. [integration] The endpoint case `GET /projects/:slug/fleet/runners` for a runner row whose stored capabilities hold profile `native` described `"Native Opus"` answers 200 with that record's `profileDescriptions` equal to `{ native: "Native Opus" }`.

### US-002

1. [unit] `readProfileDescription(home, "native")` with `<home>/profiles/native.json` holding `{"description": "  Native   Opus\nhigh  "}` returns `"Native Opus high"`.
2. [unit] `readProfileDescription(home, "native")` with a 250-character ASCII `description` returns a string whose `.length` is 200.
3. [unit] `readProfileDescription(home, "native")` with a `description` of 199 ASCII characters followed by 10 emoji (each a surrogate pair) returns a string whose `.length` is at most 200 and whose last code unit is not a high surrogate.
4. [unit] `readProfileDescription(home, "native")` with `{"description": "   "}` returns `undefined`.
5. [unit] `readProfileDescription(home, "native")` with a file whose `description` is `"ok\ud83d"` (a lone high surrogate, written as that JSON escape) returns `"ok\ufffd"`.
6. [unit] `readProfileDescription(home, "native")` with `{"description": 7}` returns `undefined`.
7. [unit] `readProfileDescription(home, "native")` with a file that is not valid JSON returns `undefined` without throwing.
8. [unit] `readProfileDescription(home, "missing")` with no such file returns `undefined` without throwing.
9. [unit] `NaxCapabilityProbe.probe()` with a `naxHome` whose `profiles/native.json` holds `{"description": "Native Opus"}` and a fake nax that resolves `native` returns capabilities whose `profiles.native.description` equals `"Native Opus"`.
10. [unit] `NaxCapabilityProbe.probe()` with a `naxHome` whose `profiles/native.json` has no `description` returns `profiles.native` without a `description` key.
11. [unit] `NaxCapabilityProbe.probe()` where the fake nax fails to resolve profile `broken` (whose file holds a `description`) returns capabilities without a `broken` profile.

### US-003

1. [unit] `UpdateProjectDto` built from `{ recommendedProfiles: ["native", "codex-high"] }` validates with no errors.
2. [unit] `UpdateProjectDto` with `recommendedProfiles` of 9 valid names fails validation on `recommendedProfiles`.
3. [unit] `UpdateProjectDto` with `recommendedProfiles: ["a/b"]` fails validation on `recommendedProfiles`.
4. [unit] `UpdateProjectDto` with `recommendedProfiles: ["koda-job-x"]` fails validation on `recommendedProfiles`.
5. [unit] `UpdateProjectDto` with `recommendedProfiles: ["native", "native"]` fails validation on `recommendedProfiles`.
6. [unit] `UpdateProjectDto` with `recommendedProfiles: null` fails validation on `recommendedProfiles`.
7. [unit] `UpdateProjectDto` with `recommendedProfiles: []` validates with no errors.
8. [unit] `ProjectsService.update("web", { recommendedProfiles: ["native"] })` calls `updateBySlug` with an object whose `recommendedProfiles` equals `["native"]`.
9. [unit] `ProjectResponseDto.from` on a project with `recommendedProfiles: ["native", "codex"]` returns `recommendedProfiles` equal to `["native", "codex"]`.
10. [unit] `ProjectResponseDto.from` on a project without `recommendedProfiles` returns `recommendedProfiles` equal to `[]`.
11. [integration] The endpoint case `PATCH /projects/:slug` with `{ recommendedProfiles: ["native", "codex"] }` by a caller holding `project.update` answers 200 with `recommendedProfiles` equal to `["native", "codex"]`.
12. [integration] The endpoint case `PATCH /projects/:slug` with `{ recommendedProfiles: ["koda-job-x"] }` answers 400.

### US-004

1. [unit] `selectSpecFiles` of blob entries `.nax/features/login/spec.md`, `.nax/specs/auth.md`, `.nax/features/login/prd.json` and `.nax/config.json` returns files `[{ path: ".nax/features/login/spec.md", feature: "login" }, { path: ".nax/specs/auth.md", feature: null }]`.
2. [unit] `selectSpecFiles` of those entries returns `truncated: false`.
3. [unit] `selectSpecFiles` drops a `tree` entry at `.nax/features/login/spec.md`.
4. [unit] `selectSpecFiles` drops the blob `.nax/specs/old/auth.md`.
5. [unit] `selectSpecFiles` drops the blob `.nax/features/a..b/spec.md`.
6. [unit] `selectSpecFiles` drops the blob `.nax/features/-x/spec.md`.
7. [unit] `selectSpecFiles` drops a `.nax/specs/` blob whose name holds a backslash.
8. [unit] `selectSpecFiles` of entries given in reverse path order returns feature specs sorted by path before `.nax/specs/` files sorted by path.
9. [unit] `selectSpecFiles` of 201 matching feature specs returns 200 files.
10. [unit] `selectSpecFiles` of 201 matching feature specs returns `truncated: true`.

### US-005

1. [unit] `GitLabAccessChecker.listTreeBounded(access, ".nax/features", "c1", 2)` against an HTTP double answering full pages of 100 entries returns 200 entries.
2. [unit] That same call returns `truncated: true`.
3. [unit] That same call makes exactly two tree requests.
4. [unit] `GitLabAccessChecker.listTreeBounded` against an HTTP double answering 404 returns `{ entries: [], truncated: false }`.
5. [unit] `GitLabAccessChecker.listTreeBounded` against an HTTP double answering one page of 3 entries returns those 3 entries with `truncated: false`.
6. [unit] `GitLabAccessChecker.listTreeBounded` against a target whose host guard refuses the address rejects with `RepoCheckException` reason `gitlab_host_blocked` before any tree request.
7. [unit] `GitLabAccessChecker.listTreeBounded` against an HTTP double answering 500 rejects with `RepoCheckException` reason `provider_error`.

### US-006

1. [unit] `GithubFleetRepoFilesReader.listSpecs(repo, "main")` with a `GitHubAppClient` double calls `getBranchHead` with the minted token, the repo owner and name, and `"main"`.
2. [unit] That call calls `getSubtree` with the head `getBranchHead` answered, `'.nax'` and `true`.
3. [unit] That call returns `ref: "main"` and, for a subtree holding `features/login/spec.md`, the file `.nax/features/login/spec.md` with `feature: "login"`.
4. [unit] `GithubFleetRepoFilesReader.listSpecs` when `getSubtree` answers `{ truncated: true }` with one feature spec returns `truncated: true`.
5. [unit] `GithubFleetRepoFilesReader.listSpecs` when `getSubtree` answers `null` returns `files: []`.
6. [unit] `GithubFleetRepoFilesReader.listSpecs` for a repo with `githubInstallationId: null` rejects with `RepoUnreachableException`.
7. [unit] `GitlabFleetRepoFilesReader.listSpecs(repo, "main")` with doubles calls `credentials.call` with `'read'`.
8. [unit] That call calls `getBranchHead` with `"main"`.
9. [unit] That call calls `listTreeBounded` with `'.nax/specs'`, the head and `10`.
10. [unit] That call calls `listTreeBounded` with `'.nax/features'`, the head and `30`.
11. [unit] `GitlabFleetRepoFilesReader.listSpecs` when the `.nax/features` listing answers `truncated: true` returns `truncated: true`.
12. [unit] `GitlabFleetRepoFilesReader.listSpecs(repo, "main")` with listings holding `.nax/specs/auth.md` and `.nax/features/login/spec.md` returns `ref: "main"` and the files `.nax/features/login/spec.md` (feature `login`) then `.nax/specs/auth.md`.
13. [unit] `GitlabFleetRepoFilesReader.listSpecs` when the `.nax/specs` listing answers `truncated: true` returns `truncated: true`.
14. [unit] `FleetRepoFilesRouter.listSpecs` sends a `provider: 'gitlab'` repo to the GitLab reader.
15. [unit] `FakeFleetRepoFilesReader.listSpecs(repo, "main")` returns `{ ref: "main", files: [], truncated: false }`.

### US-007

1. [unit] `ConfigJobsService.listSpecs(projectId, repoId, undefined)` calls `reader.listSpecs` with the repo and its `defaultBranch`.
2. [unit] `ConfigJobsService.listSpecs(projectId, repoId, "   ")` calls `reader.listSpecs` with the repo's `defaultBranch`.
3. [unit] `ConfigJobsService.listSpecs(projectId, repoId, "  feat/x  ")` calls `reader.listSpecs` with `"feat/x"`.
4. [unit] `ConfigJobsService.listSpecs(projectId, repoId, "a..b")` rejects with a `ValidationAppException` whose details hold `reason: 'ref'`.
5. [unit] `ConfigJobsService.listSpecs(projectId, repoId, "-main")` rejects with a `ValidationAppException` whose details hold `reason: 'ref'`.
6. [unit] `ConfigJobsService.listSpecs(projectId, repoId, ["a", "b"])` rejects with a `ValidationAppException` whose details hold `reason: 'ref'`.
7. [integration] `GET /projects/:slug/fleet/repos/:repoId/specs?ref=main` against the fake forge holding `.nax/features/login/spec.md` and `.nax/specs/auth.md` on `main` answers 200 with those two files.
8. [integration] The same route with no `ref` answers 200 with `ref` equal to the repo's default branch.
9. [integration] The same route when the fake forge answers the `.nax` subtree with `truncated: true` answers 200 with `truncated: true`.
10. [integration] The same route when the fake forge answers 404 for the `.nax` subtree answers 200 with `files: []`.
11. [integration] The same route when the fake forge answers 404 for the branch ref answers 409.
12. [integration] The same route when the fake forge answers 500 for the `.nax` subtree answers 502.
13. [integration] The same route by a project member without `fleet.job.dispatch` answers 403.
14. [integration] The same route with `ref=a..b` answers 400.
15. [integration] The same route for a `repoId` of a repo in another project answers 404.

### US-008

1. [unit] The dispatch page's command select offers the labels "Implement", "Plan", "Review PR" and "Fix PR" for `RUN`, `PLAN`, `REVIEW` and `FIX`.
2. [unit] The dispatch page with command RUN renders the tickets hint "The job is linked to these tickets. Implement moves Created and Verified tickets to In progress."
3. [unit] `buildDispatchSchema` with the en translations reports "Plan needs a spec path" on `planFrom` for a PLAN with an empty spec path.
4. [unit] The dispatch page mounted with one repo (`repo-1`) and no query sets the `repoId` field to `repo-1` after load.
5. [unit] The dispatch page mounted with two repos and no query leaves the `repoId` field empty.
6. [unit] The dispatch page mounted with one repo and no query does not render `dispatch-prefilled`.
7. [unit] The dispatch page mounted with two repos and query `repoId=repo-2` sets `repoId` to `repo-2`.
8. [unit] `FleetTicketPicker` with loaded open tickets and an empty query renders no `dispatch-tickets-suggestion`.
9. [unit] `FleetTicketPicker` with loaded open tickets renders matching `dispatch-tickets-suggestion` buttons after the query is set to `"web"`.
10. [unit] `FleetTicketPicker` with 12 loaded open tickets and an empty query renders no `dispatch-tickets-more`.
11. [unit] `FleetTicketPicker` with loaded open tickets and an empty query emits no `update:modelValue` when Enter is pressed in `dispatch-tickets-input`.

### US-009

1. [unit] `useDispatchSpecs("web").load("repo-1", "feat/x")` calls `GET /projects/web/fleet/repos/repo-1/specs` with query `{ ref: "feat/x" }`.
2. [unit] `useDispatchSpecs("web").load("repo-1", "  ")` calls the same path with no query.
3. [unit] During a pending `load` after an earlier load answered files, `status` is `'loading'`.
4. [unit] During a pending `load` after an earlier load answered files, `files` is empty.
5. [unit] After a successful load answering two files, `files` holds the two entries.
6. [unit] After a successful load, `status` is `'ready'`.
7. [unit] After a load answering `truncated: true`, `truncated` is `true`.
8. [unit] After a load that rejects, `status` is `'failed'`.
9. [unit] After a load that rejects, `files` is empty.
10. [unit] When two loads overlap and the first answers last, `files` holds the second load's answer.
11. [unit] After `reset()` during a pending load, the load's answer leaves `status` `'idle'`.

### US-010

1. [unit] `DispatchSpecPicker` with `status: 'ready'`, files `.nax/specs/auth.md` and `.nax/features/login/spec.md`, `feature: "login"` and an empty `modelValue` renders `dispatch-plan-from-select` whose first file option is `.nax/features/login/spec.md` with the label suffix " (Spec for this feature)".
2. [unit] That picker's select value is the placeholder "Choose a spec".
3. [unit] That picker's last select option reads "Other path…".
4. [unit] `DispatchSpecPicker` emits `update:modelValue` with `.nax/specs/auth.md` when that option is chosen.
5. [unit] `DispatchSpecPicker` emits `pick` with the `.nax/specs/auth.md` entry when that option is chosen.
6. [unit] `DispatchSpecPicker` with listed files and an empty `modelValue` renders `dispatch-plan-from-input` after "Other path…" is chosen.
7. [unit] `DispatchSpecPicker` with listed files and an empty `modelValue` keeps the select on "Other path…" after "Other path…" is chosen.
8. [unit] `DispatchSpecPicker` with listed files and `modelValue: "docs/x.md"` (not listed) renders the select at "Other path…".
9. [unit] `DispatchSpecPicker` with listed files and `modelValue: "docs/x.md"` renders `dispatch-plan-from-input` holding `docs/x.md`.

### US-011

1. [unit] `DispatchSpecPicker` with `status: 'failed'` renders no `dispatch-plan-from-select`.
2. [unit] `DispatchSpecPicker` with `status: 'failed'` renders `dispatch-plan-from-hint` reading "Could not list specs for this ref. Type the path."
3. [unit] `DispatchSpecPicker` with `status: 'ready'` and no files renders `dispatch-plan-from-hint` reading "No specs on this ref. Type the path."
4. [unit] `DispatchSpecPicker` with `status: 'failed'` and `id: "dispatch-plan-from"` puts the id `dispatch-plan-from` on `dispatch-plan-from-input`.
5. [unit] `DispatchSpecPicker` with `status: 'ready'`, listed files and `id: "dispatch-plan-from"` puts the id `dispatch-plan-from` on `dispatch-plan-from-select`.
6. [unit] `DispatchSpecPicker` with `truncated: true` renders `dispatch-plan-from-truncated`.

### US-012

1. [unit] The dispatch page with `command` PLAN and `repoId` `repo-1` calls `specs.load("repo-1", "")` once 500 ms after the last change.
2. [unit] The dispatch page does not call `specs.load` within 499 ms of the last change.
3. [unit] The dispatch page calls `specs.reset()` immediately when `repoId` changes.
4. [unit] The dispatch page with `command` RUN never calls `specs.load`.
5. [unit] The dispatch page in PLAN passes the stubbed `specs` files, status and truncated flag to the `dispatch-plan-from` picker.
6. [unit] The dispatch page in PLAN passes the form's `feature` and `id: "dispatch-plan-from"` to the picker.
7. [unit] The picker's `update:modelValue` with `.nax/specs/auth.md` sets the page's `planFrom` field to that path.
8. [unit] The dispatch page with PLAN, an empty spec path and loaded files holding `.nax/features/login/spec.md` sets `planFrom` to that path when `feature` becomes `login` after the files loaded.
9. [unit] The dispatch page sets `feature` to `login` when the picker emits `pick` with `{ path: ".nax/features/login/spec.md", feature: "login" }` while `feature` is empty.
10. [unit] The dispatch page leaves `feature` as `other` when the picker emits that `pick` while `feature` is `other`.
11. [unit] The dispatch page in PLAN renders the spec label "Spec" bound by `for` to `dispatch-plan-from`.

### US-013

1. [unit] `useFleetDispatchOptions` with runners `[{ profileDescriptions: { a: "First" } }, { profileDescriptions: { a: "Second", b: "Bee" } }]` gives `profileDescriptions` equal to `{ a: "First", b: "Bee" }`.
2. [unit] `useFleetDispatchOptions` with a runner that has no `profileDescriptions` gives `profileDescriptions` equal to `{}`.
3. [unit] `FleetTokenListInput` with `descriptions: { native: "Native Opus" }` renders the `native` suggestion with the text "Native Opus".
4. [unit] `FleetTokenListInput` with `groupByPrefix`, suggestions `native-a` and `native-b`, and `descriptions: { "native-a": "Alpha" }` renders the `native-a` suggestion with the text "Alpha".
5. [unit] `FleetTokenListInput` with `modelValue: ["native"]` and `descriptions: { native: "Native Opus" }` renders the chosen chip with `title` "Native Opus".
6. [unit] `FleetTokenListInput` with `collapsible`, three unused suggestions and an empty draft renders no `${testId}-suggestions` block.
7. [unit] That input renders a `${testId}-show-all` button reading "Show all profiles (3)".
8. [unit] That input renders the suggestions block after `${testId}-show-all` is pressed.
9. [unit] That input hides the suggestions block after `${testId}-show-all` is pressed a second time.
10. [unit] `FleetTokenListInput` with `collapsible` renders the matching suggestions when the draft is `"nat"`, without pressing show-all.
11. [unit] `FleetTokenListInput` with `collapsible` and no unused suggestions renders no `${testId}-show-all` button.
12. [unit] `FleetTokenListInput` without `collapsible` and with an empty draft renders the suggestions block.
13. [unit] `FleetTokenListInput` with `disabled` renders `${testId}-input` and `${testId}-add` disabled.

### US-014

1. [unit] `useProjectDispatchDefaults("web").load()` with `GET /projects/web` answering `recommendedProfiles: ["native"]` sets `recommendedProfiles` to `["native"]`.
2. [unit] `useProjectDispatchDefaults("web").load()` with a rejected read resolves with `recommendedProfiles` equal to `[]`.
3. [unit] The dispatch page with recommended chain `["native", "codex"]` and no query sets the `profiles` field to `["native", "codex"]` after mount.
4. [unit] The dispatch page with recommended chain `["native"]` and query `profiles=codex` sets `profiles` to `["codex"]`.
5. [unit] The dispatch page with an empty recommended chain leaves `profiles` empty.
6. [unit] The dispatch page renders `dispatch-profiles-recommended` while `profiles` equals the recommended chain.
7. [unit] The dispatch page renders no `dispatch-profiles-recommended` after `profiles` changes to `["other"]`.
8. [unit] The dispatch page passes `collapsible` to the `dispatch-profiles` token input.
9. [unit] The dispatch page passes the options' `profileDescriptions` to the `dispatch-profiles` token input.

### US-015

1. [unit] `SettingsDispatchCard` with `project.recommendedProfiles: ["native"]` renders `settings-dispatch-profiles` with `modelValue` `["native"]`.
2. [unit] `SettingsDispatchCard` passes the loaded runners' profile names as `suggestions` to `settings-dispatch-profiles`.
3. [unit] `SettingsDispatchCard` passes the loaded runners' `profileDescriptions` as `descriptions` to `settings-dispatch-profiles`.
4. [unit] Pressing `settings-dispatch-save` after the chain becomes `["native", "codex"]` sends `PATCH /projects/web` with body `{ recommendedProfiles: ["native", "codex"] }`.
5. [unit] A save answered with a project toasts "Project updated successfully".
6. [unit] A save answered with a project emits `saved`.
7. [unit] A save answered with an `ApprovalRequestSummary` for `project.update` with id `apr-1` renders `settings-dispatch-pending` naming `apr-1`.
8. [unit] A save answered with that `ApprovalRequestSummary` emits no `saved`.
9. [unit] A save that rejects toasts the `extractApiError` message.
10. [unit] Without `project.update`, `settings-dispatch-save` is disabled.
11. [unit] Without `project.update`, `settings-dispatch-profiles` receives `disabled: true`.
12. [unit] A failed runner load passes empty `suggestions` to `settings-dispatch-profiles`.
13. [unit] When the `project` prop changes to one with `recommendedProfiles: ["codex"]`, `settings-dispatch-profiles` shows `["codex"]`.
14. [unit] The settings page with project data, mounted with the SettingsDispatchCard module aliased to a stub, renders the stub with that project.
15. [unit] That settings page refreshes the project when the stub emits `saved`.
