import swc from 'unplugin-swc';
import { defineConfig, type TestProjectConfiguration } from 'vitest/config';
import { findModuleMockingUnitSpecs, findSharedDbSpecs, sharedDbBatchSize } from './test/vitest-db-projects';
import { canRunDbTests } from './test/helpers/test-environment';
import { disableEnvProxy } from './test/helpers/no-env-proxy';

// The runner process — and every worker forked from it — must never see an environment HTTP proxy: the
// suites talk to an in-process server on loopback, and a proxy that intercepts that connection answers
// its own status (typically `407 Proxy Authentication Required`) and fails an unrelated assertion.
// Doing it here, at config load, covers the main process (`globalSetup`/`globalTeardown`, which reach the
// test Postgres) and the repository/env each worker inherits; `test-setup.ts` repeats the call per worker
// so a spec run through another config keeps the same guarantee.
disableEnvProxy();

// Nest DI reads `design:paramtypes`, which Vite's default transform does not emit,
// so specs are compiled with SWC (legacy decorators + decorator metadata).
const swcPlugin = swc.vite({
  module: { type: 'es6' },
  jsc: {
    target: 'es2022',
    parser: { syntax: 'typescript', decorators: true },
    transform: { legacyDecorator: true, decoratorMetadata: true },
  },
});

// The nax sandbox withholds host Postgres/Docker; use ordinary isolated workers there.
const DB_MODE = canRunDbTests();
const SPEC_GLOBS = ['src/**/*.spec.ts', 'test/**/*.spec.ts'];
const EXCLUDE = ['**/node_modules/**', '**/dist/**', '.nax/**'];

// Reuse the app graph within bounded groups: one cache for the entire DB tier
// lets a long-lived worker reach its heap limit. Each project gets a fresh worker,
// while files within it still avoid repeated imports. Module mocks stay isolated.
// The batch scales with --shard so each shard's worker still gets ~25 files.
const SHARED_DB_BATCH_SIZE = sharedDbBatchSize(process.argv);
const dbProjects = (): TestProjectConfiguration[] => {
  const shared = findSharedDbSpecs(__dirname).sort();
  const batches = Array.from({ length: Math.ceil(shared.length / SHARED_DB_BATCH_SIZE) }, (_, index) =>
    shared.slice(index * SHARED_DB_BATCH_SIZE, (index + 1) * SHARED_DB_BATCH_SIZE),
  );
  return [
    ...batches.map((include, index): TestProjectConfiguration => ({
      extends: true,
      test: {
        name: `db-shared-${index + 1}`, include, exclude: EXCLUDE, isolate: false,
        sequence: { groupOrder: index },
      },
    })),
    {
      extends: true,
      test: {
        name: 'db-isolated', include: SPEC_GLOBS, exclude: [...EXCLUDE, ...shared], isolate: true,
        sequence: { groupOrder: batches.length },
      },
    },
  ];
};

/** Repo tooling specs (deploy, backup, release scripts, CI config): run by `test:tooling` and their own CI job. */
const TOOLING = 'test/unit/tooling/**/*.spec.ts';

/**
 * Unit mode: specs that do not mock modules share one module cache per worker (`isolate: false`), the way the
 * `db-shared-*` projects do; specs that call `vi.mock` & co keep a fresh graph per file. The tooling specs run
 * real shell scripts and are most of the unit run's test time, so they are a project of their own that
 * `bun run test` does not select.
 */
const unitProjects = (): TestProjectConfiguration[] => {
  const mocking = findModuleMockingUnitSpecs(__dirname);
  // DB specs are excluded here, not by the scripts' --exclude flags: a project's own exclude wins over the CLI's.
  const notUnit = [...EXCLUDE, 'test/integration/**', 'test/e2e/**'];
  return [
    { extends: true, test: { name: 'unit-shared', include: SPEC_GLOBS, exclude: [...notUnit, TOOLING, ...mocking], isolate: false } },
    { extends: true, test: { name: 'unit-isolated', include: mocking, exclude: notUnit, isolate: true } },
    { extends: true, test: { name: 'tooling', include: [TOOLING], exclude: EXCLUDE, isolate: true } },
  ];
};

export default defineConfig({
  plugins: [swcPlugin],
  test: {
    globals: true,
    environment: 'node',
    // In DB mode each project sets its own include/exclude: `extends: true` concatenates
    // arrays, so root globs would leak into db-shared.
    ...(!DB_MODE && { projects: unitProjects() }),
    setupFiles: ['./test-setup.ts'],
    globalSetup: ['./test/vitest-global-setup.ts'],
    // Several pure specs pay a one-off cost far above their own assertions: bcrypt at the register cost
    // (12) in the register/invite/admin specs, the first ts-morph parse of the TypeScript compiler in
    // code-intel, `git worktree add` in the CI change-filter specs, and the mock-comment stress cases
    // that page through 45 comments with 31 large bodies each while every worker of this suite runs in
    // parallel. On a loaded machine (or in CI next to another job) those calls exceed a tight floor and
    // fail as "Test timed out" although the spec passes on its own. A per-file timeout would have to be
    // repeated per spec and still not cover a busy machine; this is the suite-wide floor (the mock-comment
    // cases need well past 30 s on a busy host). DB-mode specs keep their own explicit timeouts.
    testTimeout: 120_000,
    // Nest module-compilation hooks (`beforeEach` booting a whole module graph) have the same parallel-load
    // cost and Vitest's 10 s hook default is measured while every worker runs at once.
    hookTimeout: 60_000,
    // DB-backed runs share one Postgres schema, so they stay serial.
    fileParallelism: !DB_MODE,
    ...(DB_MODE && { projects: dbProjects() }),
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/generated/**', 'src/**/*.spec.ts'],
      reportsDirectory: './coverage',
    },
  },
});
