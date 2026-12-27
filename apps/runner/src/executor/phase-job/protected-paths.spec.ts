import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { git as sh, isolateGit } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit } from '../git';
import { protectedDiff, protectedPathViolations } from './protected-paths';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const PATTERNS = ['.github/workflows/**', '.nax/config.json', '.nax/mono/**/config.json'];
const CI = '.github/workflows/ci.yml';

async function put(repo: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}
async function commit(repo: string, path: string, content: string): Promise<void> {
  await put(repo, path, content);
  await sh(repo, 'add', '-A');
  await sh(repo, 'commit', '-q', '-m', `edit ${path}`);
}

/** `main` with a workflow and a source file, and `mission/demo` checked out from it. */
async function world() {
  const repo = await tmp.make('protected');
  await sh(repo, 'init', '-q', '-b', 'main');
  await put(repo, CI, 'on: push\n');
  await put(repo, 'src/a.ts', 'a\n');
  await sh(repo, 'add', '-A');
  await sh(repo, 'commit', '-q', '-m', 'seed');
  await sh(repo, 'checkout', '-q', '-b', 'mission/demo');
  const startSha = await sh(repo, 'rev-parse', 'HEAD');
  const check = (defaultSha = startSha, start = startSha) =>
    protectedPathViolations({ git: createGit(), repoDir: repo, startSha: start, defaultSha, patterns: PATTERNS });
  return { repo, startSha, check };
}

describe('protectedPathViolations', () => {
  test('nothing protected changed', async () => {
    const w = await world();
    await commit(w.repo, 'src/a.ts', 'b\n');
    expect(await w.check()).toEqual([]);
  });

  test('an edited workflow file', async () => {
    const w = await world();
    await commit(w.repo, CI, 'on: never\n');
    expect(await w.check()).toEqual([CI]);
  });

  test('a deleted one and a new one', async () => {
    const w = await world();
    await rm(join(w.repo, CI));
    await commit(w.repo, '.nax/mono/apps/api/config.json', '{}');
    expect(await w.check()).toEqual([CI, '.nax/mono/apps/api/config.json']);
  });

  test('a file renamed away shows as deleted', async () => {
    const w = await world();
    await rename(join(w.repo, CI), join(w.repo, 'ci.yml'));
    await sh(w.repo, 'add', '-A');
    await sh(w.repo, 'commit', '-q', '-m', 'move');
    expect(await w.check()).toEqual([CI]);
  });

  test('uncommitted changes count like committed ones, and the index is left alone', async () => {
    const w = await world();
    await put(w.repo, CI, 'on: never\n');
    await put(w.repo, '.nax/config.json', '{}');
    const before = await sh(w.repo, 'status', '--porcelain');
    expect(await w.check()).toEqual([CI, '.nax/config.json']);
    expect(await sh(w.repo, 'status', '--porcelain')).toBe(before);
  });

  test('an edit that came with the default branch merge is none', async () => {
    const w = await world();
    await sh(w.repo, 'checkout', '-q', 'main');
    await commit(w.repo, CI, 'on: pull_request\n');
    const defaultSha = await sh(w.repo, 'rev-parse', 'HEAD');
    await sh(w.repo, 'checkout', '-q', 'mission/demo');
    await sh(w.repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'main');
    expect(await w.check(defaultSha)).toEqual([]);
  });

  test('a conflict resolved to the default branch version is none, any other resolution is one', async () => {
    const w = await world();
    await commit(w.repo, CI, 'on: mission\n');
    const startSha = await sh(w.repo, 'rev-parse', 'HEAD');
    await sh(w.repo, 'checkout', '-q', 'main');
    await commit(w.repo, CI, 'on: pull_request\n');
    const defaultSha = await sh(w.repo, 'rev-parse', 'HEAD');
    await sh(w.repo, 'checkout', '-q', 'mission/demo');
    await sh(w.repo, 'merge', '-q', 'main').catch(() => undefined);
    await commit(w.repo, CI, 'on: pull_request\n');
    expect(await w.check(defaultSha, startSha)).toEqual([]);
    await commit(w.repo, CI, 'on: both\n');
    expect(await w.check(defaultSha, startSha)).toEqual([CI]);
  });

  test('a replace ref does not hide a change', async () => {
    const w = await world();
    await commit(w.repo, CI, 'on: never\n');
    await sh(w.repo, 'replace', w.startSha, 'HEAD');
    expect(await w.check()).toEqual([CI]);
  });

  test('no patterns protect nothing', async () => {
    const w = await world();
    await commit(w.repo, CI, 'on: never\n');
    expect(await protectedPathViolations({ git: createGit(), repoDir: w.repo, startSha: w.startSha, defaultSha: w.startSha, patterns: [] })).toEqual([]);
  });

  test('the diff holds the violating paths only and is cut to the byte limit', async () => {
    const w = await world();
    await commit(w.repo, 'src/a.ts', 'changed source\n');
    await commit(w.repo, CI, `${'é'.repeat(20_000)}\n`);
    const diff = await protectedDiff({ git: createGit(), repoDir: w.repo, startSha: w.startSha, paths: [CI] });
    expect(diff).toContain(`a/${CI}`);
    expect(diff).not.toContain('changed source');
    expect(diff).not.toContain('�');
    expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(16_384);
    expect(await readFile(join(w.repo, 'src/a.ts'), 'utf8')).toBe('changed source\n');
  });
});
