# Thread Web Tools (G2a, koda side) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Native koda threads in a web-enabled project get `web__search` and `web__fetch`, with nax's exposure guard, the search key read from koda's provider-key vault per search, and exposure kept across resume.

**Architecture:** The API stores three project web settings and attaches a `web` block to a native SESSION assign when the runner advertises `threadWeb`. The runner resolves remote hosts and the stored exposure snapshot, then calls nax-agent's public `createSessionWeb` (`@nathapp/nax-agent/web`, 0.95.0) and passes its provider, guard and sandbox into `nativeBackend`. The search key never leaves the runner process: a function-form `apiKey` asks the job's vault grant on every search.

**Tech Stack:** NestJS + Prisma 7 (apps/api, vitest), Bun (apps/runner, bun test), Nuxt/Vue (apps/web, vitest), `@nathapp/fleet-protocol`, `@nathapp/nax-agent@0.95.0`.

**Spec:** `projects/koda/thread-web-tools-design-2026-12-01.md` (workspace, approved 12-01). Sections cited as "design 5.x".

## Global Constraints

- `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` pinned EXACTLY `0.95.0` in `apps/runner/package.json` (exact pins, as today).
- Web is native-only: never on an ACP thread (design 1).
- WORKSPACE threads get no web in this slice (design 7).
- Search backends: `tavily | brave | exa | searxng`; `searxng` needs no key; null backend = fetch only.
- Vault `providerId` for a search key = the backend id (`tavily`, `brave`, `exa`).
- The search key is never in the ASSIGN, the transcript, the thread stream, a log line or a sandboxed command's env (design 2 anti-goals).
- A missing or revoked key never fails the thread: fetch keeps working, search fails as a tool error (design 2).
- The exposure guard's asks are not relaxed in `full` mode (design 5.6).
- Search limits = nax chat defaults, not project settings: `maxResults 8`, `fetch.maxBytes 200_000`, `fetch.timeoutMs 15_000` (nax `schemas-chat.ts:87-93`).
- Exposure file: `web-exposure.json` in `threadTranscriptDir(home, threadId)`; missing = fresh, unreadable/invalid = exposed; never deleted while the thread lives (design 5.5).
- Repo commands only (no bare `bun test` at root): runner `bun run test` / `type-check` / `lint` in `apps/runner`; api `bun run test` / `type-check` / `lint` in `apps/api`; web per `apps/web/package.json`; root `bun run test`, `bun run lint`, `bun run type-check` at the end.
- No emojis; files under 400 lines (thread-job-run.ts is already 1358: add web logic in a new module, only call sites there).

## Review Focus

1. **Key revoked mid-session**: the next search returns a tool error, the session and fetch keep working. Pinned in Task 5 (`searchKey function answers undefined -> search tool error`).
2. **Corrupt or truncated `web-exposure.json`**: the session opens EXPOSED, never fresh. Pinned in Task 5 (`invalid snapshot file loads as exposed`).
3. **Project web switched off, then on again**: no web block while off; on again, the thread restores its old exposure. Pinned in Task 4 (no block when `webEnabled` false) and Task 5 (store has no delete; `load` after a write round-trips).
4. **ACP thread or WORKSPACE thread in a web-enabled project**: no web block at all. Pinned in Task 4 placement tests and Task 2 parser test (runner refuses `web` on WORKSPACE).
5. **Old runner without `threadWeb`**: placement sends no `web`, and the runner parser refuses an unknown-shaped `web` rather than ignoring it. Pinned in Tasks 2 and 4.

---

### Task 1: Bump the runner to nax-agent 0.95.0

**Files:**
- Modify: `apps/runner/package.json:39-40`
- Modify: `bun.lock` (via install)

**Interfaces:**
- Produces: `@nathapp/nax-agent/web` importable from apps/runner (exports `createSessionWeb`, `createSearchBackend`, `extractWebUrls`, `gitRemoteHostsOf`, `remoteUrlHost`, types `SessionWeb`, `WebExposure`, `WebExposureSnapshot`, `WebSearchBackendId`, `SearchKey`).

