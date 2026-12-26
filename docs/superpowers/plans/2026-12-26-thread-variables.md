# Thread Variables Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The commands an agent runs in an Ask or Full thread get the job variables of its project and repository.

**Architecture:** A thread session is already a job with a lease, so it asks for its variables through the existing sync request. The API decides from the thread's own row, under the job lock, whether it may have them and for which scope. The runner passes them to nax-agent as `commandEnv` when it opens the session.

**Tech Stack:** TypeScript; NestJS, Prisma and Vitest (`apps/api`); Bun and `bun:test` (`apps/runner`); Nuxt and Jest (`apps/web`); `@nathapp/nax-agent` 0.96.22 (already installed). No migration.

**Spec:** `docs/superpowers/specs/2026-12-26-thread-variables-design.md`

**Branch:** `feat/secret-store-thread-variables`

## Global Constraints

- Variables go only to a `THREAD` job with action `SESSION`, of a `REPO` or `PROJECT` thread, in mode `ask` or `full`, with a `native` backend.
- Scope: a REPO thread `{ projectId, repoId }` of the thread; a PROJECT thread `{ projectId, repoId: null }`. Never the job row's `repoId` for a project thread.
- All or nothing, asked again at every session start, never a remembered value.
- A value never appears in a log, an audit or activity entry, an error, a DTO, a stored command, the runner's journal, a thread event koda builds itself, a process argument or a file. It is not kept on the run object and not given to MCP servers, koda's tools or an ACP agent.
- The store is never called while a job lock or a transaction is held.
- Every protocol addition is optional: an older runner or API keeps working.
- This repository is public: no local paths, hostnames, private project names or real people's names. No test value may look like a real token.
- API strings in `apps/api/src/i18n/{en,zh}`, web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis, no `console.log`.
- Commands: API `cd apps/api && bun run test:scoped <file>`; runner `cd apps/runner && bun test --timeout 30000 <file>`; web `cd apps/web && bunx jest <file>`. Never bare `bun test`.

## Review Focus

1. A thread is moved to Read while the runner waits for the values: it gets nothing, and nothing is recorded (Task 1).
2. The runner is upgraded before the API: Ask and Full threads still open, without variables (Task 3).
3. A project thread whose project has a repository secret of the same name: it gets the project's value (Task 1).
4. A cancel while the runner waits: the run ends as cancelled and no session opens (Task 4).
5. The store is down: the person sees why in the thread, not only "failed" (Task 6).

---

### Task 1: The API hands a thread its variables

**Files:**
- Create: `apps/api/src/fleet/common/thread-variables.ts`
- Modify: `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` (`IFleetJobRepository`), `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` (beside `findThreadCredentialScope`), `apps/api/src/fleet/sync/job-variable.granter.ts`
- Test: `apps/api/src/fleet/common/thread-variables.spec.ts`, `apps/api/src/fleet/sync/job-variable.granter.spec.ts`, `apps/api/test/integration/job-variable-sync.integration.spec.ts`

**Interfaces:**
- Consumes: `JobVariableReader.resolve(scope: { projectId: string; repoId: string | null })`, as it is.
- Produces:

```ts
// common/thread-variables.ts
export interface ThreadVariableFacts {
  action: string;
  kind: ChatThreadKind;                  // 'REPO' | 'PROJECT' | 'WORKSPACE'
  mode: ThreadMode;                      // 'read' | 'ask' | 'full'
  backendKind: ThreadBackend['kind'];    // 'native' | 'acp'
}
export function threadTakesVariables(facts: ThreadVariableFacts): boolean;
// IFleetJobRepository; null for a job without a turn
findThreadVariableScope(jobId: string): Promise<(ThreadVariableFacts & { projectId: string; repoId: string | null }) | null>;
```

- [ ] **Step 1: Write the failing test for the rule**

