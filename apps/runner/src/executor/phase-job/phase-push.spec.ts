import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git as sh, isolateGit, makeOrigin, pushCommit } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit } from '../git';
import { pushPhase, type PhasePushInput } from './phase-push';
import { endProcessesNaming, startStalledServer } from '../../../test/helpers/stalled-server';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const BRANCH = 'mission/demo';

/** A remote, and a mirror of it holding `refs/koda/gated`, one commit on top of main. */
async function world() {
  const base = await tmp.make('phase-push');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x\n' } });
  const other = await makeOrigin(base, 'other', { files: { 'README.md': 'x\n' } });
  const work = join(base, 'work');
  await sh(base, 'clone', '-q', origin.url, work);
  await writeFile(join(work, 'new.ts'), 'x\n');
  await sh(work, 'add', '-A');
  await sh(work, 'commit', '-q', '-m', 'phase');
  const gatedSha = await sh(work, 'rev-parse', 'HEAD');
  const mirrorDir = join(base, 'mirror');
  await sh(base, 'clone', '-q', '--bare', '--no-local', work, mirrorDir);
  await sh(mirrorDir, 'update-ref', 'refs/koda/gated', gatedSha);
  const input: PhasePushInput = {
    git: createGit(), mirrorDir, gatedSha, branch: BRANCH, defaultBranch: 'main', cloneUrl: origin.url,
    credentialHelper: null, allowLocalCloneUrls: true, sleep: async () => undefined,
  };
  return { base, origin, other, work, mirrorDir, gatedSha, input };
}
const refs = (dir: string) => sh(dir, 'for-each-ref', '--format=%(refname) %(objectname)');

describe('pushPhase', () => {
  test('pushes exactly the gated commit to the mission branch of the assigned URL, and no other ref', async () => {
    const w = await world();
    await sh(w.mirrorDir, 'tag', 'v1', w.gatedSha);
    const main = await sh(w.origin.dir, 'rev-parse', 'main');
    expect(await pushPhase(w.input)).toEqual({ kind: 'pushed', sha: w.gatedSha });
    expect(await refs(w.origin.dir)).toBe(`refs/heads/main ${main}\nrefs/heads/${BRANCH} ${w.gatedSha}`);
  });

  test('a remote already at the commit counts as pushed', async () => {
    const w = await world();
    await pushPhase(w.input);
    expect(await pushPhase(w.input)).toEqual({ kind: 'none', sha: w.gatedSha });
  });

  test('settings in the mirror or the clone do not move the push', async () => {
    const w = await world();
    for (const dir of [w.work, w.mirrorDir]) {
      await sh(dir, 'config', `url.${w.other.url}.insteadOf`, w.origin.url);
      await sh(dir, 'config', `url.${w.other.url}.pushInsteadOf`, w.origin.url);
    }
    await sh(w.work, 'config', 'remote.origin.pushurl', w.other.url);
    const before = await refs(w.other.dir);
    expect(await pushPhase(w.input)).toEqual({ kind: 'pushed', sha: w.gatedSha });
    expect(await refs(w.other.dir)).toBe(before);
    expect(await sh(w.origin.dir, 'rev-parse', BRANCH)).toBe(w.gatedSha);
  });

  test('a commit a person pushed meanwhile is not overwritten: diverged', async () => {
    const w = await world();
    const theirs = await pushCommit(w.base, w.origin.url, BRANCH, 'theirs.txt', 't\n');
    expect(await pushPhase(w.input)).toEqual({ kind: 'failed', reason: 'diverged' });
    expect(await sh(w.origin.dir, 'rev-parse', BRANCH)).toBe(theirs);
  });

  test('a gated ref that is not the commit the gates judged pushes nothing', async () => {
    const w = await world();
    await sh(w.mirrorDir, 'update-ref', 'refs/koda/gated', `${w.gatedSha}~1`);
    expect(await pushPhase(w.input)).toEqual({ kind: 'failed', reason: 'commit changed' });
    expect(await refs(w.origin.dir)).not.toContain(BRANCH);
  });

  test('never the default branch', async () => {
    const w = await world();
    expect(await pushPhase({ ...w.input, branch: 'main' })).toEqual({ kind: 'failed', reason: 'default branch' });
  });

  test.each([['isCancelled', 'cancelled'], ['isHalted', 'halted']] as const)('%s before the push sends nothing', async (probe, kind) => {
    const w = await world();
    expect(await pushPhase({ ...w.input, [probe]: () => true })).toEqual({ kind });
    expect(await refs(w.origin.dir)).not.toContain(BRANCH);
  });

  test('a remote that refuses the push for another reason is tried again, then fails', async () => {
    const w = await world();
    const hook = join(w.origin.dir, 'hooks', 'pre-receive');
    await mkdir(join(w.origin.dir, 'hooks'), { recursive: true });
    await writeFile(hook, '#!/bin/sh\necho >> attempts\nexit 1\n', { mode: 0o755 });
    const waited: number[] = [];
    expect(await pushPhase({ ...w.input, sleep: async (ms) => { waited.push(ms); } })).toEqual({ kind: 'failed', reason: 'push failed' });
    expect(waited.length).toBeGreaterThan(0);
  });
});

