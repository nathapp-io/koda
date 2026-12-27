import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { phaseCloneDir, removePhaseClone, sweepPhaseClones, type RemovalFs } from './phase-clone';

const tmp = makeTempDirs();
const closed: string[] = [];
afterAll(async () => {
  // The folders a test closed hold files, which the cleanup could not remove.
  for (const dir of closed) await chmod(dir, 0o700);
  await tmp.cleanup();
});

const mode = async (path: string) => (await stat(path)).mode & 0o777;

async function world() {
  const base = await tmp.make('phase-clone');
  const workspaceRoot = join(base, 'ws');
  const trashDir = join(base, 'mirrors', '.trash');
  const dir = phaseCloneDir(workspaceRoot, 'cjob1');
  const outside = join(base, 'outside');
  await mkdir(join(dir, 'cache', 'mod'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'keep'), 'k');
  await chmod(outside, 0o500);
  closed.push(outside);
  await writeFile(join(dir, 'cache', 'mod', 'f'), 'x');
  await symlink(outside, join(dir, 'link'));
  await symlink(outside, join(dir, 'cache', 'link'));
  const warnings: string[] = [];
  return { base, workspaceRoot, trashDir, dir, outside, warnings, warn: (message: string) => { warnings.push(message); } };
}
const readOnly = async (dir: string) => {
  await chmod(join(dir, 'cache', 'mod'), 0o500);
  await chmod(join(dir, 'cache'), 0o500);
};
const emptied = async (w: Awaited<ReturnType<typeof world>>) => {
  expect(existsSync(w.dir)).toBe(false);
  expect(await readdir(w.trashDir)).toEqual([]);
  expect(await mode(w.outside)).toBe(0o500);
  expect(await readdir(w.outside)).toEqual(['keep']);
  expect(w.warnings).toEqual([]);
};

describe('removePhaseClone', () => {
  test('moves the clone out of the workspace before the first chmod, and follows no link', async () => {
    const w = await world();
    await readOnly(w.dir);
    const seen: boolean[] = [];
    const fs: RemovalFs = { rename, chmod: async (path, bits) => { seen.push(existsSync(w.dir)); await chmod(path, bits); } };
    await removePhaseClone(w.workspaceRoot, 'cjob1', w.trashDir, w.warn, fs);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(true);
    await emptied(w);
  });

  test('removes a clone whose own folder was made read-only', async () => {
    const w = await world();
    await readOnly(w.dir);
    await chmod(w.dir, 0o500);
    await removePhaseClone(w.workspaceRoot, 'cjob1', w.trashDir, w.warn);
    await emptied(w);
  });

  test('when the clone cannot be moved, no chmod: a plain removal, and a warning when that fails', async () => {
    const w = await world();
    await readOnly(w.dir);
    const changed: string[] = [];
    const fs: RemovalFs = {
      rename: async () => { throw Object.assign(new Error('other volume'), { code: 'EXDEV' }); },
      chmod: async (path) => { changed.push(path); },
    };
    await removePhaseClone(w.workspaceRoot, 'cjob1', w.trashDir, w.warn, fs);
    expect(changed).toEqual([]);
    expect(w.warnings.join(' ')).toContain('could not be removed');
    expect(await mode(w.outside)).toBe(0o500);
    await chmod(join(w.dir, 'cache'), 0o700);
    await chmod(join(w.dir, 'cache', 'mod'), 0o700);
  });

  test('the sweep also empties the folder of clones that were moved and not removed', async () => {
    const w = await world();
    const left = join(w.trashDir, 'held', 'cjob0');
    await mkdir(join(left, 'deep'), { recursive: true });
    await symlink(w.outside, join(left, 'deep', 'link'));
    await chmod(join(left, 'deep'), 0o500);
    await sweepPhaseClones(w.workspaceRoot, new Set(['cjob1']), w.trashDir, w.warn);
    expect(await readdir(w.trashDir)).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await mode(w.outside)).toBe(0o500);
    expect(w.warnings).toEqual([]);
  });
});
