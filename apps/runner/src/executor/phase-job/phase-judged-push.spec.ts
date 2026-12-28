import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assignFor } from '../../../test/helpers/assign';
import { git as sh, isolateGit, makeOrigin, pushCommit } from '../../../test/helpers/git-fixture';
import { endProcessesNaming, startStalledServer } from '../../../test/helpers/stalled-server';
import { makeTempDirs } from '../../../test/helpers/tmp';
import type { CredentialProvider } from '../../credentials/broker';
import { Journal } from '../../journal/journal';
import { createMemoryLogger } from '../../logger';
import { createGit } from '../git';
import { pushJudgedPhase, type JudgedPushInput } from './phase-push';
import { writePhaseState } from './phase-state';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const BRANCH = 'mission/demo';
const CI = '.github/workflows/ci.yml';
const ATTEMPTED = 'push-attempted';

async function world(options: { changed?: string; pushToken?: CredentialProvider['pushToken'] | 'none' } = {}) {
  const base = await tmp.make('phase-judged');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x\n', [CI]: 'on: push\n' } });
  const work = join(base, 'work');
  await sh(base, 'clone', '-q', origin.url, work);
  const startSha = await sh(work, 'rev-parse', 'HEAD');
  await writeFile(join(work, options.changed ?? 'new.ts'), 'x\n');
  await sh(work, 'add', '-A');
  await sh(work, 'commit', '-q', '-m', 'phase');
  const gatedSha = await sh(work, 'rev-parse', 'HEAD');
  const mirrorDir = join(base, 'mirror');
  await sh(base, 'clone', '-q', '--bare', '--no-local', work, mirrorDir);
  await sh(mirrorDir, 'update-ref', 'refs/koda/gated', gatedSha);
  const jobDir = join(base, 'job');
  await mkdir(jobDir);
  const state = { startSha, defaultSha: startSha, mergeConflict: false, gitConfig: '', gitAttributes: null, gitWorktreeConfig: null, gatedSha };
  await writePhaseState(jobDir, state);
  const assign = assignFor('PHASE', {
    repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    phase: { branch: BRANCH, missionName: 'demo', number: 1, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: ['.github/workflows/**'] },
  });
  const job = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir }).row;
  const calls: string[] = [];
  const pushToken = options.pushToken ?? (async () => ({ ok: true as const, helper: null }));
  const credentials: CredentialProvider = {
    acquire: async () => { calls.push('acquire'); return { ok: true, credentials: { helper: null, binDir: null } }; },
    release: async () => { calls.push('release'); },
    ...(pushToken === 'none' ? {} : { pushToken: async (row, isCancelled) => { calls.push('pushToken'); return pushToken(row, isCancelled); } }),
  };
  const input: JudgedPushInput = {
    git: createGit(), credentials, log: createMemoryLogger(), job, jobDir, mirrorDir, allowLocalCloneUrls: true, sleep: async () => undefined,
  };
  const head = () => sh(origin.dir, 'rev-parse', '-q', '--verify', `refs/heads/${BRANCH}`).catch(() => null);
  /** A daemon that pushed, or began to, before this one. */
  const attempted = () => writeFile(join(jobDir, ATTEMPTED), '');
  const pushedBefore = async () => {
    await sh(work, 'push', '-q', origin.url, `${gatedSha}:refs/heads/${BRANCH}`);
    await attempted();
  };
  return { base, origin, work, jobDir, mirrorDir, state, startSha, gatedSha, calls, input, head, attempted, pushedBefore };
}
const judgedOf = (w: Awaited<ReturnType<typeof world>>) => ({ startSha: w.startSha, defaultSha: w.startSha, gatedSha: w.gatedSha });

