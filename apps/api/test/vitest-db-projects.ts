import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// DB specs that replace modules need a fresh module graph per file; every other
// DB spec can share one, which skips re-importing the Nest app for each file.
// Matches `vi.mock(`, `vi.mock<T>(`, a call split across lines (`vi\n  .mock(`) and doUnmock: any of them
// replaces or restores a module for the whole module cache, so the spec needs a module graph of its own.
export const MODULE_MOCKING = /\bvi\s*\.\s*(mock|doMock|unmock|doUnmock|resetModules)\s*[<(]/;
const DB_DIRS = ['test/integration', 'test/e2e'];

/**
 * Files one DB worker runs on a shared module cache before a fresh worker replaces it (#433): one cache for the
 * whole DB tier exhausted a ~4 GB heap; batches of 25 peaked at ~1.7 GiB worker RSS.
 */
export const FILES_PER_DB_WORKER = 25;

/**
 * The shared DB batch size for this run. Vitest cuts the batches from the whole file list and `--shard=i/n` then
 * keeps a hash-ordered 1/n of each, so a batch of FILES_PER_DB_WORKER left a shard's worker about 25/n files and
 * n times the app reloads (CI's 4 shards: ~6 files per worker, ~23 reloads per shard). Scaling the batch by n
 * keeps each worker near FILES_PER_DB_WORKER files in every mode.
 */
export function sharedDbBatchSize(argv: readonly string[]): number {
  const index = argv.findIndex((arg) => arg === '--shard' || arg.startsWith('--shard='));
  const value = index < 0 ? undefined : argv[index].startsWith('--shard=') ? argv[index].slice('--shard='.length) : argv[index + 1];
  const shards = /^[1-9]\d*\/([1-9]\d*)$/.exec(value ?? '')?.[1];
  return FILES_PER_DB_WORKER * (shards === undefined ? 1 : Number(shards));
}

/** DB spec files (repo-relative) that do not mock modules, so they can share a module cache. */
export function findSharedDbSpecs(root: string): string[] {
  return DB_DIRS.flatMap((dir) =>
    (readdirSync(join(root, dir), { recursive: true }) as string[])
      .filter((file) => file.endsWith('.spec.ts'))
      .map((file) => `${dir}/${file.replace(/\\/g, '/')}`)
      .filter((file) => !MODULE_MOCKING.test(readFileSync(join(root, file), 'utf8'))),
  );
}

/**
 * A unit spec that needs a fresh module graph for a reason no `vi.mock` call shows (it patches a module's export
 * before the code under test caches it, say) says so on a line of its own: `// @vitest-isolate: <reason>`.
 */
export const ISOLATE_MARKER = /^[ \t]*\/\/[ \t]*@vitest-isolate:[ \t]*\S/m;

/** Where unit specs live; DB specs (integration, e2e) and repo tooling specs are selected elsewhere. */
const UNIT_DIRS = ['src', 'test'];
const NOT_UNIT = /^test\/(integration|e2e|unit\/tooling)\//;

/**
 * Unit spec files (repo-relative) that replace modules: they need a fresh module graph per file, so they run in
 * the isolated unit project. Every other unit spec shares one module cache per worker, which skips re-importing
 * Nest and the generated Prisma client for each of ~1000 files.
 */
export function findModuleMockingUnitSpecs(root: string): string[] {
  return UNIT_DIRS.flatMap((dir) =>
    (readdirSync(join(root, dir), { recursive: true }) as string[])
      .filter((file) => file.endsWith('.spec.ts'))
      .map((file) => `${dir}/${file.replace(/\\/g, '/')}`)
      .filter((file) => !NOT_UNIT.test(file))
      .filter((file) => {
        const source = readFileSync(join(root, file), 'utf8');
        return MODULE_MOCKING.test(source) || ISOLATE_MARKER.test(source);
      }),
  );
}

