import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Git } from '../../src/executor/git';
import { pruneAndGcClones } from '../../src/thread/clone-gc';
import { measureDiskUsage } from '../../src/thread/runner-disk-usage';
import { git as sh, isolateGit } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

describe('the clones of PHASE jobs and housekeeping', () => {
  test('clone gc leaves them alone and the disk report counts them', async () => {
    const workspaceRoot = await tmp.make('phase-housekeeping');
    const clone = join(workspaceRoot, '.phase', 'cjob1');
    await mkdir(clone, { recursive: true });
    await sh(clone, 'init', '-q');
    const before = (await measureDiskUsage(workspaceRoot, join(workspaceRoot, '.phase'))).workspaceBytes;
    await writeFile(join(clone, 'big'), 'x'.repeat(10_000));
    expect((await measureDiskUsage(workspaceRoot, workspaceRoot)).workspaceBytes).toBeGreaterThanOrEqual(before + 10_000);
    const ran: string[] = [];
    const git: Pick<Git, 'run'> = { run: async (args, options) => { ran.push(`${args[0]} ${options.cwd}`); return { code: 0, stdout: '', stderr: '' }; } };
    await pruneAndGcClones({ git, workspaceRoot, mutex: { acquire: async () => () => undefined, isLocked: () => false }, clones: [], jobHoldsRepo: () => false, log: { warn: () => undefined } });
    expect(ran).toEqual([]);
  });
});