/** Sets variables of this process for one test; git in the runner inherits them as a daemon's would. */
async function withEnv(set: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(set);
  try {
    await fn();
  } finally {
    apply(saved);
  }
}

describe('pushPhase and a server that never answers', () => {
  async function stalled(over: (startedAt: number) => Partial<PhasePushInput>) {
    const w = await world();
    const server = startStalledServer();
    try {
      const push = pushPhase({ ...w.input, cloneUrl: server.url, ...over(Date.now()) });
      const result = await Promise.race([push, Bun.sleep(8_000).then(() => 'hung' as const)]);
      return { result, left: endProcessesNaming(server.url) };
    } finally {
      endProcessesNaming(server.url);
      server.stop();
    }
  }
  const after = (startedAt: number) => () => Date.now() - startedAt > 400;

  test('the time limit ends the push', async () => {
    expect(await stalled(() => ({ timeoutMs: 300 }))).toEqual({ result: { kind: 'failed', reason: 'push failed' }, left: [] });
  }, 30_000);

  test.each([['isHalted', 'halted'], ['isCancelled', 'cancelled']] as const)('%s while the push runs ends it', async (probe, kind) => {
    expect(await stalled((startedAt) => ({ [probe]: after(startedAt) }))).toEqual({ result: { kind }, left: [] });
  }, 30_000);
});

describe('pushPhase and the git config of this machine', () => {
  test('a rewrite in the user config does not move the push', async () => {
    const w = await world();
    const home = join(w.base, 'home');
    await mkdir(home);
    await writeFile(join(home, '.gitconfig'), `[url "${w.other.url}"]\n\tinsteadOf = ${w.origin.url}\n`);
    const before = await refs(w.other.dir);
    await withEnv({ HOME: home, GIT_CONFIG_GLOBAL: undefined, GIT_CONFIG_NOSYSTEM: undefined }, async () => {
      expect(await pushPhase(w.input)).toEqual({ kind: 'pushed', sha: w.gatedSha });
    });
    expect(await refs(w.other.dir)).toBe(before);
    expect(await sh(w.origin.dir, 'rev-parse', BRANCH)).toBe(w.gatedSha);
  });

  test('the proxy of the user config is kept', async () => {
    const w = await world();
    const home = join(w.base, 'home');
    await mkdir(home);
    const asked: string[] = [];
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => { asked.push(req.url); return new Response('no', { status: 403 }); } });
    await writeFile(join(home, '.gitconfig'), `[http]\n\tproxy = http://127.0.0.1:${proxy.port}\n`);
    try {
      await withEnv({ HOME: home, GIT_CONFIG_GLOBAL: undefined, http_proxy: undefined, HTTP_PROXY: undefined, no_proxy: undefined, NO_PROXY: undefined }, async () => {
        await pushPhase({ ...w.input, cloneUrl: 'http://remote.koda.invalid/app.git' });
      });
    } finally {
      proxy.stop(true);
    }
    expect(asked[0]).toStartWith('http://remote.koda.invalid/app.git/');
  });
});
