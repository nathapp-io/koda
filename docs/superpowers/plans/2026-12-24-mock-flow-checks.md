# mock-flow-checks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A spec says whether it changes UI; starting a flow for a UI-changing spec that has no committed mock shows a notice (never a refusal) and records it; a mock can be aimed at chosen repositories of a multi-repository thread; the PRD review is told which mocks are committed and koda checks that the PRD still names them.

**Architecture:** A pure parser reads `UI impact: none|changes` from a spec draft when it is uploaded and the value is stored on the spec version and its worktree. `Mock.targetRepoIds` narrows which worktrees a mock is published to; the mock set of `mock-publish` becomes per worktree. At flow start the API works out, per repository, whether the spec changes UI and whether a non-empty mock set is committed, records the gap on the flow, and snapshots the committed mock paths on the flow's feature. The PRD review prompt states those paths; after the review koda reads the PRD from the forge and records any mock path the spec names that the PRD does not.

**Tech Stack:** NestJS 12 / Prisma / Vitest (api), Nuxt 4 / Jest (web). The runner and the protocol package are not changed.

**Spec:** `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`, sections 6.1 (target repositories), 6.1a (the instruction sentence), 6.2 and 6.3, with the "Build amendments (mock-publish)" block. This is the second half of feature 5. Not in this plan: telling the pull request reviewer about mocks (needs a change in nax), live edit (feature 3), workspace threads (feature 6), refusing to delete an approved mock of a published feature.

**Branch:** `feat/mock-flow-checks`, cut from `main` after `mock-publish` is merged.

## Global Constraints

- Parse rule for the line (design 6.2, verbatim): within the first 40 lines of the spec, outside code fences, the first line matching `UI impact: none` or `UI impact: changes`, case-insensitive, with surrounding whitespace, a leading `- ` and `**` emphasis ignored. Anything else, including an unknown value, counts as "line missing".
- The notice at Start never disables Start and the API never refuses a start because of it (owner ruling M-4). An acknowledgement flag is accepted and recorded; its absence changes nothing else.
- The notice table (design 6.2): spec `none`: nothing. Spec `changes` with a mock committed: nothing. Spec `changes`, none committed: "This spec changes UI and has no approved mock." Line missing with a mock committed: nothing. Line missing, none committed: "This spec does not say whether it changes UI, and has no approved mock."
- "A mock is committed" for a worktree means its `publishedMockSetSha256` is set and is not the empty-set constant.
- An agent that starts a flow through the tool gets the same sentence in the tool's preview and result, as a fact.
- A flow that is already running keeps the mock paths it started with.
- Target repositories: `Mock.targetRepoIds` is a list of repository ids, empty by default. While it is empty the default applies: the worktrees whose latest spec says `changes`, or every worktree of the thread when none says so. A thread with one worktree always gets every approved mock.
- The PRD review finding is a fidelity finding, never a new kind of stop. A committed mock that no spec story names is at most a minor. A miss found by koda's own check is recorded and shown; it stops nothing.
- No mock HTML travels in a prompt, a flow row, an audit entry or a list answer. Prompts carry paths only.
- The PRD review prompt stays inside `AGENT_TASK_MAX_LENGTH`; the mock facts are bounded (at most 20 paths, then "and N more") and are dropped before the verdict instructions are.
- This repository is public: no local paths, private links, deployment hostnames or real people's names in code, tests, fixtures or docs.
- API strings in `apps/api/src/i18n/{en,zh}`; web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis. No `console.log`. Never bare `bun test`. Never run a command that resets a database, and never the runner's `KODA_DB_TESTS=1` integration script. After a controller or DTO change run `bun run generate` and commit `openapi.json`.

## Decisions this plan makes beyond the spec