```ts
const facts = (over: Partial<ThreadVariableFacts> = {}): ThreadVariableFacts =>
  ({ action: 'SESSION', kind: 'REPO', mode: 'ask', backendKind: 'native', ...over });

it.each([
  [{}, true], [{ mode: 'full' }, true], [{ kind: 'PROJECT' }, true], [{ kind: 'PROJECT', mode: 'full' }, true],
  [{ mode: 'read' }, false], [{ kind: 'WORKSPACE' }, false], [{ backendKind: 'acp' }, false],
  [{ action: 'PUBLISH' }, false], [{ action: 'DISCARD' }, false],
] as const)('threadTakesVariables(%o) is %s', (over, expected) => {
  expect(threadTakesVariables(facts(over))).toBe(expected);
});
```

- [ ] **Step 2: Run it.** `bun run test:scoped src/fleet/common/thread-variables.spec.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `threadTakesVariables`.** Run it again. Expected: PASS, 9 tests.
- [ ] **Step 4: Write the failing granter tests**, in the existing `harness`, whose repository mock gains `findThreadVariableScope`:

```ts
const threadScope = { action: 'SESSION', kind: 'REPO', mode: 'ask', backendKind: 'native', projectId: 'p1', repoId: 'r1' } as const;
const threadJob = record({ command: FleetJobKind.THREAD, repoId: 'job-row-repo' });
const threadHarness = (...answers: unknown[]) => {
  const h = harness([threadJob]);
  for (const answer of answers) h.repo.findThreadVariableScope.mockResolvedValueOnce(answer as never);
  return h;
};
const refused = { ...nothing, jobVariableErrors: [{ jobId: 'j1', reason: 'not_eligible' }] };

it('resolves a repository thread in the scope of the thread, not of the job row', async () => {
  const h = threadHarness(threadScope, threadScope);
  expect((await h.ask()).jobVariables).toHaveLength(1);
  expect(h.reader.resolve).toHaveBeenCalledExactlyOnceWith({ projectId: 'p1', repoId: 'r1' });
});
it('resolves a project thread without a repository', async () => {
  const project = { ...threadScope, kind: 'PROJECT', repoId: null };
  const h = threadHarness(project, project);
  await h.ask();
  expect(h.reader.resolve).toHaveBeenCalledExactlyOnceWith({ projectId: 'p1', repoId: null });
});
it.each([[{ ...threadScope, mode: 'read' }], [{ ...threadScope, backendKind: 'acp' }], [null]])(
  'refuses %o before any value is read', async (scope) => {
    const h = threadHarness(scope);
    expect(await h.ask()).toEqual(refused);
    expect(h.reader.resolve).not.toHaveBeenCalled();
  });