- [ ] **Step 1:** Set `"@nathapp/nax-agent": "0.95.0"` and `"@nathapp/nax-agent-acp": "0.95.0"`; run `bun install` at the repo root.
- [ ] **Step 2:** Run in `apps/runner`: `bun run type-check && bun run test`. Expected: PASS. If 0.94.5 -> 0.95.0 breaks a call site, fix it minimally here (read nax `CHANGELOG.md` 0.94.6..0.95.0 for the cause) and note it in the commit body.
- [ ] **Step 3:** Probe: `bun -e "import('@nathapp/nax-agent/web').then(m => console.log(typeof m.createSessionWeb))"` from `apps/runner`. Expected: `function`.
- [ ] **Step 4: Commit** `chore(runner): bump @nathapp/nax-agent to 0.95.0`.

### Task 2: Protocol block, capability and runner parser

**Files:**
- Modify: `packages/fleet-protocol/src/threads.ts` (ThreadAssign), `packages/fleet-protocol/src/index.ts:~90` (RunnerCapabilities)
- Modify: `apps/api/src/fleet/common/capabilities-core.ts:181-238`
- Modify: `apps/runner/src/supervisor/assign-parser.ts:~425-450`
- Modify: `apps/runner/src/capabilities/nax-probe.ts:~227`
- Test: existing specs beside each file (`capabilities-core.spec.ts`, `assign-parser.spec.ts`, `nax-probe.spec.ts`)

**Interfaces:**
- Produces (fleet-protocol):
  ```ts
  export type ThreadWebSearchBackend = 'tavily' | 'brave' | 'exa' | 'searxng';
  export const THREAD_WEB_SEARCH_BACKENDS: readonly ThreadWebSearchBackend[];
  export interface ThreadWebAssign { search?: { backend: ThreadWebSearchBackend; baseUrl?: string } }
  // ThreadAssign gains:  web?: ThreadWebAssign;
  // RunnerCapabilities gains: threadWeb?: true;
  ```
  The union must stay equal to nax-agent's `WebSearchBackendId`; add a type-level check in the runner (`const _: WebSearchBackendId = {} as ThreadWebSearchBackend`-style assignability test, both directions) in Task 5's module.

- [ ] **Step 1: Failing tests.**
  - capabilities-core: `threadWeb: true` kept; `threadWeb: 'yes'` fails with `threadWeb` (same as `kodaTools` cases).
  - assign-parser: accepts `web: {}` and `web: { search: { backend: 'searxng', baseUrl: 'http://10.0.0.5:8080' } }` on a native SESSION REPO and PROJECT thread; refuses (`bad('web')`) for: unknown backend `'google'`; `baseUrl` on a non-searxng backend; `baseUrl` not http(s) (`'file:///etc'`); `baseUrl` over 2048 chars; `web` on `kind: 'WORKSPACE'`; `web` on an `acp` backend; `web` on a non-SESSION action; extra keys inside `web` or `search`.
  - nax-probe: report contains `threadWeb: true`.
- [ ] **Step 2:** Run `bun run test` in apps/runner and the api capability spec (`bun run test -- capabilities-core` in apps/api). Expected: FAIL on the new cases.
- [ ] **Step 3:** Implement: types + constant in fleet-protocol; strict `threadWeb` check mirroring `projectCode`; `cleanWeb(raw, kind, backendKind, action): ThreadWebAssign | null` in assign-parser (new helper; if the file passes 400 lines put it in `apps/runner/src/supervisor/assign-web.ts`); advertise `threadWeb: true` in nax-probe.
- [ ] **Step 4:** Re-run the same tests. Expected: PASS. Also `bun run type-check` in apps/api, apps/runner.
- [ ] **Step 5: Commit** `feat(fleet): threadWeb capability and ThreadAssign.web block`.

### Task 3: Project web settings in the API