1. **The value is stored twice:** `ThreadSpecVersion.uiImpact` (`'none' | 'changes' | null`) at upload, and `ThreadWorktree.latestSpecUiImpact` beside `latestSpecSha256`, so the bar and the default rule read a column. Drafts uploaded before this feature read as "line missing".
2. **The value used at Start is the published spec's:** the spec version whose sha256 equals the worktree's `publishedSpecSha256` (the bar only offers Start when the latest draft is the published one, so in practice the latest).
3. **`FleetFlow.uiMockGap`** (`'changes' | 'undeclared' | null`) records the notice that applied at start, and **`FleetFlow.uiMockGapAcked`** (boolean, default false) whether the caller sent the acknowledgement. Both paths that start a thread flow record them (the bundle route and the single-flow thread route), and so does the tool.
4. **The acknowledgement is `ackNoMock: true` on the start body.** The web sends it when the person presses "Start anyway".
5. **Target repositories are edited from the mock viewer's Manage menu only,** under `mock.manage`, and only offered when the mock's thread has more than one live worktree. The design also names the approve dialog; that is left out as duplicate UI.
6. **The mock set becomes per worktree.** The approved-mocks query returns `targetRepoIds`; one pure function decides which mocks belong to a worktree. Everything `mock-publish` built (digest, `mocksAhead`, the publish payload) takes the per-worktree set. A change of targets or of a spec's `UI impact` can therefore make a worktree unpublished.
7. **The flow feature snapshots mock paths at start:** `FleetFlowFeature.mockPaths` (a string list) is filled only when the worktree's current set digest equals its `publishedMockSetSha256`, from that set's slugs. Otherwise it is empty.
8. **Facts in the PRD review prompt:** one block, "Mocks committed on this branch:" then one path per line, each followed by "(named in the spec)" or "(not named in the spec)" decided by whether the published spec's text contains the path. Stories are not parsed.
9. **koda's own check** runs when the PRD review step has finished and its edits, if any, are applied: it reads `.nax/features/<feature>/prd.json` from the forge at the head the flow already uses for PRD edits, and stores in `FleetFlowFeature.mockRefsMissing` the snapshot paths that the spec text contains and the PRD text does not. A read failure stores nothing and logs a warning.
10. **Two instruction sentences** are added to the thread instructions' mock block: write the `UI impact:` line near the top of the spec; keep a mock's sample data in one `<script type="application/json" id="mock-data">` block and render from it.

## Review Focus

1. **Odd spec text:** the line inside a code fence, on line 41, with `**UI impact:** changes`, `- ui impact: NONE`, `UI impact: maybe`, two lines that disagree, CRLF line endings, a fence that never closes. Tests in Task 1.
2. **A start that must not be refused:** every notice case, with and without the acknowledgement, on the bundle route, the single-flow route and the tool; a held start that runs later. The flow starts in all of them. Tests in Task 4.
3. **Targets that go stale:** a target repository whose worktree was removed, a target id from another thread or project, an empty list after narrowing, a thread that drops to one worktree. The mock still reaches a worktree by the default rule, never nowhere silently. Tests in Task 2.
4. **A prompt that overflows:** 200 mock paths, a 512-character path, a spec that names none. The verdict instructions survive; the facts are cut first. Tests in Task 5.
5. **The forge read failing or returning something that is not the PRD:** a 404, a timeout, a 5 MiB file, invalid JSON. Nothing is recorded, the flow goes on, a warning is logged. Tests in Task 6.

---

### Task 1: The `UI impact` line

**Files:**
- Create: `apps/api/src/fleet/threads/domain/spec-ui-impact.ts` and its spec, `apps/api/prisma/migrations/20270208090000_spec_ui_impact/migration.sql`
- Modify: `apps/api/prisma/schema.prisma` (`ThreadSpecVersion.uiImpact String?`, `ThreadWorktree.latestSpecUiImpact String?`), `apps/api/src/fleet/threads/domain/thread-spec-version.domain.ts`, the Prisma spec-version repository, `runner-thread-spec-version.service.ts` (`storeDraft`), the worktree mapper and DTO, `openapi.json`
- Test: unit specs beside each; an addition to the existing spec-version upload integration spec

**Interfaces (produces):**
- `export type SpecUiImpact = 'none' | 'changes'`
- `export function parseSpecUiImpact(content: string): SpecUiImpact | null`
- `NewThreadSpecVersion` gains `uiImpact: SpecUiImpact | null`; `setLatest(worktreeId, { version, sha256, uiImpact })`.
- Worktree DTO gains `latestSpecUiImpact: 'none' | 'changes' | null`.