it('gives nothing to a thread moved to read while its values were read', async () => {
  const h = threadHarness(threadScope, { ...threadScope, mode: 'read' });
  expect(await h.ask()).toEqual(refused);
  expect(h.recorder.record).not.toHaveBeenCalled();
});
```

- [ ] **Step 5: Run them.** `bun run test:scoped src/fleet/sync/job-variable.granter.spec.ts`. Expected: FAIL with `not_eligible` for the first two.
- [ ] **Step 6: Implement.** `findThreadVariableScope` reads the turn's `action` and its thread's `kind`, `mode`, `backend`, `projectId` and `repoId` in one query; `repoId` is null unless the kind is `REPO`. In the granter, `admit` and `recordHandOut` each read it after `lockById` for a `THREAD` job and refuse with `not_eligible` when it is null or `threadTakesVariables` is false. `resolve` uses the scope read at admission. Other commands stay on `takesJobVariables`.
- [ ] **Step 7: Run them.** Expected: PASS, the existing cases included.
- [ ] **Step 8: Write the failing integration tests.** Add `startThread(kind, mode)` to the spec, built on `test/helpers/thread-fixtures.ts`, which leaves a RUNNING `THREAD` job held by `runner`:

```ts
it('hands an ask thread of a repository the repository value, and a project thread the project value', async () => {
  await createSecret('SHARED', `project-${SENTINEL}`, 'PROJECT');
  await createSecret('SHARED', `repo-${SENTINEL}`, 'REPO');
  const repo = await startThread('REPO', 'ask');
  const project = await startThread('PROJECT', 'full');
  const { jobVariables } = await ask(repo, project);
  const valueOf = (id: string) => jobVariables?.find((grant) => grant.jobId === id)?.variables;
  expect(valueOf(repo.id)).toEqual([{ name: 'SHARED', value: `repo-${SENTINEL}` }]);
  expect(valueOf(project.id)).toEqual([{ name: 'SHARED', value: `project-${SENTINEL}` }]);
  expect(await issueCount(repo.id)).toBe(1);
});
it('hands a read thread nothing', async () => {
  await createSecret('SHARED', `project-${SENTINEL}`, 'PROJECT');
  const job = await startThread('REPO', 'read');
  const response = await ask(job);
  expect(response.jobVariableErrors).toEqual([{ jobId: job.id, reason: 'not_eligible' }]);
  expect(JSON.stringify(response)).not.toContain(SENTINEL);
});
```

- [ ] **Step 9: Run them.** `bun run test:scoped test/integration/job-variable-sync.integration.spec.ts`. Expected: PASS with no skip; the spec's existing scan finds the sentinel in no table.
- [ ] **Step 10: Commit** `feat(api): give an ask or full thread its variables`

---

### Task 2: Such a thread waits for a runner that can deliver

**Files:**
- Modify: `packages/fleet-protocol/src/index.ts` (`RunnerCapabilities`), `apps/api/src/fleet/common/capabilities-core.ts`, `apps/api/src/fleet/common/job-variable-commands.ts`, `apps/api/src/fleet/jobs/placement-rules.ts`, `apps/api/src/fleet/jobs/placement.service.ts`, `apps/api/src/fleet/dashboard/dashboard.service.ts`, `apps/api/src/fleet/dashboard/attention-unplaceable.ts`
- Test: `capabilities.spec.ts`, `job-variable-commands.spec.ts`, `placement-rules.spec.ts`, `placement.service.job-variables.spec.ts`, `dashboard.service.spec.ts`

**Interfaces:**
- Consumes: `threadTakesVariables` (Task 1); `PlacementThread` with its `action`, `kind`, `mode`, `backend`.
- Produces:

```ts
// RunnerCapabilities
threadVariables?: true;
// common/job-variable-commands.ts
export interface VariableJob { command: string; projectId: string; repoId: string; thread?: PlacementThread }
/** The scope this job's variables come from, or null when it takes none. */
export function variableScopeOf(job: VariableJob): JobVariableScope | null;
/** The capability a runner needs to deliver them. */
export function variableCapabilityOf(command: string): 'jobVariables' | 'threadVariables';
export function jobVariableScopesOf(jobs: readonly VariableJob[]): Map<string, JobVariableScope>;
```

- [ ] **Step 1: Write the failing tests**

```ts
// job-variable-commands.spec.ts
const thread = (over: Partial<PlacementThread> = {}): PlacementThread =>
  ({ action: 'SESSION', kind: 'REPO', mode: 'ask', enabled: true, backend: { kind: 'native', model: 'm1' }, ...over });
