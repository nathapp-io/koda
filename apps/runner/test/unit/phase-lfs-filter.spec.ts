import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGit } from '../../src/executor/git';
import { preparePhaseWork } from '../../src/executor/phase-job/phase-start';
import { assignFor } from '../helpers/assign';
import { isolateGit, makeOrigin, pushCommit } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
const PASSWORD = 'stand-in-word';
let savedGlobal: string | undefined;

beforeAll(async () => {
  isolateGit();
  savedGlobal = process.env['GIT_CONFIG_GLOBAL'];
});
afterAll(async () => {
  process.env['GIT_CONFIG_GLOBAL'] = savedGlobal;
  await tmp.cleanup();
});

/** As git-lfs does: the smudge of a private repository asks git for the password of its server. */
async function needPassword(base: string): Promise<void> {
  const smudge = join(base, 'smudge.sh');
  await writeFile(smudge, `#!/bin/sh
answer=$(printf 'protocol=https\\nhost=lfs.koda.test\\n\\n' | git credential fill 2>/dev/null)
case "$answer" in *password=${PASSWORD}*) cat ;; *) exit 1 ;; esac
`);
  await chmod(smudge, 0o755);
  const config = join(base, 'gitconfig');
  await writeFile(config, `[filter "stand"]\n\tsmudge = ${smudge}\n\tclean = cat\n\trequired = true\n`);
  process.env['GIT_CONFIG_GLOBAL'] = config;
}

describe('a phase of a repository whose checkout needs the job credentials', () => {
  test('checks out the mission branch and merges the default branch', async () => {
    const base = await tmp.make('phase-filter');
    const origin = await makeOrigin(base, 'origin', {
      files: { '.gitattributes': '*.bin filter=stand\n', 'a.bin': 'a\n' },
      branches: [{ name: 'mission/demo', files: { 'phase-1.txt': '1\n' } }],
    });
    await pushCommit(base, origin.url, 'main', 'b.bin', 'b\n');
    await needPassword(base);
    const workspaceRoot = join(base, 'ws');
    const jobDir = join(base, 'job');
    await mkdir(jobDir, { recursive: true });
    const assign = assignFor('PHASE', {
      repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
      phase: { branch: 'mission/demo', missionName: 'demo', number: 2, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: [] },
    });
    const result = await preparePhaseWork({
      git: createGit(), assign, workspaceRoot, mirrorDir: join(base, 'mirrors', 'm'), jobDir, allowLocalCloneUrls: true,
      credentialHelper: `!f() { echo username=u; echo password=${PASSWORD}; }; f`, warn: () => undefined,
    });
    expect(result).toEqual({ ok: true, branch: 'mission/demo' });
    expect(await readFile(join(workspaceRoot, '.phase', assign.jobId, 'b.bin'), 'utf8')).toBe('b\n');
  });
});