- [ ] **Step 1: Failing tests** for the parser with every case of Review Focus 1, plus: the first matching line wins; a line with trailing text (`UI impact: changes (the inbox)`) does not match; the 40-line window counts lines as split on `\n` after removing a trailing `\r`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement the parser (pure), the two columns (additive migration), and store the value in `storeDraft`.
- [ ] **Step 4:** Integration: uploading a draft with the line stores `changes` on the version and the worktree; a second draft without it stores null on both.
- [ ] **Step 5:** `bun run generate`; run the unit suite and the integration spec. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): read the UI impact line of a spec draft`

### Task 2: Target repositories and the per-worktree mock set

**Files:**
- Create: `apps/api/prisma/migrations/20270209090000_mock_target_repos/migration.sql`, `apps/api/src/fleet/mocks/mock-targets.ts` and its spec
- Modify: `apps/api/prisma/schema.prisma` (`Mock.targetRepoIds String[] @default([])`), the approved-mocks query file, `mock-set.ts` users (`publishSet`, the thread repository's digest read, `planPublishMocks` callers), `mock-manage.service.ts`, `mock-manage.controller.ts`, `dto/`, the mock DTO, i18n, `openapi.json`
- Test: unit specs; additions to `mock-publish-set.integration.spec.ts` and the mock manage routes integration spec

**Interfaces:**
- `mock-targets.ts` (pure): `mocksForWorktree<T extends { targetRepoIds: readonly string[] }>(mocks: readonly T[], worktree: { repoId: string }, liveWorktrees: readonly { repoId: string; latestSpecUiImpact: string | null }[]): T[]`. Rule: a mock with a non-empty list goes to the worktrees it names, ignoring ids that are not live worktrees of the thread; if none of its ids is live, the default applies. Default: the live worktrees whose `latestSpecUiImpact` is `changes`, or all live worktrees when none is.
- The digest read and the publish payload use the per-worktree set. One query per thread, as today.
- `MockManageService.setTargets(actor, projectId, mockId, repoIds: string[], canAny): Promise<void>` under the existing owner rule; at most 10 ids; each must be a live worktree repository of the mock's thread, else 400 `mocks.targetInvalid` (new); refused on an archived mock; audited under `mock.manage` with summary `set targets of <slug> (<n>)`; an unchanged list is a no-op.
- `PUT projects/:slug/mocks/:mockId/targets` body `{ repoIds: string[] }`, `@Requires('mock.manage')`, 200 `MockDto`. `MockDto` gains `targetRepoIds: string[]`.

- [ ] **Step 1: Failing tests** for `mocksForWorktree`: one worktree; two worktrees with no declaration (both); one says `changes` (only that one); an explicit list; a list naming a removed worktree only (default applies); a list naming one live and one removed (the live one). Service and route tests for `setTargets`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Integration: a two-worktree PROJECT thread; narrowing a mock to one repository makes the other worktree's digest the empty constant and, if it had published the mock, reads `mocksAhead: true` there; changing a spec's line from missing to `changes` moves the default.
- [ ] **Step 5:** `bun run generate`; unit suite and the integration specs. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): aim a mock at chosen repositories of its thread`

### Task 3: Web: targets and the line's value

**Files:**
- Modify: `apps/web/lib/mock-types.ts`, the web thread types, `apps/web/components/fleet/mocks/MockManageMenu.vue`, `apps/web/composables/useMockManage.ts`, `apps/web/pages/[project]/mocks/[id].vue`, i18n
- Create: `apps/web/components/fleet/mocks/MockTargetsDialog.vue`
- Test: specs for each

**Interfaces:**
- Consumes: Task 2's route and `targetRepoIds`; the thread's live worktrees (repository id and name) from the thread detail the viewer already reads for rights.
- The Manage menu gains "Target repositories" only when the thread has more than one live worktree. The dialog lists them as checkboxes, with "Default: every repository whose spec changes UI" selected when the list is empty, and saves through `useMockManage().setTargets(repoIds)`.
- The viewer shows one line under the title when targets are set: "Published to: <names>".