it('takes a thread\'s scope from its kind', () => {
  const row = { command: 'THREAD', projectId: 'p1', repoId: 'a' };
  expect(variableScopeOf({ ...row, thread: thread() })).toEqual({ projectId: 'p1', repoId: 'a' });
  expect(variableScopeOf({ ...row, thread: thread({ kind: 'PROJECT' }) })).toEqual({ projectId: 'p1', repoId: null });
  expect(variableScopeOf({ ...row, thread: thread({ mode: 'read' }) })).toBeNull();
  expect(variableScopeOf(row)).toBeNull();
});
// placement-rules.spec.ts, in 'job variables placement misfit'
const threadCaps = { threadModes: true, threadBackends: { native: ['m1'] } } as const;
const threadJob = (over: Partial<PlacementThread> = {}) => withJobVariables(job({ command: 'THREAD', thread: thread(over) }), holding);
it('a thread needs threadVariables; jobVariables does not do', () => {
  expect(misfit(threadJob(), runner({ capabilities: caps({ ...threadCaps, jobVariables: true }) }))).toBe('job_variables');
  expect(misfit(threadJob(), runner({ capabilities: caps({ ...threadCaps, threadVariables: true }) }))).toBeNull();
});
it('a run does not do with threadVariables', () => {
  expect(misfit(judged('RUN'), runner({ capabilities: caps({ threadVariables: true }) }))).toBe('job_variables');
});
it('a read thread, and a project thread with only a repository secret, take any runner', () => {
  expect(threadJob({ mode: 'read' })).not.toHaveProperty('needsJobVariables');
  expect(threadJob({ kind: 'PROJECT' })).not.toHaveProperty('needsJobVariables');
});
// placement.service.job-variables.spec.ts
// `fixture` gains a fourth argument, the answer of findThreadAssign (null by default)
it('leaves an ask thread queued on a runner that delivers only job variables', async () => {
  const capable = runnerRow({ jobVariables: true, threadModes: true, threadBackends: { native: ['m1'] } });
  const { service, hasAny, assigned } = fixture([record('t1', 'held', 'THREAD')], [scopeKey('held')], capable, thread());
  // placed through the same service call as 'asks once with the distinct scopes'
  expect(hasAny).toHaveBeenCalledWith([{ projectId: 'p1', repoId: 'held' }]);
  expect(assigned).toEqual([]);
});
// capabilities.spec.ts
it('keeps threadVariables: true', () => {
  expect(parseCapabilitiesCore({ ...valid, threadVariables: true }).threadVariables).toBe(true);
});
it.each([[false], ['yes'], [1], [{}], [null]])('drops threadVariables %p', (threadVariables) => {
  expect(parseCapabilitiesCore({ ...valid, threadVariables })).toEqual(valid);
});
```

The existing case `'%s never needs the capability'` keeps `THREAD`: a thread job without its thread facts needs nothing.

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** `withJobVariables` marks a job whose `variableScopeOf` is in `holding`; `capabilityMisfit` compares `variableCapabilityOf(job.command)`. The shortcuts in `placement.service.ts` (`readJobVariableScopes`) and `dashboard.service.ts` (`jobVariableAvailability`) skip the read only when every runner has the capability of every queued command that takes variables. Threads are judged after `findThreadAssign`, through `judgedJob`. `threadCapabilityMisfit` does not change: creating a thread or changing its mode is not refused for this.
- [ ] **Step 4: Run them, then `bun run test`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): place a thread with variables on a runner that can deliver them`

---

### Task 3: The runner asks for a thread's variables

**Files:**
- Create: `apps/runner/src/thread/thread-variables.ts`
- Modify: `apps/runner/src/credentials/job-variable-cache.ts` (`JobVariablesAnswer`, `answerFor`)
- Test: `apps/runner/test/unit/thread-variables.spec.ts`, `apps/runner/test/unit/job-variable-sync.spec.ts`, the cache's own spec

**Interfaces:**
- Consumes: `CredentialProvider.jobVariables?(job: JobRow, isCancelled?: () => boolean): Promise<JobVariablesAnswer>`; `CANCELLED_REASON` from `credentials/broker.ts`.
- Produces:

```ts
// job-variable-cache.ts: `code` is set when the API refused, absent otherwise
| { readonly ok: false; readonly reason: string; readonly code?: JobVariableErrorReason }
// thread/thread-variables.ts
export type ThreadVariables =
  | { readonly ok: true; readonly variables: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly cancelled: boolean; readonly reason: string };
export function threadVariablesFor(
  row: JobRow, thread: ThreadAssign, credentials: Pick<CredentialProvider, 'jobVariables'>, isCancelled: () => boolean,
): Promise<ThreadVariables>;
```

- [ ] **Step 1: Write the failing tests**

