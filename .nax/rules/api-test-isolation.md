---
description: "Writing apps/api specs that pass alone, in parallel and shuffled: per-file temp dirs, port 0, restoring process.env, resetting mocks, closing Nest apps in shared-cache DB specs"
paths:
  - "apps/api/*"
appliesTo:
  - "**/*.spec.ts"
  - "**/*.test.ts"
  - "**/test/**"
  - "**/test-helpers/**"
  - "**/test-setup.ts"
priority: 70
---

# API Test Isolation — apps/api

Unit spec files run in parallel worker processes (`fileParallelism` in `vitest.config.ts`), and any
test may run in any order. A spec must pass alone, alongside every other file, and shuffled.
DB-backed runs (`KODA_DB_TESTS=1`) stay serial because they share one Postgres schema; do not rely
on that for unit specs.

## Unit specs share a module cache
- `bun run test` runs two Vitest projects. `unit-shared` (`isolate: false`) loads modules once per worker and
  runs many files on them; `unit-isolated` gives a fresh module graph per file to every spec that calls
  `vi.mock`, `vi.doMock`, `vi.unmock` or `vi.resetModules` (detected in `test/vitest-db-projects.ts`)
- So module-level state outlives the file in `unit-shared` too: restore spies and timers you change, close every
  Nest app or `TestingModule` you create, and do not mutate exported singletons or config objects.
  `test-setup.ts` puts every file back on real timers, but call `vi.useRealTimers()` yourself after fake ones
- A spec that needs a fresh module graph for a reason no `vi.mock` call shows (it patches a module's export before
  the code under test caches it) says so on a line of its own: `// @vitest-isolate: <reason>`. The detector moves it
  to `unit-isolated`
- A stub shared from a helper (`GlobalStubsModule` and the like) gives its default through the `vi.fn` implementation
  (`vi.fn(async () => [])`), never `vi.fn().mockResolvedValue([])`: an earlier file's `vi.resetAllMocks()` keeps
  the first and wipes the second, and the next spec then reads `undefined`
- Repo tooling specs (`test/unit/tooling/**`: deploy, backup, rollback and release scripts, CI config) are the
  `tooling` project. `bun run test` does not run them; `bun run test:tooling` and the CI `tooling` job do

## Filesystem
- Never write to a fixed path (`./lancedb`, `./tmp`, `os.tmpdir() + '/name'`, a dir under `src/` or `test/`).
  Two files writing the same path collide and leave artifacts in the repo
- Create a per-file dir and remove it:

```typescript
// Correct
const root = mkdtempSync(join(tmpdir(), 'koda-<feature>-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Wrong: shared by every worker, and left behind after the run
const ragConfig = { lancedbPath: './lancedb', inMemoryOnly: false };
```

- Mocking the LanceDB connection does not stop `LanceTableManager` from creating `lancedbPath`.
  Use `inMemoryOnly: true` or a `mkdtempSync` dir
- Do not read data written by an earlier `it(...)`. Each test writes what it reads

## Ports
- Test servers listen on port 0 and read the bound port from `server.address()`. Never a fixed number
- `bootHttpApp` binds once to `127.0.0.1` and owns the listener until `app.close()`. Reuse its server for Supertest and streaming clients; do not call `listen()` again. An unbound server makes Supertest open/close a listener per request, which can expose requests to host proxy interception. Pass `listen: false` only for Fastify injection-only suites that require no listening socket

## Environment variables
- Restore every `process.env` change. A delete counts: deleting a value loaded from `.env.test`
  leaks into the rest of the file
- Use `restoreEnvAfterEach()` from `src/common/test-helpers/restore-env.ts` at `describe` scope,
  or `vi.stubEnv(...)` with `vi.unstubAllEnvs()` in `afterEach`, or save and restore in `finally`

## Mocks
- Mocks declared at `describe` or module scope keep implementations and queued `mockResolvedValueOnce`
  values across tests. If a test overrides one (`mockResolvedValue`, `mockImplementation`,
  `mockRejectedValue`), reset it in `beforeEach` (`mockReset()`, then re-apply the default)
- `test-setup.ts` spies on `Logger.prototype` globally. Call `spy.mockClear()` before asserting on
  `calls[0]` of a logger spy

## DB specs share a module cache
- In DB mode (`KODA_DB_TESTS=1`), integration and e2e specs run in `db-shared-*` Vitest projects
  with `isolate: false`: modules load once per batch, then a fresh worker starts. A batch is 25 files, times the
  `--shard` count (a shard keeps 1/n of every batch, so each worker still runs ~25 files).
  Batches stay serial and share one root-owned database setup/teardown. A spec that calls
  `vi.mock`, `vi.doMock`, `vi.unmock` or `vi.resetModules` is detected and moved to `db-isolated`
  automatically (`test/vitest-db-projects.ts`)
- So module-level state in a DB spec, or in code it imports, outlives the file: close every Nest app
  and Prisma client in `afterAll`, restore spies, and do not mutate exported singletons or config objects
- To check a DB spec for leaks between files, shuffle files only. `--sequence.shuffle` also reorders
  tests inside a file and breaks intentionally sequential lifecycle specs such as `endpoint.e2e.spec.ts`:

```bash
cd apps/api && KODA_DB_TESTS=1 bunx vitest run test/integration test/e2e --sequence.shuffle.files --sequence.seed=42
```

## Verification
Run a story's unit specs shuffled before declaring them done; a failure only under shuffle is an
order dependency to fix, not flakiness to retry:

```bash
cd apps/api && bunx vitest run --exclude "test/integration/**" --exclude "test/e2e/**" --sequence.shuffle --sequence.seed=23
```