- [ ] **Step 1: Failing tests:** the menu item absent for one worktree and for a viewer without `canManage`; the dialog's default and explicit states; saving sends the ids and reloads; a refusal shows the server's message.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Strings under `fleet.mocks.targets.*`.
- [ ] **Step 4:** Web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): choose which repositories a mock is published to`

### Task 4: The notice at Start, and its record

**Files:**
- Create: `apps/api/src/fleet/flows/flow-mock-gap.ts` and its spec, `apps/api/prisma/migrations/20270210090000_flow_mock_gap/migration.sql`
- Modify: `apps/api/prisma/schema.prisma` (`FleetFlow.uiMockGap String?`, `uiMockGapAcked Boolean @default(false)`, `FleetFlowFeature.mockPaths String[] @default([])`), `flows/fleet-flow-bundle.command.ts` (`parseFlowBundleInput`), `fleet-flow-bundle.service.ts` (`start`), `fleet-flows.service.ts` (`createApproved`, `create` for the single-flow thread route), the flow repository insert, the flow DTO, `assistant/tools/start-flow-tool.ts`, the thread detail DTO for the bar, i18n, `openapi.json`
- Test: unit specs; additions to the flow bundle and thread flow integration specs

**Interfaces:**
- `flow-mock-gap.ts` (pure): `export type UiMockGap = 'changes' | 'undeclared'`; `uiMockGapOf(input: { uiImpact: 'none' | 'changes' | null; mockCommitted: boolean }): UiMockGap | null` per the notice table; `mockCommitted(worktree: { publishedMockSetSha256: string | null }): boolean`.
- The start body accepts optional `ackNoMock: boolean` (anything but `true` is false; a non-boolean is 400 on the existing input key).
- Each created flow stores `uiMockGap` for its repository and `uiMockGapAcked = ackNoMock && uiMockGap !== null`. Each created feature stores `mockPaths` per Decision 7 (use `threadMockPath` semantics: `.nax/features/<feature>/mocks/<slug>.html`; build the string in the API, the protocol package is type-only for the API).
- The worktree DTO gains `uiMockGap: 'changes' | 'undeclared' | null`, computed with the same function, so the web shows the notice before the start.
- The tool: `koda_start_flow`'s preview and result each add, per repository with a gap, the sentence from the table.

- [ ] **Step 1: Failing tests:** the pure function for the six table rows; the parser for `ackNoMock`; the service storing the gap, the acknowledgement and the paths for: gap with ack, gap without ack (still started), no gap, a set that changed since publish (paths empty); the tool sentences.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. No refusal is added anywhere.
- [ ] **Step 4:** Integration: a bundle of two repositories, one with a gap: both flows start, one row carries `uiMockGap: 'changes'`; the same start held by an approval policy and decided later records the same values; the single-flow thread route records them too.
- [ ] **Step 5:** `bun run generate`; unit suite and the flow integration specs. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): record when a flow starts for a UI-changing spec without a mock`

### Task 5: Mock facts in the PRD review prompt

**Files:**
- Modify: `apps/api/src/fleet/flows/flow-steps.ts` (`buildReviewTask`), `flow-step-dispatch.ts` (`BuildStepDispatchInput`), `fleet-flow-advance.service.ts` (`dispatchStep`, to pass the feature's `mockPaths` and the spec text's verdict per path), specs
- Create: `apps/api/src/fleet/flows/flow-mock-facts.ts` and its spec

**Interfaces:**
- `flow-mock-facts.ts` (pure): `mockFactsBlock(paths: readonly string[], specText: string | null): string` (empty string for no paths; at most 20 paths then `and <n> more`; each line `- <path> (named in the spec)` or `(not named in the spec)`; with a null spec text the parenthesis is left out), and `FLOW_MOCK_FACTS_INSTRUCTION`: "If the spec names a mock path in a story and the PRD story does not, report it as a fidelity finding and restore the reference in a PRD edit. A committed mock that no spec story names is at most a minor."
- `buildReviewTask(step, specPath, feature, options)` takes `options.mockFacts?: string`; only `PRD_REVIEW` uses it. Order in the prompt: the command line, the mock facts and their instruction, then the existing suffix. When the whole would pass `AGENT_TASK_MAX_LENGTH`, the facts block is shortened or dropped; the suffix is never cut.
- The spec text comes from the `ThreadSpecVersion` whose sha256 is the worktree's `publishedSpecSha256` for a THREAD-entry flow; for any other flow entry, or when it cannot be found, the facts are stated without the parenthesis.