**Files:**
- Create: `apps/api/prisma/migrations/20261221120000_project_web_settings/migration.sql`
- Modify: `apps/api/prisma/schema.prisma` (model Project, line ~199)
- Modify: `apps/api/src/projects/domain/project.domain.ts`, `prisma-project.repository.ts`, `dto/update-project.dto.ts`, `dto/project-response.dto.ts`, `projects.service.ts`, `projects.controller.ts`
- Test: `projects.service.spec.ts`, `dto/project-response.dto.spec.ts`, `projects.controller.spec.ts`, `project-membership.guard.routes.spec.ts` (route table)

**Interfaces:**
- Produces: Project columns `webEnabled Boolean @default(false)`, `webSearchBackend String?`, `webSearchBaseUrl String?`; domain + response fields with the same names.
- Produces: `GET /projects/:slug/web-search-key` -> `{ status: 'available' | 'missing' | 'not_needed' | 'vault_off' }`, `@Requires('project.credential.read')`. `available` when `ProviderCredentialsService.resolve({ projectId, repoId: null, providerId: backend })` returns a row; `not_needed` for searxng or null backend; `vault_off` when `isEnabled()` is false. Never returns key material or credential ids.
- Consumes: `THREAD_WEB_SEARCH_BACKENDS` from Task 2.

- [ ] **Step 1: Failing tests.**
  - update accepts `{ webEnabled: true, webSearchBackend: 'tavily' }`; accepts `{ webSearchBackend: 'searxng', webSearchBaseUrl: 'https://search.local' }`; 400 on `webSearchBackend: 'google'`; 400 on `webSearchBaseUrl` with a non-searxng backend (after merging with the stored backend); 400 on `webSearchBaseUrl: 'ftp://x'`; switching backend away from searxng clears `webSearchBaseUrl` to null; `webSearchBackend: null` stores null.
  - response DTO maps the three fields.
  - key-status endpoint: the four statuses, and 403 without `project.credential.read`; response body has only `status`.
- [ ] **Step 2:** `bun run test` in apps/api. Expected: FAIL.
- [ ] **Step 3:** Implement. Migration is three `ALTER TABLE "Project" ADD COLUMN` statements (default `false` for `webEnabled`). Validation in the DTO (`@IsIn`, `@IsUrl({ protocols: ['http','https'], require_tld: false })`, `@ValidateIf`), the cross-field searxng rule in the service. Same permission as the rest of the PATCH (`project.update`).
- [ ] **Step 4:** `bun run test`, `bun run type-check`, `bun run lint` in apps/api; then `bun run test:db:up && bun run test:integration` (migration applies). Expected: PASS.
- [ ] **Step 5:** Root `bun run generate` (openapi.json + CLI client; never hand-edit `apps/cli/src/generated/`). Expected: diff limited to the new fields and route.
- [ ] **Step 6: Commit** `feat(api): project web settings and search key status` (include `openapi.json` and the regenerated CLI client).

### Task 4: Placement attaches the web block

**Files:**
- Modify: `apps/api/src/fleet/jobs/placement.service.ts:321-351`
- Modify: `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` (+ its repository interface)
- Test: `apps/api/src/fleet/jobs/placement.service.spec.ts`

**Interfaces:**
- Consumes: `ThreadWebAssign`, `RunnerCapabilities.threadWeb` (Task 2); Project columns (Task 3).
- Produces: repo method `findProjectWeb(projectId: string): Promise<{ webEnabled: boolean; webSearchBackend: string | null; webSearchBaseUrl: string | null } | null>`; pure function `withThreadWeb(thread, capabilities, projectWeb): ThreadAssign | undefined`.

- [ ] **Step 1: Failing tests** (`withThreadWeb` + one assign-path test):
  - native SESSION REPO thread, `threadWeb: true`, `webEnabled: true`, backend tavily -> `web: { search: { backend: 'tavily' } }`, and the serialized assign contains no field named `key`/`apiKey`.
  - backend null -> `web: {}`; searxng -> `web: { search: { backend: 'searxng', baseUrl } }`.
  - NO `web` when: runner lacks `threadWeb`; `webEnabled` false; backend `acp`; kind WORKSPACE; action PUBLISH/DISCARD; stored backend not in `THREAD_WEB_SEARCH_BACKENDS` (row tampered) -> `web: {}`.
