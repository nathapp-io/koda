import { FILES_PER_DB_WORKER, sharedDbBatchSize } from './vitest-db-projects';

/**
 * Vitest cuts the shared DB batches from the whole file list, then `--shard=i/n` keeps a hash-ordered 1/n of
 * every batch. A batch of FILES_PER_DB_WORKER files therefore left each shard's worker ~FILES_PER_DB_WORKER/n
 * files, and n times the app reloads. The batch scales with the shard count so a worker keeps its bound.
 */
describe('sharedDbBatchSize', () => {
  it('keeps the per-worker bound on an unsharded run', () => {
    expect(sharedDbBatchSize(['node', 'vitest', 'run', 'test/integration'])).toBe(FILES_PER_DB_WORKER);
  });

  it.each([
    [['--shard=2/4'], 4],
    [['--shard', '1/4'], 4],
    [['--shard=3/6'], 6],
    [['--shard=1/1'], 1],
  ])('scales by the shard count in %j', (args, shards) => {
    expect(sharedDbBatchSize(['node', 'vitest', 'run', ...args])).toBe(FILES_PER_DB_WORKER * shards);
  });

  it.each([[['--shard=x/4']], [['--shard=2/0']], [['--shard']], [['--shard=2']]])('falls back to the bound for %j', (args) => {
    expect(sharedDbBatchSize(['node', 'vitest', 'run', ...args])).toBe(FILES_PER_DB_WORKER);
  });

  it('is 25 files per worker, the bound #433 measured', () => {
    expect(FILES_PER_DB_WORKER).toBe(25);
  });
});