- [ ] **Step 1: Failing tests** for the block (0, 1, 20, 21 and 200 paths; a 512-character path; null spec text) and for `buildReviewTask` (facts present for PRD_REVIEW, absent for SPEC_REVIEW, suffix intact at the length limit).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Unit suite and the flow advance integration spec that dispatches PRD_REVIEW (assert the task text). Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): tell the PRD review which mocks are committed`

### Task 6: koda's own check after the PRD review

**Files:**
- Modify: `apps/api/prisma/schema.prisma` (`FleetFlowFeature.mockRefsMissing String[] @default([])`) with migration `20270211090000_flow_mock_refs`, `apps/api/src/fleet/flows/fleet-flow-calls.service.ts` or a new `flow-mock-refs.service.ts` beside it, `fleet-flow-advance.service.ts` (call it where PRD_REVIEW completes and after `applyPrdEdits`), the flow feature DTO, `openapi.json`
- Test: unit specs with a fake forge client; an addition to a flow integration spec if one drives PRD_REVIEW to completion

**Interfaces:**
- `checkMockRefs(flow, feature): Promise<void>`: when `feature.mockPaths` is empty, does nothing. Reads the PRD with the forge client and head the PRD-edit code uses (`applyPrdEdits` is the model for owner, repository, token and head); caps the read at 1 MiB; stores `mockRefsMissing` = the paths that the published spec text contains and the PRD text does not; on any read or parse failure stores nothing and logs one warning naming the flow and feature, never a token or file content.
- It never stops, fails or delays the flow: it runs after the step's own transition is committed, and its error is caught.
- Flow feature DTO gains `mockPaths: string[]` and `mockRefsMissing: string[]`.

- [ ] **Step 1: Failing tests:** a PRD that names every path (empty result); one missing; the spec names none (empty); each failure of Review Focus 5; the flow's state is identical with and without the check.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Find both forge variants the PRD-edit code supports and cover both.
- [ ] **Step 4:** `bun run generate`; unit suite and flow integration specs. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): check that the PRD still names the mocks the spec names`

### Task 7: Web: the notice, "Start anyway", and the flow page

**Files:**
- Modify: `apps/web/components/fleet/threads/ThreadSpecApprovalBar.vue`, `apps/web/lib/thread-flow-bundle.ts` (`bundleBody`), `ThreadStartFlowDialog.vue` / `ThreadStartFlow.vue` (the single-flow start), the flow page component that lists a flow's features, web types, i18n
- Test: specs for each

**Interfaces:**
- Consumes: `worktree.uiMockGap`, the start body's `ackNoMock`, the flow's `uiMockGap`, a feature's `mockPaths` and `mockRefsMissing`.
- The bar shows, for each listed worktree with a gap, the table's sentence. When any listed worktree has a gap, the primary button reads "Start anyway" and the start sends `ackNoMock: true`; otherwise it is unchanged. The button is never disabled by a gap.
- The single-flow start shows the same sentence and sends the same flag.
- The flow page shows, per feature: the committed mock paths as text; when `mockRefsMissing` is not empty, one line "The PRD does not name these mocks the spec names:" with the paths; and for the flow, when `uiMockGap` is set, "Started without an approved mock" (with "acknowledged" when acked).

- [ ] **Step 1: Failing tests:** each table row in the bar; the label and the flag; two worktrees where one has a gap; the single-flow start; the flow page's three lines; paths rendered as text.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Strings under `fleet.threads.bar.mockGap.*` and `fleet.flows.mocks.*`.
- [ ] **Step 4:** Web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): show the mock notice at flow start and the PRD check on the flow page`

### Task 8: Instructions, documents, gates

**Files:**
- Modify: `apps/api/src/fleet/threads/thread-instructions.ts` and its spec, `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`
- Create: `.changeset/mock-flow-checks.md`

- [ ] **Step 1:** Add the two sentences of Decision 10 to the mock block, with spec assertions and a check that the instruction text stays inside the limit its builder enforces.
- [ ] **Step 2:** Design document: a "Build amendments (mock-flow-checks)" block with Decisions 1 to 10 in one line each, and answers to the design's two "Builder: confirm" questions for 6.2 and 6.3 by reading only (does `nax spec lint` or the spec-review skill reject a `UI impact:` line; where the API reads the PRD after PRD_REVIEW). Never run `nax run` or `nax plan`. If a question cannot be settled by reading, say so.
- [ ] **Step 3:** Changeset: minor for api and web; the migrations named.
- [ ] **Step 4: Gates,** each with its command and counts: `bun run lint`, `bun run type-check`, `bunx turbo test --concurrency=1` at the root; the mock, thread and flow integration specs through `bun run test:scoped`; the browser specs for the frame (65 of 65, the frame is unchanged).
- [ ] **Step 5:** Commit `docs: record how a spec's UI impact and its mocks reach a flow` and `chore: changeset for mock flow checks`
