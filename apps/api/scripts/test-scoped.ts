/**
 * Scoped Vitest run for nax (`quality.commands.testScoped` in .nax/mono/apps/api/config.json).
 *
 * Integration and e2e specs only run when `KODA_DB_TESTS=1` (otherwise they are
 * `describe.skip`, and `--passWithNoTests` turns that into a silent green). This
 * wrapper sets the flag when any targeted spec is DB-gated, so a story that writes
 * `test/integration/**` actually runs it. The flag makes the Vitest globalSetup push the
 * schema to the test Postgres (compose on 5433, else Testcontainers); with no database
 * the host run fails instead of skipping. With NAX_SANDBOXED=1, host-dependent suites
 * skip and globalSetup does not provision Postgres. Unit-only targets stay database-free.
 *
 * A target that is not an existing path (a filename filter, a renamed file) also
 * turns DB mode on: vitest may still match integration specs through it, and without
 * the flag they would skip silently. globalSetup only ever resets a local `*_test`
 * database (test/helpers/test-database-url.ts).
 *
 * Run it with `bun --no-env-file` (the `test:scoped` script does): Bun otherwise loads
 * the developer's `apps/api/.env` (NODE_ENV, secrets, DATABASE_URL) into this process
 * and vitest inherits it, so scoped runs would diverge from `bun run test`.
 *
 * Usage: bun --no-env-file scripts/test-scoped.ts <file|dir|pattern>...
 */

import { parse } from 'dotenv';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

// DB-gated specs live under test/integration or test/e2e, or are named *.integration /
// *.e2e specs. Anchored so a parent directory such as `koda-e2e-fix/` does not match.
const DB_GATED = [/(^|\/)test\/(integration|e2e)\//, /\.(integration|e2e)\.spec\.ts$/];
const SPEC_FILE = /\.spec\.ts$/;
const BASE_ARGS = ['--passWithNoTests'] as const;
const UNIT_ONLY_ARGS = ['--exclude', 'test/integration/**', '--exclude', 'test/e2e/**'] as const;

export interface ScopedRun {
  args: string[];
  env: Record<string, string>;
}

export function needsDatabase(specPaths: readonly string[]): boolean {
  return specPaths.some((specPath) => DB_GATED.some((pattern) => pattern.test(specPath.replace(/\\/g, '/'))));
}

function listSpecs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : listSpecs(full);
    return entry.isFile() && SPEC_FILE.test(entry.name) ? [full] : [];
  });
}

/** Directory targets become the spec files under them; anything else is kept as given. */
export function expandTargets(targets: readonly string[]): string[] {
  return targets.flatMap((target) =>
    fs.existsSync(target) && fs.statSync(target).isDirectory() ? listSpecs(target) : [target],
  );
}

export function hasUnresolvedTarget(targets: readonly string[]): boolean {
  return targets.some((target) => !target.startsWith('-') && !fs.existsSync(target));
}

export function buildScopedRun(
  targets: readonly string[],
  expanded: readonly string[],
  unresolved = false,
): ScopedRun {
  if (targets.length === 0) {
    return { args: ['vitest', 'run', ...BASE_ARGS, ...UNIT_ONLY_ARGS], env: {} };
  }
  return {
    args: ['vitest', 'run', ...targets, ...BASE_ARGS],
    env: unresolved || needsDatabase(expanded) ? { KODA_DB_TESTS: '1' } : {},
  };
}

// The named nax host command shares Compose across worktrees. Keep ordinary
// developer runs free to fall back to Testcontainers.
export function naxDatabaseEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const url = env.KODA_TEST_DATABASE_URL || parse(fs.readFileSync(path.join(__dirname, '../.env.test'))).DATABASE_URL;
  if (!url) throw new Error('Set KODA_TEST_DATABASE_URL on the nax host or restore apps/api/.env.test');
  return { KODA_TEST_DATABASE_URL: url, KODA_DB_RUN_LOCK: 'on' };
}

function main(): void {
  const nax = process.argv[2] === '--nax';
  const targets = process.argv.slice(nax ? 3 : 2);
  const run = buildScopedRun(targets, expandTargets(targets), hasUnresolvedTarget(targets));
  if (run.env.KODA_DB_TESTS) {
    if (nax) Object.assign(run.env, naxDatabaseEnv(process.env));
    process.stderr.write('test-scoped: DB-gated or unresolved targets, running with KODA_DB_TESTS=1\n');
  }
  const result = spawnSync('bunx', run.args, {
    stdio: 'inherit',
    env: { ...process.env, ...run.env },
  });
  if (result.error) {
    process.stderr.write(`test-scoped: failed to start vitest: ${result.error.message}\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

if (require.main === module) {
  main();
}