```ts
const native = { kind: 'native', model: 'm/x' } as const;
const none = { ok: true, variables: {} } as const;
const ask = async (thread: Partial<ThreadAssign>, answer: JobVariablesAnswer) => {
  let asked = 0;
  const result = await threadVariablesFor(row, { ...base, ...thread }, { jobVariables: async () => { asked += 1; return answer; } }, () => false);
  return { result, asked };
};
const granted: JobVariablesAnswer = { ok: true, variables: { API_URL: 'x' } };

test.each([{ mode: 'read' }, { mode: undefined }, { kind: 'WORKSPACE', mode: 'ask' }, { mode: 'full', backend: { kind: 'acp', agent: 'claude' } }] as Partial<ThreadAssign>[])(
  '%o asks for nothing', async (thread) => {
    expect(await ask({ backend: native, ...thread }, granted)).toEqual({ result: none, asked: 0 });
  });
test.each(['REPO', 'PROJECT', undefined] as const)('an ask thread of kind %s gets what was granted', async (kind) => {
  expect((await ask({ mode: 'ask', kind, backend: native }, granted)).result).toEqual(granted);
});
test('an API that refuses threads means no variables', async () => {
  expect((await ask({ mode: 'ask', backend: native }, { ok: false, reason: 'job variables: not eligible', code: 'not_eligible' })).result).toEqual(none);
});
test('a store that is down is passed on', async () => {
  const reason = 'job variables: secret store unavailable';
  expect((await ask({ mode: 'full', backend: native }, { ok: false, reason, code: 'store_unavailable' })).result).toEqual({ ok: false, cancelled: false, reason });
});
test('a wait that was cancelled says so', async () => {
  expect((await ask({ mode: 'ask', backend: native }, { ok: false, reason: CANCELLED_REASON })).result).toEqual({ ok: false, cancelled: true, reason: CANCELLED_REASON });
});
test('a runner that delivers no variables opens without them', async () => {
  expect(await threadVariablesFor(row, { ...base, mode: 'ask' }, {}, () => false)).toEqual(none);
});
```

In `job-variable-sync.spec.ts` the refusal becomes `{ ok: false, reason: 'job variables: secret store unavailable', code: 'store_unavailable' }`; `invalid answer` and `timeout` have no `code`.

- [ ] **Step 2: Run them.** Expected: FAIL, module not found, and the changed refusal.
- [ ] **Step 3: Implement both.** Run them again. Expected: PASS.
- [ ] **Step 4: Commit** `feat(runner): ask for a thread's variables`

---

### Task 4: The session opens with them

**Files:**
- Modify: `apps/runner/src/credentials/credential-env.ts` (export `CREDENTIAL_ENV_VARS`), `apps/runner/src/thread/session-factory.ts` (`OpenThreadSessionOptions`, `open`), `apps/runner/src/thread/thread-job-run.ts` (`run`, `runProject`), `apps/runner/src/capabilities/nax-probe.ts`, `apps/runner/src/capabilities/capability-probe.ts`
- Test: `apps/runner/test/unit/thread-session-factory.spec.ts`, `thread-job-run.spec.ts`, `thread-job-run-failures.spec.ts`, `thread-job-run-project.spec.ts`, and the probe specs that pin `jobVariables`

**Interfaces:**
- Consumes: `threadVariablesFor` (Task 3); `NativeBackendOptions.commandEnv` and `.stripEnvVars` of nax-agent.
- Produces: `OpenThreadSessionOptions.commandEnv?: Readonly<Record<string, string>>`; the capability `threadVariables: true`.

- [ ] **Step 1: Write the failing factory tests.** `setup().open` gains a fourth argument, `commandEnv`; its `nativeBackend` is the real one, so nax-agent's own checks run:

```ts
const env = { DATABASE_URL: 'sentinel-thread-value', KODA_API_KEY: 'k', NODE_ENV: 'test', NODE_AUTH_TOKEN: 't' };
test.each(['ask', 'full'] as const)('a %s session gets the variables and none of the forge ones', async (mode) => {
  const h = setup();
  expect(await h.open('job-1', thread({ mode }), undefined, env)).toMatchObject({ ok: true });
  expect(h.calls.native[0]).toMatchObject({ commandEnv: env, stripEnvVars: [...CREDENTIAL_ENV_VARS] });
});
test('without variables only the forge ones are removed', async () => {
  const h = setup();
  await h.open('job-1', thread({ mode: 'ask' }), undefined, {});
  expect(h.calls.native[0]).not.toHaveProperty('commandEnv');
  expect(h.calls.native[0]?.stripEnvVars).toEqual([...CREDENTIAL_ENV_VARS]);
});
test('a read session gets neither option', async () => {
  const h = setup();
  await h.open('job-1', thread({ mode: 'read' }), undefined, env);
  expect(h.calls.native[0]).not.toHaveProperty('commandEnv');
  expect(h.calls.native[0]).not.toHaveProperty('stripEnvVars');
});
test('an external agent never sees a value', async () => {
  const h = setup();
  await h.open('job-1', thread({ mode: 'full', backend: { kind: 'acp', agent: 'claude' } }), undefined, env);
  expect(JSON.stringify(h.calls.acp)).not.toContain('sentinel-thread-value');
});
test.each(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'NODE_OPTIONS', 'NAX_ANYTHING'])('koda never grants %s, which nax-agent refuses', (name) => {
  expect(jobVariableNameProblem(name)).toBe('reserved');
});
```

- [ ] **Step 2: Run them.** Expected: FAIL on the first three.
- [ ] **Step 3: Implement** in `backendOptions`, for `ask` and `full` only; `commandEnv` only when it has an entry.
- [ ] **Step 4: Write the failing run tests.** `setup` takes `jobVariables?: CredentialProvider['jobVariables']` and puts it on `credentials`, recording `credentials.jobVariables` in `calls`. The same four cases go into `thread-job-run-project.spec.ts` for `runProject`:

```ts
const SENTINEL = 'sentinel-thread-value';
test('asks once, after the skills and before the session, and passes the values on', async () => {
  const context = setup({ thread: { mode: 'ask' }, jobVariables: async () => ({ ok: true, variables: { API_URL: SENTINEL } }) });
  const run = context.makeRun(); const starting = run.start('prepare');
  await waitFor(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING');
  expect(context.calls.slice(-3)).toEqual(['ensureSkills', 'credentials.jobVariables', 'sessions.open']);
  expect(context.observations.open?.commandEnv).toEqual({ API_URL: SENTINEL });
  expect(Bun.inspect(run, { depth: 12 })).not.toContain(SENTINEL);
  run.halt(); await starting;
  expect(JSON.stringify(context.log.lines)).not.toContain(SENTINEL);
  context.journal.close();
});
test('a store that is down ends the job with the reason, and opens no session', async () => {
  const reason = 'job variables: secret store unavailable';
  const context = setup({ thread: { mode: 'ask' }, jobVariables: async () => ({ ok: false, reason, code: 'store_unavailable' }) });
  await context.makeRun().start('prepare');
  expect(stateEvents(context.journal)).toEqual([{ to: 'FAILED', reason }]);
  expect(context.calls).not.toContain('sessions.open');
});
// thread-job-run-failures.spec.ts, whose `hooks` gain `onJobVariables`, beside the credential-wait cases
test('a cancel during the wait for variables ends as cancelled', async () => {
  const context = setup({ thread: { mode: 'ask' }, jobVariables: async () => ({ ok: false, reason: CANCELLED_REASON }) });
  const run = context.makeRun();
  context.hooks.onJobVariables = () => { run.requestCancel(); };
  await run.start('prepare');
  expect(stateEvents(context.journal)).toEqual([{ to: 'CANCELLED', reason: 'cancelled before start' }]);
  expect(context.calls).not.toContain('sessions.open');
});
test('a halt during the wait for variables leaves no event', async () => {
  const context = setup({ thread: { mode: 'ask' }, jobVariables: async () => ({ ok: true, variables: { API_URL: SENTINEL } }) });
  const run = context.makeRun();
  context.hooks.onJobVariables = () => run.halt();
  await run.start('prepare');
  expect(stateEvents(context.journal)).toEqual([]);
  expect(context.calls).not.toContain('sessions.open');
  expect(context.calls).toContain('credentials.release');
});
```

