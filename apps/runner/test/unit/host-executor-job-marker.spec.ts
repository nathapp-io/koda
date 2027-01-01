// apps/runner/test/unit/host-executor-job-marker.spec.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import type { CredentialProvider } from '../../src/credentials/broker';
import { startDaemon, type DaemonOptions } from '../../src/daemon/daemon';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import { jobMarker, withoutJobMarkers } from '../../src/executor/job-marker';
import type { SpawnHandle } from '../../src/executor/job-executor';
import { writeJobProfile } from '../../src/executor/job-profile';
import type { SpawnNaxOptions } from '../../src/executor/nax-process';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import type { FetchFn } from '../../src/sync/http';
import { assignFor } from '../helpers/assign';
import { FakeExecutor } from '../helpers/fake-executor';
import { forgeTokensIn } from '../helpers/forge-tokens';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
const HANDLE: SpawnHandle = { pid: 4242, pgid: 4242 };
const BOT = 'koda-fleet[bot]';
const BRANCH = 'mission/demo';
const PRD = JSON.stringify({ branchName: 'feat/feat', userStories: [{ id: 'US-001' }] });
const savedPath = process.env['PATH'];
beforeAll(() => { isolateGit(); });
afterAll(() => {
  if (savedPath === undefined) delete process.env['PATH'];
  else process.env['PATH'] = savedPath;
  return tmp.cleanup();
});

type SpawnCall = { readonly argv: readonly string[]; readonly options: SpawnNaxOptions };
const lastEntry = (path: string | undefined): string => (path ?? '').split(delimiter).at(-1) ?? '';

/**
 * A RUN, PLAN or FIX world whose nax start records argv and the environment it would have been given, and starts no
 * process. `binDir` is the job's shim folder: a provider that hands one back is a provider with credentials.
 */
async function naxWorld(command: 'RUN' | 'PLAN' | 'FIX', options: { binDir?: string } = {}) {
  const base = await tmp.make('mn');
  const origin = await makeOrigin(base, 'origin', {
    files: { 'README.md': 'x', 'docs/spec.md': '# spec\n', '.nax/config.json': '{}', '.nax/features/feat/prd.json': PRD },
  });
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const assign = assignFor(command, {
    jobId: 'mjob1',
    repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    ...(command === 'FIX' ? { feature: 'review-pr-42', review: { prNumber: 42, botLogin: BOT } } : {}),
  });
  const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const calls: SpawnCall[] = [];
  const binDir = options.binDir === undefined ? null : join(row.jobDir, options.binDir);
  const credentials: CredentialProvider = {
    acquire: async () => ({ ok: true, credentials: { helper: null, binDir } }),
    release: async () => undefined,
    freshToken: async () => ({ ok: true, token: 'tok-marker' }),
    forgeTokens: forgeTokensIn(join(base, 's')),
  };
  const ex = new HostExecutor({
    privatePaths: async () => [],
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log: createMemoryLogger(), nowMs: () => Date.now(),
    credentials, approvals: NO_APPROVALS,
    allowLocalCloneUrls: true,   // the fixture's origin is a `file://` path
    spawnNax: (argv, spawnOptions) => { calls.push({ argv, options: spawnOptions }); return HANDLE; },
  });
  return { base, workspaceRoot, naxHome, row, ex, calls, binDir, marker: jobMarker(workspaceRoot, 'mjob1') };
}

/** The review step's profile, which the fix step reads before it starts. */
const reviewProfile = (naxHome: string, row: JobRow): Promise<string> =>
  writeJobProfile(naxHome, row.jobId, join(row.jobDir, 'nax-out'), 'p', { denyRead: [], allowWrite: [], sandbox: true });

describe('HostExecutor starts nax with the marker of its job (operator-leftovers US-002)', () => {
  test('AC-2: a RUN job with credentials has the shim folder first and the marker of the job last on PATH', async () => {
    const w = await naxWorld('RUN', { binDir: 'bin' });
    expect(await w.ex.prepare(w.row)).toEqual({ ok: true, branch: 'feat/feat' });
    await w.ex.spawn(w.row);
    const entries = (w.calls[0]?.options.env['PATH'] ?? '').split(delimiter);
    expect(entries[0]).toBe(w.binDir ?? '');
    expect(entries[0]).toBe(join(w.row.jobDir, 'bin'));
    expect(entries.at(-1)).toBe(w.marker);
    expect(entries.at(-1)).toBe(join(w.workspaceRoot, '.jobs', 'mjob1', 'koda-job'));
    expect(entries.slice(1, -1).join(delimiter)).toBe(process.env['PATH'] ?? '');   // the daemon's own, in its order
  });

  test('AC-3: a PLAN job without credentials has the marker of the job as the last entry of PATH', async () => {
    const w = await naxWorld('PLAN');
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    await w.ex.spawn(w.row);
    expect(w.binDir).toBeNull();   // no credentials at all
    const path = w.calls[0]?.options.env['PATH'] ?? '';
    expect(lastEntry(path)).toBe(w.marker);
    expect(path).toBe(`${process.env['PATH'] ?? ''}${delimiter}${w.marker}`);
  });

  test('AC-4: the fix step has the shim folder first and the marker of the job last on PATH', async () => {
    const w = await naxWorld('FIX', { binDir: 'bin' });
    await mkdir(w.row.jobDir, { recursive: true });
    await reviewProfile(w.naxHome, w.row);
    await w.ex.spawnFixStep(w.row);
    const entries = (w.calls[0]?.options.env['PATH'] ?? '').split(delimiter);
    expect(entries[0]).toBe(join(w.row.jobDir, 'bin'));
    expect(entries.at(-1)).toBe(w.marker);
    expect(entries.slice(1, -1).join(delimiter)).toBe(process.env['PATH'] ?? '');
  });

  test('AC-5: the gate step has the marker of the job as the last entry of PATH', async () => {
    const base = await tmp.make('mp');
    const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x\n' } });
    const workspaceRoot = join(base, 'ws');
    const naxHome = join(base, 'naxhome');
    const assign: AssignPayload = {
      jobId: 'pjob1', command: 'PHASE', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
      ref: BRANCH, feature: 'demo', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
      gitIdentity: { name: 'phase-bot', email: 'phase-bot@koda.test' },
      phase: { branch: BRANCH, missionName: 'demo', number: 1, task: 'Build the next step.', model: 'provider/model', timeoutSec: 900, protectedPaths: [] },
    };
    const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
    const calls: SpawnCall[] = [];
    const ex = new HostExecutor({
      privatePaths: async () => [],
      config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log: createMemoryLogger(), nowMs: () => Date.now(),
      credentials: { acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }), release: async () => undefined },
      approvals: NO_APPROVALS, allowLocalCloneUrls: true, phaseMirrorRoot: join(base, 'mirrors'), liveJobIds: () => new Set<string>(),
      processInfo: { start: async () => null, command: async () => null },
      spawnNax: (argv, spawnOptions) => { calls.push({ argv, options: spawnOptions }); return HANDLE; },
    });
    expect((await ex.prepare(row)).ok).toBe(true);
    expect(await ex.spawnGateStep(row)).toMatchObject({ kind: 'started' });
    const path = calls[0]?.options.env['PATH'] ?? '';
    expect(lastEntry(path)).toBe(jobMarker(workspaceRoot, 'pjob1'));
    expect(path).toBe(`${process.env['PATH'] ?? ''}${delimiter}${jobMarker(workspaceRoot, 'pjob1')}`);
  });
});