- [ ] **Step 2:** Run the spec. Expected: FAIL.
- [ ] **Step 3:** Implement; chain it in the `buildAssignPayload` call beside `withKodaTools`, reading `findProjectWeb(job.projectId)` only when the cheap checks (SESSION, native, kind, capability) pass.
- [ ] **Step 4:** Run spec + `bun run type-check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): attach web block to native thread assigns`.

### Task 5: Runner web wiring (factory + exposure store)

**Files:**
- Create: `apps/runner/src/thread/web/thread-web.ts` (remote hosts, constants, backend-id check)
- Create: `apps/runner/src/thread/web/exposure-store.ts`
- Modify: `apps/runner/src/thread/session-factory.ts`
- Test: `apps/runner/src/thread/web/thread-web.spec.ts`, `exposure-store.spec.ts`, `apps/runner/src/thread/session-factory.spec.ts`

**Interfaces:**
- Consumes: `ThreadAssign.web` (Task 2); `@nathapp/nax-agent/web` (Task 1).
- Produces:
  ```ts
  // thread-web.ts
  export const THREAD_WEB_LIMITS = { maxResults: 8, fetch: { maxBytes: 200_000, timeoutMs: 15_000 } } as const;
  export function remoteHostsForThread(thread: ThreadAssign, worktree: string, git: GitRunner): Promise<readonly string[]>;
  // exposure-store.ts
  export interface ThreadExposureStore {
    load(threadId: string): Promise<WebExposureSnapshot | undefined>;   // undefined = no file
    persist(threadId: string, exposure: WebExposure): () => void;        // subscribes; returns unsubscribe
  }
  export function createThreadExposureStore(homeDir: string, now: () => Date): ThreadExposureStore;
  // session-factory.ts
  interface ThreadProviderKeys { socket: string; granted(id: string): Promise<boolean>; key(id: string): Promise<string | undefined> }
  interface OpenThreadSessionOptions { ...; web?: { remoteHosts: readonly string[]; snapshot?: WebExposureSnapshot } }
  type OpenThreadSessionResult = { ok: true; session; resumed; web?: { exposure: WebExposure; search: 'on' | 'no_key' | 'off' } } | { ok: false; reason };
  ```
  `GitRunner` = whatever type `this.deps.host.git` already has in thread-job-run (reuse it; do not add a new git wrapper).

- [ ] **Step 1: Failing tests.**
  - `remoteHostsForThread`: REPO -> hosts from `git remote -v` via `gitRemoteHostsOf`; git throws -> `[]` (caller logs); PROJECT -> `remoteUrlHost` of each `projectRepos[].cloneUrl`, nulls dropped, deduped; WORKSPACE -> `[]`.
  - exposure store: no file -> `undefined`; write then load round-trips; file `'{"exposedAt":'` (truncated) -> `{ exposedAt: <now ISO>, seenUrls: [], searches: 0 }`; valid JSON with wrong shape (`seenUrls: 'x'`) -> exposed; file written with mode `0o600` via temp + rename; the module exports no delete.
  - session-factory (injected `nativeBackend` spy):
    - native thread with `web: { search: { backend: 'tavily' } }`, `granted('tavily')` true -> backend options carry `toolProviders` (length 1), `sandbox.network.allowedDomains` `['*']`, `hostPorts.webExposure` with `assess`; result `web.search === 'on'`.
    - search key function: the backend's `apiKey` is a function; calling it calls `providerKeys.key('tavily')`; it is NOT called at open.
    - `granted` false -> provider built without search (`search === 'no_key'`); `granted` throws -> same.
    - searxng -> search on without consulting `granted`; `baseUrl` passed.
    - `web: {}` -> `search === 'off'`, fetch-only provider.
    - no `thread.web` or no `input.web` -> backend options identical to today (deep-equal snapshot of current options), result has no `web`.
    - ACP thread with a (malformed) `web` -> ignored.
    - `searchKey function answers undefined -> search tool error`: drive the provider's `web__search` with a stubbed key fn returning undefined; result is an error tool result, no throw.