`setup` returns its memory logger as `log` for the last assertion of the first test.

- [ ] **Step 5: Run them.** Expected: FAIL.
- [ ] **Step 6: Implement.** In `run` after the skills and in `runProject` at the same point, call `threadVariablesFor(row, thread, credentials, () => this.cancelRequested() || this.halted)`; then the checks for `halted`, for a cancel, and for `!ok`, in the order `open` is followed by today. The record goes straight into `sessions.open` and is assigned to nothing on `this`.
- [ ] **Step 7: Report the capability.** `threadVariables: true` beside `jobVariables: true` in both probes; the probe specs that list the capabilities pin it.
- [ ] **Step 8: Run** `bun run test`, `bun run type-check` and `bun run lint` in `apps/runner`. Expected: PASS.
- [ ] **Step 9: Commit** `feat(runner): open ask and full threads with their variables`

---

### Task 5: A job's commands do not see the key socket

**Files:**
- Modify: `apps/runner/src/executor/job-profile.ts` (`jobProfileContent`)
- Test: `apps/runner/src/executor/job-profile.spec.ts`; expected profiles in the executor specs that pin the whole object

**Interfaces:**
- Consumes: `PROVIDER_CRED_SOCKET_ENV` from `credentials/provider-cred.ts`.
- Produces: nothing new for other tasks.

- [ ] **Step 1: Write the failing test**

```ts
const relay = { bashMode: 'gated', approvalTimeoutSec: 60, endpoint: { url: 'http://127.0.0.1:1', secret: 's' } } as const;
test.each([['without a relay', undefined], ['with a relay', relay]] as const)('hides the provider key socket from commands %s', (_name, overlay) => {
  const { quality } = jobProfileContent('/out', 'p', overlay) as { quality: Record<string, unknown> };
  expect(quality).toEqual({ extraStripEnvVars: ['KODA_PROVIDER_CRED_SOCKET'] });
});
```

`toEqual` also proves that `stripEnvVars` is absent: nax replaces that list, so setting it would drop the repository's own.

- [ ] **Step 2: Run it.** Expected: FAIL, `quality` is undefined.
- [ ] **Step 3: Implement** in both return paths.
- [ ] **Step 4: Older nax.** Checked: `extraStripEnvVars` exists from nax 0.96.22, and nax 0.83.1, the oldest a runner accepts, ignores the unknown key. So there is no version check; say in the function's comment that an older nax ignores it.
- [ ] **Step 5: Run** `bun run test` in `apps/runner`. Expected: PASS.
- [ ] **Step 6: Commit** `fix(runner): keep the provider key socket out of a job's commands`

---

### Task 6: A thread says why it could not start

**Files:**
- Modify: `apps/api/src/fleet/threads/thread-job-effects.ts` (`onJobEnded`), `apps/web/components/fleet/threads/ThreadMessage.vue` (`errorReasonKey`), `apps/web/lib/fleet-job-reasons.ts`, `apps/web/i18n/locales/{en,zh}.json`
- Test: `thread-job-effects.spec.ts`, the web's thread message spec, `apps/web/tests/lib/fleet-job-reasons.spec.ts`

**Interfaces:**
- Consumes: the job reasons of Task 4, exactly `job variables: secret store unavailable`, `job variables: too many or too large`, `job variables: timeout`.
- Produces: `ChatMessage.errorReason` values `secret_store_unavailable`, `variables_limit`, `variables_timeout`.

- [ ] **Step 1: Write the failing API test**, beside the existing `onJobEnded (#264)` cases and with their `endedPrisma` and `endedJob`:

```ts
it.each([
  ['job variables: secret store unavailable', 'secret_store_unavailable'],
  ['job variables: too many or too large', 'variables_limit'],
  ['job variables: timeout', 'variables_timeout'],
  ['worktree_conflict', 'failed'],
])('a thread that failed with "%s" marks its message %s', async (stateReason, errorReason) => {
  const { prisma, chatMessage } = endedPrisma({ open: [{ id: 'm1' }] });
  await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'FAILED', stateReason }));
  expect(chatMessage.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ data: { status: 'errored', errorReason } }));
});
```

