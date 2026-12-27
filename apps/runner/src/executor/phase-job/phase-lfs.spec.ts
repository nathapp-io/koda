import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { git as sh, isolateGit } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit } from '../git';
import { addsLfsFiles } from './phase-lfs';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const LFS = '*.bin filter=lfs diff=lfs merge=lfs -text\n';

type Files = Record<string, string | null>;

async function commit(work: string, files: Files, message = 'c'): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) await rm(join(work, path));
    else {
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), content);
    }
  }
  await sh(work, 'add', '-A');
  await sh(work, 'commit', '-q', '--allow-empty', '-m', message);
  return sh(work, 'rev-parse', 'HEAD');
}

async function world(seed: Files = { '.gitattributes': LFS, 'old.bin': 'old\n' }) {
  const base = await tmp.make('phase-lfs');
  const work = join(base, 'work');
  await mkdir(work);
  await sh(work, 'init', '-q', '-b', 'main');
  const startSha = await commit(work, seed, 'seed');
  const judge = async (defaultSha = startSha) => {
    const mirrorDir = join(base, `mirror-${crypto.randomUUID()}`);
    await sh(base, 'clone', '-q', '--mirror', '--no-local', work, mirrorDir);
    return addsLfsFiles({ git: createGit(), mirrorDir, startSha, defaultSha, gatedSha: await sh(work, 'rev-parse', 'HEAD') });
  };
  return { base, work, startSha, judge };
}

describe('addsLfsFiles', () => {
  test.each<[string, Files]>([
    ['adds', { 'new.bin': 'x\n' }],
    ['changes', { 'old.bin': 'changed\n' }],
    ['adds, with the attribute in a folder', { 'deep/.gitattributes': '*.dat filter=lfs\n', 'deep/a.dat': 'x\n' }],
  ])('a phase that %s an LFS file', async (_label, files) => {
    const w = await world();
    await commit(w.work, files);
    expect(await w.judge()).toBe(true);
  });

  test('a file added and removed again is still in what would be pushed', async () => {
    const w = await world();
    await commit(w.work, { 'new.bin': 'x\n' });
    await commit(w.work, { 'new.bin': null });
    expect(await w.judge()).toBe(true);
  });

  test.each<[string, Files]>([
    ['another file', { 'a.ts': 'x\n' }],
    ['the removal of an LFS file', { 'old.bin': null }],
    ['nothing', {}],
  ])('not %s', async (_label, files) => {
    const w = await world();
    await commit(w.work, files);
    expect(await w.judge()).toBe(false);
  });

  test('not what a merge of the default branch brought, also when the agent committed the merge', async () => {
    const w = await world();
    await sh(w.work, 'checkout', '-q', '-b', 'default');
    const defaultSha = await commit(w.work, { 'theirs.bin': 'theirs\n' });
    await sh(w.work, 'checkout', '-q', 'main');
    await commit(w.work, { 'mine.ts': 'x\n' });
    await sh(w.work, 'merge', '-q', '--no-ff', '--no-edit', 'default');
    expect(await w.judge(defaultSha)).toBe(false);
  });

  test('a negative pattern, which git warns about, changes nothing', async () => {
    const w = await world({ '.gitattributes': `!x ident\n${LFS}` });
    await commit(w.work, { 'new.bin': 'x\n' });
    expect(await w.judge()).toBe(true);
  });
});
