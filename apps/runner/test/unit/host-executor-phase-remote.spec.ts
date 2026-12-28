import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CredentialProvider } from '../../src/credentials/broker';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import { assignFor } from '../helpers/assign';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { makeTempDirs } from '../helpers/tmp';
import { withEnv } from '../helpers/with-env';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const CLONE_URL = 'http://remote.koda.invalid/app.git';

/** A proxy that records what it was asked for and lets nothing through. */
function recordingProxy() {
  const asked: string[] = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => { asked.push(req.url); return new Response('no', { status: 403 }); } });
  return { asked, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/**
 * The user's config rewrites the http URL to a local origin, which the first fetch of a phase reads, and names a
 * proxy, which is all the push keeps of it.
 */
async function world() {
  const base = await tmp.make('phase-ex-remote');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x\n' } });
  const before = recordingProxy();
  const after = recordingProxy();
  const home = join(base, 'home');
  await mkdir(home);
  const userConfig = (proxy: string) => writeFile(join(home, '.gitconfig'), `[http]\n\tproxy = ${proxy}\n[url "${origin.url}"]\n\tinsteadOf = ${CLONE_URL}\n`);
  await userConfig(before.url);
  const workspaceRoot = join(base, 'ws');
  const assign = assignFor('PHASE', {
    jobId: 'cjob1', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: CLONE_URL },
    phase: { branch: 'mission/demo', missionName: 'demo', number: 1, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: [] },
  });
  const row = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const credentials: CredentialProvider = {
    acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }),
    release: async () => undefined,
    pushToken: async () => ({ ok: true, helper: null }),
  };
  const executor = () => new HostExecutor({ privatePaths: async () => [],
    config: { workspaceRoot, naxCommand: ['nax'], naxHome: join(base, 'naxhome') }, git: createGit(), log: createMemoryLogger(), nowMs: () => Date.now(),
    credentials, approvals: NO_APPROVALS, allowLocalCloneUrls: true, phaseMirrorRoot: join(base, 'mirrors'), liveJobIds: () => new Set<string>(),
    processInfo: { start: async () => null, command: async () => null },
    spawnNax: () => ({ pid: 4242, pgid: 4242 }),
  });
  const asUser = (fn: () => Promise<void>) => withEnv({
    HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: undefined,
    http_proxy: undefined, HTTP_PROXY: undefined, no_proxy: undefined, NO_PROXY: undefined,
  }, fn);
  const stop = () => { before.stop(); after.stop(); };
  return { row, executor, before, after, userConfig, asUser, stop };
}

describe('HostExecutor PHASE and the settings of its remote calls', () => {
  test('a config changed after the start has no effect on the push', async () => {
    const w = await world();
    try {
      await w.asUser(async () => {
        const ex = w.executor();
        expect(await ex.prepare(w.row)).toEqual({ ok: true, branch: 'mission/demo' });
        await w.userConfig(w.after.url);   // as a gate, which is host code, may
        await ex.spawnGateStep(w.row);
        expect((await ex.pushPhase(w.row)).kind).toBe('failed');
      });
    } finally {
      w.stop();
    }
    expect(w.before.asked.length).toBeGreaterThan(0);
    expect(w.after.asked).toEqual([]);
  });

  test.each([['after a restart', false], ['after cleanup', true]])('%s the settings are read again', async (_label, sameDaemon) => {
    const w = await world();
    try {
      await w.asUser(async () => {
        const first = w.executor();
        await first.prepare(w.row);
        await first.spawnGateStep(w.row);
        if (sameDaemon) await first.cleanup(w.row);
        await w.userConfig(w.after.url);
        await (sameDaemon ? first : w.executor()).pushPhase(w.row);
      });
    } finally {
      w.stop();
    }
    expect(w.before.asked).toEqual([]);
    expect(w.after.asked.length).toBeGreaterThan(0);
  });
});