- [ ] **Step 2: Run it.** Expected: FAIL on the first three.
- [ ] **Step 3: Implement** as a fixed map from job reason to code, used only for `FAILED`.
- [ ] **Step 4: Write the failing web tests**

```ts
// thread message spec, English copy
it.each([
  ['secret_store_unavailable', 'The secret store cannot be reached, so the thread did not start. Send the message again.'],
  ['variables_limit', 'This thread has more secrets, or larger ones, than it can receive. Someone who manages the secrets must remove some.'],
  ['variables_timeout', 'The secrets of this thread did not arrive in time, so it did not start. Send the message again.'],
])('words %s', (errorReason, text) => { expect(mountMessage({ status: 'errored', errorReason }).text()).toContain(text) })
// fleet-job-reasons.spec.ts
it('words the three variable reasons and leaves others', () => {
  expect(jobReasonKey('job variables: timeout')).toBe('fleet.jobs.reasons.variables.timeout')
  expect(jobReasonKey('job variables: secret store unavailable')).toBe('fleet.jobs.reasons.variables.storeUnavailable')
  expect(jobReasonKey('job variables: too many or too large')).toBe('fleet.jobs.reasons.variables.limit')
  expect(jobReasonKey('job variables: something else')).toBeNull()
})
```

- [ ] **Step 5: Run them.** Expected: FAIL.
- [ ] **Step 6: Implement**, with every string in both locales. Run them and the locale parity specs. Expected: PASS.
- [ ] **Step 7: Commit** `feat: say why a thread could not start for its variables`

---

### Task 7: Texts and guide

**Files:**
- Modify: `apps/web/i18n/locales/{en,zh}.json` (`secrets.deliverHint`, `secrets.lowHint`), `docs/guides/secret-store-openbao.md`, `docs/deployment/runner.md`, `docs/architecture.md`
- Create: `.changeset/thread-variables.md`
- Test: `apps/web/tests/i18n/locale-parity.spec.ts` and `locale-messages-compile.spec.ts`; `cd apps/api && bun run test:tooling`

**Interfaces:** none.

- [ ] **Step 1: The two hints.** zh says the same:
  - `deliverHint`: "Set for run, agent and fix jobs, and for commands in Ask and Full threads. Threads with an external agent, such as Claude Code or Codex, do not receive it. Names that control tools, such as PATH or GITHUB_TOKEN, cannot be delivered."
  - `lowHint`: "Agents and anyone who can read a job's logs or a thread may see this value."
- [ ] **Step 2: The guide.** Replace "Thread sessions do not receive them yet." and add, each checked against the code: which threads get variables and in which scope; that a PROJECT thread gets no repository secret; the two limits of section 6 of the spec, in its words; that a thread does not start when the store is down.
- [ ] **Step 3: The runner page.** Runners report `threadVariables`. Upgrade the API first, then the runners; until its runner is upgraded, an Ask or Full thread with a variable in scope waits. Thread commands no longer inherit the runner's forge variables, listed by name; use a koda secret or the forge CLI's own login instead.
- [ ] **Step 4: `docs/architecture.md`:** two sentences where job variables are described.
- [ ] **Step 5: The changeset:** minor for `@nathapp/koda-api`, `@nathapp/koda-runner` and the web package, in the tone of the others, with the forge-variable change marked as something to check before upgrading.
- [ ] **Step 6: Run** the two locale specs and `test:tooling`. Expected: PASS.
- [ ] **Step 7: Commit** `docs: describe variables in threads`

---

## After the last task

- [ ] Full suites: API unit, integration and tooling; runner; web; type-check and lint in each.
- [ ] A session check without a model bill: the runner's real `ThreadSessionFactory` with scripted model replies. In an `ask` session a Bash command sees the variable, foreground and background, sandboxed or not; `GH_TOKEN` set on the host is gone; the same in `full`.
- [ ] A real Ask thread that prints the length of a dummy variable. It uses a model, so ask the owner first.