describe('pushJudgedPhase and what was judged', () => {
  test('pushes what the daemon judged, and drops the token', async () => {
    const w = await world();
    expect(await pushJudgedPhase({ ...w.input, judged: judgedOf(w) })).toEqual({ kind: 'pushed', sha: w.gatedSha });
    expect(w.calls).toEqual(['pushToken', 'release']);
  });

  test.each(['startSha', 'defaultSha', 'gatedSha'] as const)('a state file whose %s was changed since pushes nothing and asks no token', async (field) => {
    const w = await world();
    await writePhaseState(w.jobDir, { ...w.state, [field]: 'f'.repeat(40) });
    expect(await pushJudgedPhase({ ...w.input, judged: judgedOf(w) })).toEqual({ kind: 'failed', reason: 'push: commit changed' });
    expect(w.calls).toEqual([]);
    expect(await w.head()).toBeNull();
  });

  test('the protected paths are compared once more, also after a restart', async () => {
    const w = await world({ changed: CI });
    expect(await pushJudgedPhase(w.input)).toEqual({ kind: 'failed', reason: 'push: protected paths changed' });
    expect(w.calls).toEqual([]);
    expect(await w.head()).toBeNull();
  });

  test('a broker that cannot ask for a push token fails the phase', async () => {
    const w = await world({ pushToken: 'none' });
    expect(await pushJudgedPhase(w.input)).toEqual({ kind: 'failed', reason: 'push: no push token' });
    expect(await w.head()).toBeNull();
  });
});

describe('pushJudgedPhase asks the remote what it holds', () => {
  test('a push refused although a person pushed on top of the commit counts as pushed', async () => {
    const w = await world();
    await w.pushedBefore();
    await pushCommit(w.base, w.origin.url, BRANCH, 'theirs.txt', 't\n');
    expect(await pushJudgedPhase(w.input)).toEqual({ kind: 'none', sha: w.gatedSha });
  });

  test('a push that could not be confirmed counts when the remote head is the commit', async () => {
    const w = await world();
    // The remote takes the push and then stops answering: the ref is already moved when the time limit ends the push.
    const hook = join(w.origin.dir, 'hooks', 'post-receive');
    await mkdir(join(w.origin.dir, 'hooks'), { recursive: true });
    await writeFile(hook, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    expect(await pushJudgedPhase({ ...w.input, timeoutMs: 2_000 })).toEqual({ kind: 'none', sha: w.gatedSha });
  }, 30_000);

  test.each<[string, NonNullable<CredentialProvider['pushToken']>]>([
    ['a refused token', async () => ({ ok: false, reason: 'git token: job_cancelled' })],
    ['a token that did not come', async () => ({ ok: false, reason: 'git token: timeout' })],
  ])('after %s, with a read token only', async (_label, pushToken) => {
    const w = await world({ pushToken });
    await w.pushedBefore();
    expect(await pushJudgedPhase(w.input)).toEqual({ kind: 'none', sha: w.gatedSha });
    expect(w.calls).toEqual(['pushToken', 'release', 'release', 'acquire', 'release']);
  });

  test('after a cancel, without asking for a push token', async () => {
    const w = await world();
    await w.pushedBefore();
    expect(await pushJudgedPhase({ ...w.input, isCancelled: () => true })).toEqual({ kind: 'none', sha: w.gatedSha });
    expect(w.calls).toEqual(['release', 'acquire', 'release']);
  });

  test('a cancel with no push ever begun asks nothing and is CANCELLED', async () => {
    const w = await world();
    expect(await pushJudgedPhase({ ...w.input, isCancelled: () => true })).toEqual({ kind: 'cancelled' });
    expect(w.calls).toEqual([]);
  });

  test('a cancel after a push that did not arrive is CANCELLED', async () => {
    const w = await world();
    await w.attempted();
    expect(await pushJudgedPhase({ ...w.input, isCancelled: () => true })).toEqual({ kind: 'cancelled' });
  });

  test('a halt ends the question to a server that does not answer', async () => {
    const w = await world();
    await w.attempted();
    const server = startStalledServer();
    const assign = { ...w.input.job.assign, repo: { ...w.input.job.assign.repo, cloneUrl: server.url } };
    const startedAt = Date.now();
    try {
      const push = pushJudgedPhase({ ...w.input, job: { ...w.input.job, assign }, isCancelled: () => true, isHalted: () => Date.now() - startedAt > 600 });
      expect(await Promise.race([push, Bun.sleep(8_000).then(() => 'hung')])).not.toBe('hung');
    } finally {
      endProcessesNaming(server.url);
      server.stop();
    }
  }, 30_000);

  test('a commit the remote does not hold stays refused', async () => {
    const w = await world();
    await pushCommit(w.base, w.origin.url, BRANCH, 'theirs.txt', 't\n');
    expect(await pushJudgedPhase(w.input)).toEqual({ kind: 'failed', reason: 'push: diverged' });
  });
});