- [ ] **Step 2:** `bun run test` in apps/runner. Expected: FAIL.
- [ ] **Step 3:** Implement. In `open()`'s native branch, after `credentialSource`, build `createSearchBackend({ id, apiKey: () => providerKeys.key(id), baseUrl })` per the rules above, then `createSessionWeb({ search, searchBaseUrl, maxResults, fetch, remoteHosts, snapshot })`; spread `toolProviders: [web.provider]`, `sandbox: web.sandbox`, and add `webExposure: web.guard` inside the existing `hostPorts`. Factory stays under 400 lines: put the web branch in `buildThreadWeb(...)` in thread-web.ts if needed.
- [ ] **Step 4:** `bun run test`, `bun run type-check`, `bun run lint` in apps/runner. Expected: PASS.
- [ ] **Step 5: Commit** `feat(runner): wire nax-agent web tools into native thread sessions`.

### Task 6: Runner job run: key lookup, exposure persistence, typed URLs, notice

**Files:**
- Modify: `apps/runner/src/credentials/broker.ts` (JobCredentials + CredentialBroker)
- Modify: `apps/runner/src/thread/thread-job-run.ts` (`providerKeysFor` ~643, both `sessions.open` sites ~388/~471, `runTurn` ~906)
- Test: `apps/runner/src/credentials/broker.spec.ts`, `apps/runner/src/thread/thread-job-run*.spec.ts` (existing web-less fakes keep passing)

**Interfaces:**
- Consumes: Task 5 (`remoteHostsForThread`, `createThreadExposureStore`, `OpenThreadSessionResult.web`, `ThreadProviderKeys.key`).
- Produces: `JobCredentials.providerKey?(job: JobRow, providerId: string): Promise<string | undefined>` = `providerKeyReply(...)` -> `ok ? key : undefined`.

- [ ] **Step 1: Failing tests.**
  - broker: `providerKey` returns the key on a grant, `undefined` on `none`/`revoked`/`error`.
  - job run (REPO and PROJECT): with `thread.web` the open call carries `web.remoteHosts` and the loaded `snapshot`; without `thread.web` it carries no `web` and the store is never read.
  - an exposure change after open writes `web-exposure.json` (fake store records the snapshot).
  - initial message `"see https://example.com/a"` -> `exposure.hasSeen('https://example.com/a')` true before `session.send`; same for a `THREAD_INPUT`; model output URLs are never recorded (no call outside `runTurn`).
  - `search === 'no_key'` with backend tavily -> one lifecycle `warn` line `web search off: add a "tavily" key to the koda vault for this project`; the line contains no key material; `'on'`/`'off'` write nothing.
  - halted run: `key()` answers `undefined` without calling the broker (same halt guard as `granted`).
  - git remote failure -> one `warn` log, session still opens with `remoteHosts: []`.
- [ ] **Step 2:** `bun run test` in apps/runner. Expected: FAIL.
- [ ] **Step 3:** Implement. Add `key` to the object `providerKeysFor` returns (halt-guarded). Before each `sessions.open`, when `thread.web` is present, resolve `remoteHosts` and `snapshot`; after `opened.ok`, keep `opened.web?.exposure` on the run, call `store.persist(threadId, exposure)` and unsubscribe at session close. In `runTurn`, before `session.send`, `exposure.recordUrls(extractWebUrls(text))` when web is on. Put the helpers in `thread/web/` so thread-job-run.ts gains call sites only.
- [ ] **Step 4:** `bun run test`, `bun run type-check`, `bun run lint`, then `bun run test:integration` in apps/runner. Expected: PASS.
- [ ] **Step 5: Commit** `feat(runner): vault-backed search key and persisted web exposure for threads`.

