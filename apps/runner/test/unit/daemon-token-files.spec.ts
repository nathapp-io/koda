import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import { ForgeTokenFiles, LEGACY_TOKEN_FILE } from '../../src/credentials/forge-token-files';
import { startDaemon } from '../../src/daemon/daemon';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import type { FetchFn } from '../../src/sync/http';
import { FakeExecutor } from '../helpers/fake-executor';
import { FakeNaxCli } from '../helpers/fake-nax-cli';
import { isolateGit } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => { isolateGit(); });
afterAll(() => tmp.cleanup());

const envelope = (data: unknown): Response =>
  new Response(JSON.stringify({ ret: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });
const fetchFn: FetchFn = async (url) => envelope(url.endsWith('/me')
  ? { id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true }
  : { jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] });

const assign: AssignPayload = {
  jobId: 'live', command: 'RUN', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'file:///repo' },
  ref: 'main', feature: 'run', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
  gitIdentity: { name: 'bot', email: 'bot@example.test' },
};

describe('a daemon start and the forge token files and phase clones left behind', () => {
  test('removes those of jobs it no longer runs, in the socket folder and in job directories, and what a push left', async () => {
    const base = await tmp.make('dt');
    const home = resolveHome({}, join(base, 'home'));
    const socketDir = await mkdtemp(join(tmpdir(), 'kt-'));
    const workspaceRoot = join(base, 'ws');
    const config = parseRunnerConfig({ serverUrl: 'http://127.0.0.1:9', workspaceRoot, naxHome: join(base, 'nh'), socketDir }, {});
    await mkdir(home.dir, { recursive: true });
    const journal = Journal.open(home.journalPath);
    journal.insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, 'live') });
    journal.close();
    const files = new ForgeTokenFiles({ socketDir, runnerId: 'r1', uid: process.getuid?.() ?? 0 });
    const kept = await files.write({ jobId: 'live', leaseEpoch: 1 }, 'dummy');
    await files.write({ jobId: 'gone', leaseEpoch: 1 }, 'dummy');
    await mkdir(jobDirFor(workspaceRoot, 'gone'), { recursive: true });
    await writeFile(join(jobDirFor(workspaceRoot, 'gone'), LEGACY_TOKEN_FILE), 'dummy');
    // The clones of PHASE jobs: one of a job the journal still holds, one a killed daemon left.
    for (const jobId of ['live', 'gone']) await mkdir(join(workspaceRoot, '.phase', jobId), { recursive: true });
    // What a daemon killed during a push left beside the mirrors, and a mirror.
    for (const name of ['.no-config-Abc123', 'mirror']) await mkdir(join(home.dir, '.phase-mirrors', name), { recursive: true });
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const daemon = await startDaemon({
      home, config, identity, log: createMemoryLogger(), fetchFn, nax: new FakeNaxCli({ version: '0.83.1' }), selfCommand: ['/k/koda-runner'],
      tuning: { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 }, executorFactory: () => new FakeExecutor(),
    });
    try {
      expect(await readdir(socketDir)).toContain(kept.slice(socketDir.length + 1));
      expect((await readdir(socketDir)).filter((name) => name.endsWith('.forge'))).toHaveLength(1);
      expect(await readdir(jobDirFor(workspaceRoot, 'gone')).catch(() => [])).toEqual([]);
      expect(await readdir(join(workspaceRoot, '.phase'))).toEqual(['live']);
      expect(await readdir(join(home.dir, '.phase-mirrors'))).not.toContain('.no-config-Abc123');
      expect(await readdir(join(home.dir, '.phase-mirrors'))).toContain('mirror');
    } finally {
      await daemon.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  });
});
