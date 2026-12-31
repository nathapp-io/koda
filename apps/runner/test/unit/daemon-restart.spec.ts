import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload, FleetCommandOut, FleetJobStateName, SyncRequest } from '@nathapp/fleet-protocol';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import { startDaemon } from '../../src/daemon/daemon';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import type { FetchFn } from '../../src/sync/http';
import { assignFor } from '../helpers/assign';
import { FakeExecutor } from '../helpers/fake-executor';
import { makeTempDirs } from '../helpers/tmp';
import { waitFor } from '../helpers/wait';

/**
 * operator-actions US-008: koda asks a runner to restart, and the runner decides whether it may. These are the
 * decisions the API cannot make when the request arrives: the request takes a round trip, and by then this runner
 * may hold a job that a restart would strand — a job it is running with no cancel recorded.
 */

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

interface FakeServer {
  readonly url: string;
  fetch: FetchFn;
  syncs: SyncRequest[];
  queue: FleetCommandOut[];
  /** The sync answer that carries `restart: true` (1-based); 0 means none of them does. */
  restartOn: number;
}

function fakeServer(options: { restartOn?: number } = {}): FakeServer {
  const acked = new Map<string, number>();
  const server: FakeServer = {
    url: 'https://runner.test',
    fetch: async () => new Response('not ready', { status: 503 }),
    syncs: [], queue: [], restartOn: options.restartOn ?? 0,
  };
  // The transport is injected: these assertions need no listening socket.
  server.fetch = async (rawUrl, init) => {
    const req = new Request(rawUrl, init);
    const url = new URL(req.url);
    const envelope = (data: unknown, status = 200) => new Response(JSON.stringify({ ret: 0, data }), { status });
    if (url.pathname === '/api/fleet/runner/me') return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
    if (url.pathname === '/api/fleet/runner/sync') {
      const body = (await req.json()) as SyncRequest;
      server.syncs.push(body);
      const jobAcks = body.jobs.map((job) => {
        let next = (acked.get(job.jobId) ?? 0) + 1;
        for (const event of [...job.events].sort((a, b) => a.seq - b.seq)) if (event.seq === next) next += 1;
        acked.set(job.jobId, next - 1);
        return { jobId: job.jobId, ackedSeq: next - 1 };
      });
      const commands = server.queue.splice(0);
      if (jobAcks.length === 0 && commands.length === 0) await Bun.sleep(25);
      const restart = server.restartOn > 0 && server.syncs.length === server.restartOn;
      return envelope({
        jobAcks, commands, gitTokens: [], gitTokenErrors: [], unknownJobIds: [],
        ...(restart ? { restart: true } : {}),
      });
    }
    return new Response('nope', { status: 404 });
  };
  return server;
}

const tuning = { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 };

async function setup(server: FakeServer) {
  const base = await tmp.make('restart');
  const home = resolveHome({}, join(base, 'home'));
  const config = parseRunnerConfig({
    serverUrl: server.url, workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'), jobRetentionDays: 1, socketDir: join(base, 's'),
    capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true }, tools: { git: true, gh: true, glab: false }, executors: ['host'] },
  }, {});
  const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: server.url, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
  const ex = new FakeExecutor();
  ex.dieAfterTicks(1);
  return { base, home, config, identity, ex };
}

/** The job rows a daemon finds on start: written by a journal of its own, as a previous daemon would have left them. */
async function journalWith(s: Awaited<ReturnType<typeof setup>>, jobs: readonly { jobId: string; state: FleetJobStateName; cancelRequestedAt?: string; doneAt?: string }[]): Promise<void> {
  await mkdir(s.home.dir, { recursive: true });
  const journal = Journal.open(s.home.journalPath);
  for (const job of jobs) {
    const jobDir = join(s.config.workspaceRoot, '.jobs', job.jobId);
    await mkdir(jobDir, { recursive: true });
    journal.insertJob({ assign: assignFor('RUN', { jobId: job.jobId }) as AssignPayload, leaseEpoch: 1, repoKey: 'acme/app', jobDir });
    journal.updateJob(job.jobId, 1, { state: job.state, ...(job.cancelRequestedAt === undefined ? {} : { cancelRequestedAt: job.cancelRequestedAt }) });
    if (job.doneAt !== undefined) journal.markDone(job.jobId, 1);
  }
  journal.close();
}

const restartWarnings = (log: ReturnType<typeof createMemoryLogger>) =>
  log.lines.filter((line) => line.level === 'warn' && /restart/i.test(line.message));

describe('startDaemon restart request (operator-actions US-008)', () => {
  test('AC-5: a supervised daemon without open jobs settles stopped with the restart reason', async () => {
    const server = fakeServer({ restartOn: 1 });
    const s = await setup(server);
    const log = createMemoryLogger();
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log,
      executorFactory: () => s.ex, supervised: true,
    });
    try {
      expect(await daemon.stopped).toMatchObject({ kind: 'restart' });
      expect(restartWarnings(log)).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  // AC-6: a job a restart would strand is the one a cancel has not reached. The RUNNING job's cancel is recorded, and
  // the COMPLETED job is terminal even though its row is not done: both survive a restart, so the restart goes on.
  test('AC-6: settles stopped with the restart reason when the only jobs are cancelled and terminal', async () => {
    const server = fakeServer({ restartOn: 1 });
    const s = await setup(server);
    const log = createMemoryLogger();
    await journalWith(s, [
      { jobId: 'jcancelled', state: 'RUNNING', cancelRequestedAt: '2026-10-01T00:00:00.000Z' },
      { jobId: 'jterminal', state: 'COMPLETED' },
    ]);
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log,
      executorFactory: () => s.ex, supervised: true,
    });
    try {
      expect(await daemon.stopped).toMatchObject({ kind: 'restart' });
      expect(restartWarnings(log)).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  // AC-7: the API checked before it asked, but the request takes a round trip. A job that arrived in between, with no
  // cancel recorded, would be stranded by a restart, so the daemon refuses it and keeps working.
  test('AC-7: a supervised daemon holding a RUNNING job with no cancel keeps syncing and warns once', async () => {
    const server = fakeServer({ restartOn: 1 });
    const s = await setup(server);
    const log = createMemoryLogger();
    await journalWith(s, [{ jobId: 'jrunning', state: 'RUNNING' }]);
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log,
      executorFactory: () => s.ex, supervised: true,
    });
    try {
      await waitFor(() => server.syncs.length >= 3);
      const warnings = restartWarnings(log);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain('strand');
    } finally {
      await daemon.stop();
    }
  });

  // AC-8: a runner started by hand would stay down, so an unsupervised daemon never restarts on a request.
  test('AC-8: a daemon that is not supervised keeps syncing and warns once', async () => {
    const server = fakeServer({ restartOn: 1 });
    const s = await setup(server);
    const log = createMemoryLogger();
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log,
      executorFactory: () => s.ex,
    });
    try {
      await waitFor(() => server.syncs.length >= 3);
      const warnings = restartWarnings(log);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain('not supervised');
    } finally {
      await daemon.stop();
    }
  });
});