/** The answers a daemon's sync loop needs; nothing else is served. */
const fakeServer: FetchFn = async (rawUrl, init) => {
  const req = new Request(rawUrl, init);
  const url = new URL(req.url);
  const envelope = (data: unknown, status = 200): Response => new Response(JSON.stringify({ ret: 0, data }), { status });
  if (url.pathname === '/api/fleet/runner/me') return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
  if (url.pathname === '/api/fleet/runner/sync') {
    await Bun.sleep(20);
    return envelope({ jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] });
  }
  return new Response('nope', { status: 404 });
};

async function daemonOptions(): Promise<{ options: DaemonOptions; workspaceRoot: string }> {
  const base = await tmp.make('md');
  const config = parseRunnerConfig({
    serverUrl: 'https://runner.test', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'), jobRetentionDays: 1, socketDir: join(base, 's'),
    capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true }, tools: { git: true, gh: true, glab: false }, executors: ['host'] },
  }, {});
  const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: 'https://runner.test', name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
  const options: DaemonOptions = {
    fetchFn: fakeServer, home: resolveHome({}, join(base, 'home')), config, identity,
    tuning: { syncMinGapMs: 5, statusPollMs: 5, ackPollMs: 5 }, log: createMemoryLogger(), executorFactory: () => new FakeExecutor(),
  };
  return { options, workspaceRoot: config.workspaceRoot };
}

describe('startDaemon and the job markers it was started with (operator-leftovers US-002)', () => {
  test('AC-8: a daemon started with the marker of a job on PATH keeps no such entry in process.env.PATH', async () => {
    const { options, workspaceRoot } = await daemonOptions();
    const marker = jobMarker(workspaceRoot, 'inherited-job');
    const inherited = `${marker}${delimiter}/usr/bin${delimiter}${jobMarker(workspaceRoot, 'older-job')}${delimiter}/bin`;
    const clean = withoutJobMarkers(inherited, workspaceRoot);
    process.env['PATH'] = inherited;
    try {
      const daemon = await startDaemon(options);
      try {
        expect(process.env['PATH']).toBe(clean);
        expect(process.env['PATH']).toBe('/usr/bin:/bin');
        expect((process.env['PATH'] ?? '').split(delimiter)).not.toContain(marker);
        // Remembered, so that a process the runner starts, and a leftover it finds, is never taken for one of these.
        expect([...daemon.inheritedJobIds].sort()).toEqual(['inherited-job', 'older-job']);
      } finally {
        await daemon.stop();
      }
    } finally {
      if (savedPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = savedPath;
    }
  });

  test('a daemon started with no marker in its environment reports no inherited jobs and leaves PATH alone', async () => {
    const { options } = await daemonOptions();
    const own = '/usr/local/bin:/usr/bin:/bin';
    process.env['PATH'] = own;
    try {
      const daemon = await startDaemon(options);
      try {
        expect([...daemon.inheritedJobIds]).toEqual([]);
        expect(process.env['PATH']).toBe(own);
      } finally {
        await daemon.stop();
      }
    } finally {
      if (savedPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = savedPath;
    }
  });

  test('a marker under another workspace root stays on PATH and names no inherited job', async () => {
    const { options, workspaceRoot } = await daemonOptions();
    const foreign = jobMarker(join(workspaceRoot, 'other-ws'), 'job-9');
    const inherited = `${foreign}${delimiter}/usr/bin`;
    process.env['PATH'] = inherited;
    try {
      const daemon = await startDaemon(options);
      try {
        expect([...daemon.inheritedJobIds]).toEqual([]);
        expect(process.env['PATH']).toBe(inherited);
      } finally {
        await daemon.stop();
      }
    } finally {
      if (savedPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = savedPath;
    }
  });
});
