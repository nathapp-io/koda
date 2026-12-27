import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { assignFor } from '../../../test/helpers/assign';
import { isolateGit, makeOrigin, pushCommit } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit, type Git, type GitOptions } from '../git';
import { preparePhaseWork } from './phase-start';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

describe('the network calls of a phase preparation', () => {
  test('run each in a process group of its own: fetches, and a checkout or merge that may fetch', async () => {
    const base = await tmp.make('phase-network');
    const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x\n' }, branches: [{ name: 'mission/demo', files: { 'a.txt': 'a\n' } }] });
    await pushCommit(base, origin.url, 'main', 'b.txt', 'b\n');
    const calls: { args: readonly string[]; options: GitOptions }[] = [];
    const real = createGit();
    const git: Git = {
      run: (args, options) => { calls.push({ args, options }); return real.run(args, options); },
      ok: (args, options) => { calls.push({ args, options }); return real.ok(args, options); },
    };
    const jobDir = join(base, 'job');
    await mkdir(jobDir);
    const assign = assignFor('PHASE', {
      repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
      phase: { branch: 'mission/demo', missionName: 'demo', number: 2, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: [] },
    });
    const result = await preparePhaseWork({
      git, assign, workspaceRoot: join(base, 'ws'), mirrorDir: join(base, 'mirrors', 'm'), jobDir, allowLocalCloneUrls: true, credentialHelper: null, warn: () => undefined,
    });
    expect(result).toEqual({ ok: true, branch: 'mission/demo' });
    // Not the transfer of the clone's commit into the mirror, which is between two folders of this machine.
    const network = calls.filter(({ args }) => args.some((arg) => ['ls-remote', 'fetch', 'checkout', 'merge'].includes(arg))
      && !args.some((arg) => arg.endsWith(join('.phase', assign.jobId))));
    expect(network.length).toBeGreaterThanOrEqual(5);
    expect(network.filter(({ options }) => options.processGroup !== true).map(({ args }) => args.join(' '))).toEqual([]);
  });
});