### Task 7: Web exposure tag on approvals, ingest pass-through

**Files:**
- Modify: `apps/api/src/fleet/threads/ingest/thread-line.ts:~87,~245`, `ingest/prisma-thread-ingest.repository.ts:~465`, `domain/pending-approvals.ts:~49,~82`, `dto/thread.dto.ts:~34`
- Modify: `apps/web/lib/thread-types.ts:~109`, `apps/web/components/fleet/threads/ThreadApprovalCard.vue:~108`, `apps/web/i18n/locales/en.json`, `zh.json`
- Test: `thread-line.spec.ts`, `pending-approvals.spec.ts`, `ThreadApprovalCard.spec.ts`, locale parity spec

**Interfaces:**
- Produces: `webExposure?: true` on the approval line, the pending approval, `ThreadApprovalDto`, and the web `ThreadApproval` type (mirrors `unsandboxed` exactly; JSON column, no migration). i18n key `fleet.threads.approval.webExposure` = en `"web exposure"`, zh `"网页暴露"`.

- [ ] **Step 1: Failing tests.** Parser keeps `webExposure: true`, drops `webExposure: 'yes'`; pending approval round-trips it; card renders `data-testid="thread-approval-web-exposure"` Badge (same variant as unsandboxed) only when set.
- [ ] **Step 2:** Run api + web tests. Expected: FAIL.
- [ ] **Step 3:** Implement, copying the `unsandboxed` path line for line.
- [ ] **Step 4:** api + web `test`, `type-check`, `lint`; root `bun run generate` (ThreadApprovalDto changed). Expected: PASS.
- [ ] **Step 5: Commit** `feat(threads): show web-exposure tag on approval cards`.

### Task 8: Project settings web card

**Files:**
- Create: `apps/web/components/SettingsWebCard.vue`
- Modify: `apps/web/pages/[project]/settings.vue` (new section after `SettingsProviderKeysCard`, line ~145), `en.json`, `zh.json`
- Test: `apps/web/components/SettingsWebCard.spec.ts`; e2e only if an existing settings e2e covers neighbouring cards (extend it, do not add a new suite)

**Interfaces:**
- Consumes: PATCH `/projects/:slug` fields and `GET /projects/:slug/web-search-key` (Task 3).

- [ ] **Step 1: Failing tests.** Toggle saves `webEnabled`; backend select offers None/Tavily/Brave/Exa/SearXNG and saves `webSearchBackend` (None -> null); base URL input only for SearXNG, client-side http(s) check; key line renders per status (`available`: "Search key found in the vault"; `missing`: "No <backend> key: add one under Provider keys" with an anchor to the provider-keys section; `not_needed`: nothing; `vault_off`: "Provider-key vault is off"); a 403 on the key-status call hides the line; controls disabled without `project.update` (same check the details card uses); en/zh parity.
- [ ] **Step 2:** Run web tests. Expected: FAIL.
- [ ] **Step 3:** Implement, styled like `SettingsProjectCard.vue`; copy notes that web applies to native threads only, and that threads that read the web ask before push, unsandboxed commands and unseen URLs.
- [ ] **Step 4:** web `test`, `type-check`, `lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): project web settings card`.

### Task 9: Whole-repo gates and docs

**Files:**
- Modify: docs that list thread capabilities/settings, if any mention `kodaTools`/`projectCode` (`git grep -n projectCode docs/`), plus the gap SSOT row G2a status (workspace file, not committed here)

- [ ] **Step 1:** Root: `bun run lint && bun run type-check && bun run test`. Expected: all PASS.
- [ ] **Step 2:** `apps/api`: `bun run test:integration`; `apps/runner`: `bun run test:integration`. Expected: PASS.
- [ ] **Step 3:** Update docs found in the grep; commit `docs: thread web tools`.
- [ ] **Step 4:** Stop. Push, PR, koda-test deploy and the live check (enable web on a test project, add a tavily key, run a native thread search + fetch, then confirm an exposed thread asks before `git push`) each need the user's go.
