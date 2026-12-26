import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FLEET_PROTOCOL_VERSION } from '@nathapp/fleet-protocol';
import type { AssignPayload, FleetCommandOut, SyncRequest, ThreadAcpOffer } from '@nathapp/fleet-protocol';
import type { FetchFn } from '../../src/sync/http';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import type { CredentialBroker } from '../../src/credentials/broker';
import { startDaemon, threadSessionFactoryOptions } from '../../src/daemon/daemon';
import { cursorModelVariants } from '../../src/capabilities/acp-model-variants';
import { createAcpModelVariantStore } from '../../src/capabilities/acp-model-variant-store';
import { Journal } from '../../src/journal/journal';
import type { Git } from '../../src/executor/git';
import { createMemoryLogger } from '../../src/logger';
import { assignFor } from '../helpers/assign';
import { FakeExecutor } from '../helpers/fake-executor';
import { makeTempDirs } from '../helpers/tmp';
import { waitFor } from '../helpers/wait';
import { NaxUnavailableError, type NaxResult } from '../../src/nax/nax-cli';
import { WorkspaceUntrustedError } from '../../src/nax/trust';
import { FakeNaxCli } from '../helpers/fake-nax-cli';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

interface FakeServer {
  url: string;
  fetch: FetchFn;
  syncs: SyncRequest[];
  uploads: Array<{ path: string; epoch: string | null; sha: string | null; bytes: number }>;
  queue: FleetCommandOut[];
  mode: { status: number; capacity: number };
  logs: Map<string, string>;
  order: string[];
  reprobeOnSync?: number;
  stop(): void;
}

function fakeServer(options: { reprobeOnSync?: number } = {}): FakeServer {
  const acked = new Map<string, number>();
  const server: FakeServer = { url: 'https://runner.test', fetch: async () => new Response('not ready', { status: 503 }), syncs: [], uploads: [], queue: [], mode: { status: 200, capacity: 2 }, logs: new Map(), order: [], ...options, stop: () => undefined };
  // Inject the transport: these daemon assertions need no listening socket.
  server.fetch = async (rawUrl, init) => {
    const req = new Request(rawUrl, init);
    const url = new URL(req.url);
    const envelope = (data: unknown, status = 200) => new Response(JSON.stringify({ ret: 0, data }), { status });
    if (url.pathname === '/api/fleet/runner/me') return envelope({ id: 'r1', name: 'box', labels: [], capacity: server.mode.capacity, enabled: true });
    if (url.pathname.endsWith('/bundle') && req.method === 'PUT') {
      const bytes = (await req.arrayBuffer()).byteLength;
      server.uploads.push({ path: url.pathname, epoch: url.searchParams.get('leaseEpoch'), sha: req.headers.get('x-content-sha256'), bytes });
      return envelope({}, 201);
    }
    if (url.pathname === '/api/fleet/runner/sync') {
      if (server.mode.status !== 200) return new Response(JSON.stringify({ ret: 1, message: 'Unsupported protocol version' }), { status: server.mode.status });
      const body = (await req.json()) as SyncRequest;
      server.syncs.push(body);
      for (const job of body.jobs) for (const e of job.events) if (e.type === 'state') server.order.push(`state:${(e.payload as { to: string }).to}`);
      const jobAcks = body.jobs.map((j) => {
        let next = (acked.get(j.jobId) ?? 0) + 1;
        for (const e of [...j.events].sort((a, b) => a.seq - b.seq)) if (e.seq === next) next += 1;
        acked.set(j.jobId, next - 1);
        return { jobId: j.jobId, ackedSeq: next - 1 };
      });
      const commands = server.queue.splice(0);
      if (jobAcks.length === 0 && commands.length === 0) await Bun.sleep(25);
      return envelope({ jobAcks, commands, gitTokens: [], gitTokenErrors: [], unknownJobIds: [], ...(server.reprobeOnSync === server.syncs.length ? { reprobe: true } : {}) });
    }
    const logRoute = /^\/api\/fleet\/runner\/jobs\/([^/]+)\/logs\/(run|stdout|stderr)$/.exec(url.pathname);
    if (logRoute && req.method === 'PUT') {
      const key = `${logRoute[1]}:${logRoute[2]}`;
      const text = Buffer.from(await req.arrayBuffer()).toString('utf8');
      const offset = Number(url.searchParams.get('offset'));
      const final = url.searchParams.get('final') === '1';
      const current = server.logs.get(key) ?? '';
      const next = offset === current.length ? current + text : current;
      server.logs.set(key, next);
      if (final) server.order.push(`log-final:${logRoute[2]}`);
      const outcome = final && offset + text.length === next.length ? 'complete' : offset === current.length ? 'appended' : 'offset';
      return envelope({ outcome, size: next.length });
    }
    return new Response('nope', { status: 404 });
  };
  return server;
}

async function setup(server: FakeServer, over: { socketDir?: string } = {}) {
  const base = await tmp.make('daemon');
  const home = resolveHome({}, join(base, 'home'));
  const config = parseRunnerConfig({
    serverUrl: server.url, workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'), jobRetentionDays: 1, socketDir: over.socketDir ?? join(base, 's'),
    capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true }, tools: { git: true, gh: true, glab: false }, executors: ['host'] },
  }, {});
  const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: server.url, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
  const bundle = join(base, 'bundle.tar.gz');
  await writeFile(bundle, 'bundle-bytes');
  const ex = new FakeExecutor();
  ex.bundle = { path: bundle, size: 12, sha256: 'a'.repeat(64) };
  ex.dieAfterTicks(1);
  return { base, home, config, identity, ex };
}
const tuning = { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 };
const events = (server: FakeServer) => server.syncs.flatMap((s) => s.jobs.flatMap((j) => j.events.map((e) => ({ ...e, jobId: j.jobId }))));

describe('startDaemon', () => {
  test('enrolled runner syncs with capabilities and free slots, takes an ASSIGN, runs it, uploads the bundle and gets every event acked', async () => {
    const server = fakeServer();
    const s = await setup(server);
    const log = createMemoryLogger();
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log, executorFactory: () => s.ex });
    try {
      await waitFor(() => server.syncs.length >= 1);
      expect(server.syncs[0]).toMatchObject({ protocolVersion: FLEET_PROTOCOL_VERSION, bootId: daemon.bootId, freeSlots: 2, jobs: [] });
      expect(server.syncs[0].capabilities).toMatchObject({ nax: { version: '0.83.0' }, tools: { gh: true }, executors: ['host'] });
      await waitFor(() => server.syncs.length >= 2);
      expect(server.syncs[1].capabilities).toBeUndefined();          // confirmed after the first success
      server.queue.push({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: assignFor('RUN') });
      await waitFor(() => events(server).some((e) => e.type === 'state' && (e.payload as { to: string }).to === 'COMPLETED'), { timeoutMs: 8_000 });
      expect(events(server).filter((e) => e.type === 'state').map((e) => (e.payload as { to: string }).to)).toEqual(['RUNNING', 'UPLOADING', 'COMPLETED']);
      expect(server.syncs.some((sync) => sync.commandAcks.some((a) => a.commandId === 'c1' && a.result === 'ok'))).toBe(true);
      expect(server.uploads).toEqual([{ path: '/api/fleet/runner/jobs/j1/bundle', epoch: '1', sha: 'a'.repeat(64), bytes: 12 }]);
      await waitFor(() => daemon.journal.jobsWithPending().length === 0);
      expect(daemon.journal.getJob('j1', 1)?.doneAt).not.toBeNull();
      await waitFor(() => server.syncs.at(-1)?.freeSlots === 2);
      expect(JSON.stringify(log.lines)).not.toContain('kr_test');
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('S2a 1b: a job\'s stdout and stderr reach PUT /logs and complete before the UPLOADING event (plan D327, D328)', async () => {
    const server = fakeServer();
    const s = await setup(server);
    const files = await tmp.make('logs');
    await writeFile(join(files, 'nax.stdout'), 'hello\nworld\n');
    await writeFile(join(files, 'nax.stderr'), 'tail without newline');
    s.ex.logFiles = { outDir: join(files, 'nax-out'), feature: 'f', stdoutPath: join(files, 'nax.stdout'), stderrPath: join(files, 'nax.stderr'), runLog: false };
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log: createMemoryLogger(), executorFactory: () => s.ex });
    try {
      await waitFor(() => server.syncs.length >= 1);
      expect(server.syncs[0].protocolVersion).toBe(4);
      server.queue.push({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: assignFor('RUN') });
      await waitFor(() => server.order.includes('state:COMPLETED'), { timeoutMs: 8_000 });
      expect(server.logs.get('j1:stdout')).toBe('hello\nworld\n');
      expect(server.logs.get('j1:stderr')).toBe('tail without newline');
      expect(server.order).toContain('log-final:stdout');
      expect(server.order).toContain('log-final:stderr');
      const uploading = server.order.indexOf('state:UPLOADING');
      expect(server.order.indexOf('log-final:stdout')).toBeLessThan(uploading);
      expect(server.order.indexOf('log-final:stderr')).toBeLessThan(uploading);
      expect(events(server).some((e) => e.type === 'log')).toBe(false);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('a job in flight does not count as a free slot', async () => {
    const server = fakeServer();
    const s = await setup(server);
    s.ex.onTick = () => undefined;                                   // never exits on its own
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => s.ex });
    try {
      server.queue.push({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: assignFor('RUN') });
      await waitFor(() => server.syncs.some((sync) => sync.freeSlots === 1));
    } finally {
      s.ex.alive = false;
      await daemon.stop();
      server.stop();
    }
  });

  test('426 stops the loop and resolves stopped with the protocol reason', async () => {
    const server = fakeServer();
    server.mode.status = 426;
    const s = await setup(server);
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log: createMemoryLogger(), executorFactory: () => s.ex });
    try {
      expect(await daemon.stopped).toMatchObject({ kind: 'protocol' });
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('an unreachable server at boot leaves capacity unknown: the daemon starts and reports freeSlots 0 until /me answers', async () => {
    const server = fakeServer();
    const s = await setup(server);
    let failMe = true;
    const fetchFn = async (url: string, init?: RequestInit) => {
      if (failMe && url.endsWith('/me')) throw new TypeError('connect ECONNREFUSED');
      return server.fetch(url, init);
    };
    const daemon = await startDaemon({ home: s.home, config: s.config, identity: s.identity, tuning: { ...tuning, capacityRefreshMs: 30 }, log: createMemoryLogger(), fetchFn, executorFactory: () => s.ex });
    try {
      await waitFor(() => server.syncs.length >= 1);
      expect(server.syncs[0].freeSlots).toBe(0);
      failMe = false;
      await waitFor(() => server.syncs.at(-1)?.freeSlots === 2);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('startup housekeeping: orphan job profiles are deleted, jobs done more than the retention ago are pruned with their directories, active jobs are kept', async () => {
    const server = fakeServer();
    const s = await setup(server);
    await mkdir(s.home.dir, { recursive: true });
    const old = Journal.open(s.home.journalPath, () => new Date('2026-01-01T00:00:00.000Z'));
    const oldDir = join(s.config.workspaceRoot, '.jobs', 'jold');
    const liveDir = join(s.config.workspaceRoot, '.jobs', 'jlive');
    for (const [id, dir] of [['jold', oldDir], ['jlive', liveDir]] as const) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'marker'), 'x');
      old.insertJob({ assign: assignFor('RUN', { jobId: id }) as AssignPayload, leaseEpoch: 1, repoKey: 'acme/app', jobDir: dir });
    }
    old.markDone('jold', 1);
    old.close();
    await mkdir(join(s.config.naxHome, 'profiles'), { recursive: true });
    for (const name of ['koda-job-jorphan.json', 'koda-job-jlive.json', 'machine.json']) await writeFile(join(s.config.naxHome, 'profiles', name), '{}');
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => s.ex });
    try {
      expect(daemon.journal.getJob('jold', 1)).toBeNull();
      expect(daemon.journal.getJob('jlive', 1)).not.toBeNull();
      await expect(stat(oldDir)).rejects.toThrow();
      expect(await readFile(join(liveDir, 'marker'), 'utf8')).toBe('x');
      await expect(stat(join(s.config.naxHome, 'profiles', 'koda-job-jorphan.json'))).rejects.toThrow();
      await stat(join(s.config.naxHome, 'profiles', 'koda-job-jlive.json'));
      await stat(join(s.config.naxHome, 'profiles', 'machine.json'));
      expect(daemon.journal.getMeta('runner_id')).toBe('r1');
      expect(daemon.journal.getMeta('boot_id')).toBe(daemon.bootId);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('startup retries an already reported cleanup claim and releases it only after directory removal', async () => {
    const server = fakeServer();
    const s = await setup(server);
    await mkdir(s.home.dir, { recursive: true });
    const oldDir = join(s.config.workspaceRoot, '.jobs', 'unfinished');
    await mkdir(oldDir, { recursive: true });
    await writeFile(join(oldDir, 'marker'), 'cleanup was interrupted');
    let clock = new Date('2026-01-01T00:00:00.000Z');
    const old = Journal.open(s.home.journalPath, () => clock);
    const newJob = { assign: assignFor('RUN', { jobId: 'unfinished' }) as AssignPayload, leaseEpoch: 1, repoKey: 'acme/app', jobDir: oldDir };
    old.insertJob(newJob);
    old.markDone('unfinished', 1);
    clock = new Date('2026-01-09T00:00:00.000Z');
    expect(old.prune(1)).toEqual([{ jobId: 'unfinished', leaseEpoch: 1, jobDir: oldDir }]);
    expect(old.prune(1)).toEqual([]);
    old.close(); // died before recursive removal or completePrune

    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log: createMemoryLogger(), executorFactory: () => s.ex });
    try {
      await expect(stat(oldDir)).rejects.toThrow();
      expect(daemon.journal.prune(1)).toEqual([]);
      expect(daemon.journal.insertJob({ ...newJob, leaseEpoch: 2 }).created).toBe(true);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('ENH-3: a pruned job whose nax-out still has files is logged before removal, and the dir is still removed', async () => {
    const server = fakeServer();
    const s = await setup(server);
    await mkdir(s.home.dir, { recursive: true });
    const old = Journal.open(s.home.journalPath, () => new Date('2026-01-01T00:00:00.000Z'));
    const oldDir = join(s.config.workspaceRoot, '.jobs', 'jorphan');
    await mkdir(join(oldDir, 'nax-out'), { recursive: true });
    for (const name of ['run-1.log', 'checkpoint.jsonl']) await writeFile(join(oldDir, 'nax-out', name), 'kept');
    old.insertJob({ assign: assignFor('RUN', { jobId: 'jorphan' }) as AssignPayload, leaseEpoch: 1, repoKey: 'acme/app', jobDir: oldDir });
    old.markDone('jorphan', 1);
    old.close();
    const log = createMemoryLogger();
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log, executorFactory: () => s.ex });
    try {
      expect(daemon.journal.getJob('jorphan', 1)).toBeNull();
      await expect(stat(oldDir)).rejects.toThrow();
      const warn = log.lines.find((l) => l.message.includes('nax-out still has files'));
      expect(warn).toBeDefined();
      expect((warn?.fields as { count?: number }).count).toBe(2);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('SEC-1: home dir is created 0o700 and the journal 0o600', async () => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return;
    const server = fakeServer();
    const s = await setup(server);
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => s.ex });
    try {
      expect((await stat(s.home.dir)).mode & 0o777).toBe(0o700);
      expect((await stat(s.home.journalPath)).mode & 0o777).toBe(0o600);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('stop never kills a running job; a second daemon on the same home has a new boot id and finds the journal', async () => {
    const server = fakeServer();
    const s = await setup(server);
    s.ex.onTick = () => undefined;
    const first = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => s.ex });
    server.queue.push({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: assignFor('RUN') });
    await waitFor(() => s.ex.ticks >= 1);
    await first.stop();
    await first.stop();                                              // idempotent
    expect(s.ex.killed).toEqual([]);
    const second = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => new FakeExecutor() });
    try {
      expect(second.bootId).not.toBe(first.bootId);
      expect(second.journal.getJob('j1', 1)).toMatchObject({ state: 'RUNNING', pid: 4242 });
      await waitFor(() => server.syncs.some((sync) => sync.bootId === second.bootId));
    } finally {
      await second.stop();
      server.stop();
      s.ex.alive = false;
    }
  });

  test('stop waits for a halted run to end before it closes the journal (D67)', async () => {
    const server = fakeServer();
    const s = await setup(server);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let preparing = false;
    s.ex.prepare = async () => { preparing = true; await gate; return { ok: true, branch: 'feat/x' }; };
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => s.ex });
    try {
      server.queue.push({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: assignFor('RUN') });
      await waitFor(() => preparing);
      let closed = false;
      const close = daemon.journal.close.bind(daemon.journal);
      daemon.journal.close = () => { closed = true; close(); };
      // The halt is set by supervisor.shutdown(); wait for that observable point instead of a fixed
      // number of loop turns — under CI load two settles let the gated run resume and spawn first.
      const halted = new Promise<void>((resolve) => {
        const shutdown = daemon.supervisor.shutdown.bind(daemon.supervisor);
        daemon.supervisor.shutdown = () => { resolve(); shutdown(); };
      });
      const stopping = daemon.stop();
      await halted;
      expect(closed).toBe(false);                                     // the run is still inside prepare
      release();
      await stopping;
      expect(closed).toBe(true);
      expect(s.ex.calls).not.toContain('spawn:j1');                   // halted: it never went on to spawn
    } finally {
      release();
      server.stop();
    }
  });

  test('crash closes the journal at once, drains nothing and touches no child; the next daemon meets the RUNNING row (D40, D67)', async () => {
    const server = fakeServer();
    const s = await setup(server);
    s.ex.onTick = () => undefined;
    const first = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => s.ex });
    server.queue.push({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: assignFor('RUN') });
    await waitFor(() => s.ex.ticks >= 1);
    first.crash();
    expect(() => first.journal.getJob('j1', 1)).toThrow();            // closed, not drained
    expect(s.ex.killed).toEqual([]);
    await first.stopped;                                              // the aborted loop ends
    await first.stop();                                               // a stop after a crash is a no-op
    const second = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => new FakeExecutor() });
    try {
      expect(second.bootId).not.toBe(first.bootId);
      expect(second.journal.getJob('j1', 1)).toMatchObject({ state: 'RUNNING', pid: 4242 });
    } finally {
      await second.stop();
      server.stop();
      s.ex.alive = false;
    }
  });

  test('refuses to start with a git older than 2.30, before it creates anything (D69)', async () => {
    const server = fakeServer();
    const s = await setup(server);
    const oldGit: Git = { run: async () => ({ code: 0, stdout: 'git version 2.29.2\n', stderr: '' }), ok: async () => 'git version 2.29.2\n' };
    await expect(startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, git: oldGit, executorFactory: () => s.ex })).rejects.toThrow(/git 2\.30 or newer/);
    await expect(stat(s.home.journalPath)).rejects.toThrow();
    await expect(stat(join(s.config.workspaceRoot, '.jobs'))).rejects.toThrow();
    server.stop();
  });
});

/**
 * review-1118 US-001: the ASSIGN's `repo.cloneUrl` is the server's word about where the runner clones; `http:` and
 * `file:` are admitted only by the test-only `allowLocalCloneUrls`, which the CLI never sets.
 */
describe('startDaemon, clone URL policy (US-001)', () => {
  /** A unix socket path is at most 100 bytes, so the socket dir sits directly in $TMPDIR (as daemon-thread.spec.ts does). */
  const shortDirs: string[] = [];
  const shortSocketDir = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'x'));
    shortDirs.push(dir);
    return dir;
  };
  afterAll(async () => { await Promise.all(shortDirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

  /** An ASSIGN whose clone URL is a local path: refused unless the daemon was started with the test-only option. */
  const localAssign = (): FleetCommandOut => ({
    commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1,
    payload: assignFor('RUN', { repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'file:///tmp/x.git' } }),
  });
  const ackFor = (server: FakeServer, commandId: string) =>
    server.syncs.flatMap((sync) => sync.commandAcks).find((ack) => ack.commandId === commandId);

  test('AC-10: an ASSIGN with a file:// cloneUrl is rejected as invalid cloneUrl, with no job row', async () => {
    const server = fakeServer();
    const s = await setup(server, { socketDir: await shortSocketDir() });
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, executorFactory: () => s.ex });
    try {
      await waitFor(() => server.syncs.length >= 1);
      server.queue.push(localAssign());
      await waitFor(() => ackFor(server, 'c1') !== undefined);
      expect(ackFor(server, 'c1')).toEqual({ commandId: 'c1', leaseEpoch: 1, result: 'rejected', detail: 'invalid cloneUrl' });
      expect(daemon.journal.getJob('j1', 1)).toBeNull();
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('AC-11: the same ASSIGN is accepted when the daemon is started for tests with allowLocalCloneUrls', async () => {
    const server = fakeServer();
    const s = await setup(server, { socketDir: await shortSocketDir() });
    const daemon = await startDaemon({ fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, allowLocalCloneUrls: true, executorFactory: () => s.ex });
    try {
      await waitFor(() => server.syncs.length >= 1);
      server.queue.push(localAssign());
      await waitFor(() => ackFor(server, 'c1') !== undefined);
      expect(ackFor(server, 'c1')).toEqual({ commandId: 'c1', leaseEpoch: 1, result: 'ok' });
      expect(daemon.journal.getJob('j1', 1)).not.toBeNull();
    } finally {
      await daemon.stop();
      server.stop();
    }
  });
});

describe('startDaemon, capabilities from nax (D95, D97, D102, D103)', () => {
  /** A socket dir short enough for a unix socket path wherever $TMPDIR is; removed with the file's other temps. */
  const shortDirs: string[] = [];
  const shortSocketDir = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'x'));
    shortDirs.push(dir);
    return dir;
  };
  afterAll(async () => { await Promise.all(shortDirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
  async function probed(server: FakeServer, nax: FakeNaxCli, dirs: { socketDir?: string } = {}) {
    const s = await setup(server, dirs);
    const config = parseRunnerConfig({
      serverUrl: server.url, workspaceRoot: join(s.base, 'ws'), naxHome: join(s.base, 'naxhome'), jobRetentionDays: 1, socketDir: dirs.socketDir ?? join(s.base, 's'),
    }, {});
    const start = (over: Partial<Parameters<typeof startDaemon>[0]> = {}) =>
      startDaemon({ fetchFn: server.fetch, home: s.home, config, identity: s.identity, tuning, nax, executorFactory: () => s.ex, ...over });
    return { ...s, config, start };
  }
  const withCapabilities = (server: FakeServer) => server.syncs.filter((sync) => sync.capabilities !== undefined);

  test('without a capabilities block the first sync carries what nax reported; the workspace root was checked for trust', async () => {
    const server = fakeServer();
    const nax = new FakeNaxCli({ version: '0.83.1' });
    const p = await probed(server, nax);
    const log = createMemoryLogger();
    const daemon = await p.start({ log });
    try {
      await waitFor(() => server.syncs.length >= 1);
      expect(server.syncs[0].capabilities).toMatchObject({ nax: { version: '0.83.1' }, profiles: {}, sandbox: { available: true }, executors: ['host'] });
      // US-002: no injected ACP probe, so this report carries no offers at all.
      expect(server.syncs[0].capabilities?.threadBackends).toEqual({ native: [], acp: [] });
      expect(nax.calls.some((c) => c.args[0] === 'trust' && c.args[c.args.length - 1] === p.config.workspaceRoot)).toBe(true);
      expect(log.lines.some((l) => l.message.includes('nax is not probed'))).toBe(false);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('D97: nax older than 0.83.1 stops the start with NaxUnavailableError; nothing is sent', async () => {
    const server = fakeServer();
    const p = await probed(server, new FakeNaxCli({ version: '0.83.0' }));
    await expect(p.start()).rejects.toBeInstanceOf(NaxUnavailableError);
    expect(server.syncs).toEqual([]);
    server.stop();
  });

  test('Review focus 4, D103: an untrusted workspace root stops the start and names the nax trust add command', async () => {
    const server = fakeServer();
    const p = await probed(server, new FakeNaxCli({ trusted: false }));
    const failure = p.start();
    await expect(failure).rejects.toBeInstanceOf(WorkspaceUntrustedError);
    await expect(failure).rejects.toThrow(`nax trust add ${p.config.workspaceRoot} --yes`);
    expect(server.syncs).toEqual([]);
    server.stop();
  });

  test('D102: reprobe sends a changed report once; an unchanged one is not resent', async () => {
    const server = fakeServer();
    const nax = new FakeNaxCli({ version: '0.83.1' });
    const p = await probed(server, nax);
    const daemon = await p.start();
    try {
      await waitFor(() => withCapabilities(server).length === 1 && server.syncs.length >= 2);
      await daemon.reprobe();
      await Bun.sleep(50);
      expect(withCapabilities(server)).toHaveLength(1);
      nax.answers = { ...nax.answers, version: '0.84.0' };
      await daemon.reprobe();
      await waitFor(() => withCapabilities(server).length === 2);
      expect(withCapabilities(server)[1].capabilities?.nax.version).toBe('0.84.0');
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('Review focus 3: a probe that fails after start keeps the last report, warns, and the daemon keeps syncing', async () => {
    const server = fakeServer();
    const nax = new FakeNaxCli({ version: '0.83.1' });
    const p = await probed(server, nax);
    const log = createMemoryLogger();
    const daemon = await p.start({ log });
    try {
      await waitFor(() => server.syncs.length >= 2);
      const gone: NaxResult = { code: 127, stdout: '', stderr: 'nax: not found', timedOut: false };
      nax.answers = { ...nax.answers, version: gone };
      await daemon.reprobe();
      expect(log.lines.some((l) => l.level === 'warn' && l.message.includes('capability probe failed'))).toBe(true);
      const before = server.syncs.length;
      await waitFor(() => server.syncs.length > before);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('D102: the periodic probe runs every capabilityProbeMs', async () => {
    const server = fakeServer();
    const nax = new FakeNaxCli();
    const p = await probed(server, nax);
    const daemon = await p.start({ tuning: { ...tuning, capabilityProbeMs: 30 } });
    try {
      await waitFor(() => nax.calls.filter((c) => c.args[0] === '--version').length >= 3);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  // thread-agents-modes US-002: the one seam the daemon adds — an ACP probe the production `run` command supplies,
  // so a real sync advertises its agents without this host having any of them installed.
  test('AC-4: reprobes after the second sync response without waiting for the periodic timer', async () => {
    const server = fakeServer({ reprobeOnSync: 2 });
    const nax = new FakeNaxCli({ version: '0.83.1' });
    const p = await probed(server, nax, { socketDir: await shortSocketDir() });
    let probes = 0;
    const daemon = await p.start({ acpProbe: async () => { probes += 1; return []; }, tuning: { ...tuning, capabilityProbeMs: 60_000 } });
    try {
      await waitFor(() => server.syncs.length >= 1);
      const beforeSecondResponse = probes;
      await waitFor(() => server.syncs.length >= 2 && probes > beforeSecondResponse);
      expect(probes).toBe(beforeSecondResponse + 1);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('US-002 AC-14: an injected acpProbe puts its logged-in agents in the synced threadBackends, with no host login', async () => {
    const server = fakeServer();
    // A unix socket path is at most 100 bytes, so the socket dir sits directly in $TMPDIR: a deep TMPDIR still fits.
    const p = await probed(server, new FakeNaxCli({ version: '0.83.1' }), { socketDir: await shortSocketDir() });
    const offers = [
      { agent: 'claude' as const, launchable: true, loggedIn: true, models: ['claude-sonnet-4-5'], efforts: ['high'] },
      { agent: 'codex' as const, launchable: true, loggedIn: false, models: [], efforts: [] },
    ];
    const daemon = await p.start({ acpProbe: async () => offers });
    try {
      await waitFor(() => server.syncs.length >= 1);
      expect(server.syncs[0].capabilities?.threadBackends).toEqual({ native: [], acp: ['claude'], acpOffers: offers });
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  // cursor-reasoning-efforts US-006: the daemon hands the one store to the capability probe, which reports the Cursor
  // table for the agents its own probe confirmed, in the very first report the server sees.
  test('US-006 AC-9: a daemon with a confirmed Cursor probe and a variant store reports threadAcpModelEfforts', async () => {
    const server = fakeServer();
    const p = await probed(server, new FakeNaxCli({ version: '0.83.1' }), { socketDir: await shortSocketDir() });
    const store = createAcpModelVariantStore();
    store.set('cursor', cursorModelVariants([
      'gpt-5.5[context=272k,reasoning=low]',
      'gpt-5.5[context=272k,reasoning=medium]',
      'gpt-5.5[context=272k,reasoning=high]',
    ]));
    const offers: ThreadAcpOffer[] = [
      { agent: 'cursor', launchable: true, loggedIn: true, models: ['gpt-5.5'], efforts: [], checkedAt: '2026-11-22T02:00:00.000Z' },
    ];
    const daemon = await p.start({ acpProbe: async () => offers, acpModelVariants: store });
    try {
      await waitFor(() => server.syncs.length >= 1);
      expect(server.syncs[0].capabilities?.threadAcpModelEfforts).toEqual({ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } });
    } finally {
      await daemon.stop();
      server.stop();
    }
  });
});

describe('threadSessionFactoryOptions (cursor-reasoning-efforts US-006)', () => {
  test('AC-10: the helper carries the injected store and every other factory option through unchanged', () => {
    const store = createAcpModelVariantStore();
    const nativeModels = async () => ({ models: ['m/x'], defaultModel: 'm/x' });
    const processes = { spawned: () => undefined, exited: () => undefined };
    const privatePaths = async () => [];
    const options = threadSessionFactoryOptions({
      homeDir: '/home', naxHome: '/nax', nativeModels, privatePaths, selfCommand: ['bun', 'main.ts'], processes, acpModelVariants: store,
    });
    expect(options.acpModelVariants).toBe(store);
    expect(options.homeDir).toBe('/home');
    expect(options.naxHome).toBe('/nax');
    expect(options.nativeModels).toBe(nativeModels);
    expect(options.privatePaths).toBe(privatePaths);
    expect(options.selfCommand).toEqual(['bun', 'main.ts']);
    expect(options.processes).toBe(processes);
    // A daemon with no store keeps the key off, so the factory resolves no variants at all.
    expect('acpModelVariants' in threadSessionFactoryOptions({ homeDir: '/home', naxHome: '/nax', nativeModels, privatePaths: async () => [], selfCommand: ['bun'], processes })).toBe(false);
  });
});

describe('startDaemon, thread records', () => {
  test('moves the records of an older layout before it resolves', async () => {
    const server = fakeServer();
    const s = await setup(server, { socketDir: join(tmpdir(), `r-${process.pid}`) });
    await mkdir(join(s.home.dir, 'threads', 't1'), { recursive: true });
    await writeFile(join(s.home.dir, 'threads', 't1', 'thread.json'), '{}');
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log: createMemoryLogger(), executorFactory: () => s.ex,
    });
    try {
      expect(await readFile(join(s.home.dir, 'thread-records', 't1', 'thread.json'), 'utf8')).toBe('{}');
      await expect(stat(join(s.home.dir, 'threads', 't1', 'thread.json'))).rejects.toThrow();
    } finally {
      await daemon.stop();
      server.stop();
    }
  });
});

/**
 * OPS-1: launchd appends every line to runner.log and never rotates it, so the daemon bounds it itself — once at
 * start and then every `runnerLogCheckMs`.
 */
describe('startDaemon, runner.log rotation (OPS-1)', () => {
  const LOG = 'runner.log';
  /**
   * A unix socket path is at most 100 bytes and the socket name is 21 of them, so a socket dir nested inside a temp
   * home has ~78 bytes. The rotation assertions never touch a socket, so they point the socket dir one level up
   * from the temp home and stay runnable wherever $TMPDIR is deep. The pid keeps two concurrent runs of this file
   * (a dev's `bun test` beside a CI run) out of each other's sockets while staying inside that budget.
   */
  const SOCKET_DIR = join(tmpdir(), `s-${process.pid}`);

  test('AC-13: an oversized runner.log is rotated by the time startDaemon resolves', async () => {
    const server = fakeServer();
    const s = await setup(server, { socketDir: SOCKET_DIR });
    await mkdir(s.home.dir, { recursive: true });
    await writeFile(join(s.home.dir, LOG), 'x'.repeat(25));
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity,
      tuning: { ...tuning, runnerLogMaxBytes: 10 }, log: createMemoryLogger(), executorFactory: () => s.ex,
    });
    try {
      expect(await readFile(join(s.home.dir, `${LOG}.1`), 'utf8')).toBe('x'.repeat(25));
      expect(await readFile(join(s.home.dir, LOG), 'utf8')).toBe('');
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('AC-14: the periodic check rotates a log that grew after the daemon started', async () => {
    const server = fakeServer();
    const s = await setup(server, { socketDir: SOCKET_DIR });
    await mkdir(s.home.dir, { recursive: true });
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity,
      tuning: { ...tuning, runnerLogMaxBytes: 10, runnerLogCheckMs: 20 }, log: createMemoryLogger(), executorFactory: () => s.ex,
    });
    try {
      await expect(stat(join(s.home.dir, LOG))).rejects.toThrow();          // a missing log at start rotates nothing
      await writeFile(join(s.home.dir, LOG), 'y'.repeat(25));
      await waitFor(async () => {
        try {
          return (await readFile(join(s.home.dir, `${LOG}.1`), 'utf8')).length === 25;
        } catch {
          return false;
        }
      }, { timeoutMs: 1_000, intervalMs: 10 });
      expect(await readFile(join(s.home.dir, `${LOG}.1`), 'utf8')).toBe('y'.repeat(25));
    } finally {
      await daemon.stop();
      server.stop();
    }
  });

  test('AC-15: a runner.log that is a directory only warns; the daemon starts and keeps running', async () => {
    const server = fakeServer();
    const s = await setup(server, { socketDir: SOCKET_DIR });
    await mkdir(join(s.home.dir, LOG), { recursive: true });
    const log = createMemoryLogger();
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity,
      tuning, log, executorFactory: () => s.ex,
    });
    try {
      expect(log.lines.some((l) => l.level === 'warn' && l.message.includes('could not rotate runner.log'))).toBe(true);
      await waitFor(() => server.syncs.length >= 1);
    } finally {
      await daemon.stop();
      server.stop();
    }
  });
});

/**
 * US-001: the graceful stop closes the broker before it joins the outstanding runs, cleanups and command-outcome
 * writers, and closes the journal last. A run that waits for a broker credential must not hold the stop for the
 * credential timeout.
 */
describe('startDaemon, graceful stop (US-001)', () => {
  const shortDirs: string[] = [];
  const shortSocketDir = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'x'));
    shortDirs.push(dir);
    return dir;
  };
  afterAll(async () => { await Promise.all(shortDirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

  test('AC-6: the broker close releases the credential waiter before the drain joins, and the retirement settles before the journal closes', async () => {
    const server = fakeServer();
    const s = await setup(server, { socketDir: await shortSocketDir() });
    const order: string[] = [];
    let broker: CredentialBroker | undefined;
    let credential: { reason: string } | undefined;
    let preparing = false;
    s.ex.prepare = async (job, options) => {
      preparing = true;
      const current = broker;
      if (!current) throw new Error('the daemon did not hand its broker to the executor');
      // The run waits for a broker credential. The halt alone does not release it: only the broker's close does.
      const watcher = (async () => { while (!options?.isCancelled?.()) await Bun.sleep(5); order.push('halted'); })();
      const answer = await current.freshToken(job, 0);
      await watcher;
      const reason = answer.ok ? 'granted' : answer.reason;
      credential = { reason };
      order.push('credential-released');
      return { ok: false, cancelled: true, reason };
    };
    const daemon = await startDaemon({
      fetchFn: server.fetch, home: s.home, config: s.config, identity: s.identity, tuning, log: createMemoryLogger(),
      executorFactory: (b) => {
        broker = b;
        const closeAll = b.closeAll.bind(b);
        b.closeAll = async () => { order.push('broker-close'); await closeAll(); };
        return s.ex;
      },
    });
    try {
      server.queue.push({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: assignFor('RUN') });
      await waitFor(() => preparing);
      server.queue.push({ commandId: 'a1', type: 'ABANDON', jobId: 'j1', leaseEpoch: 1, payload: { reason: 'stale_lease' } });
      await waitFor(() => order.includes('halted'));               // the retirement started and halted the run
      expect(s.ex.calls).not.toContain('cleanup:j1');             // it waits behind the run that holds the repo lock

      const close = daemon.journal.close.bind(daemon.journal);
      let recordAtClose: unknown;
      let callsAtClose: string[] = [];
      daemon.journal.close = () => {
        recordAtClose = daemon.journal.getCommand('a1');
        callsAtClose = [...s.ex.calls];
        order.push('journal-close');
        close();
      };
      const idle = daemon.supervisor.idle.bind(daemon.supervisor);
      daemon.supervisor.idle = async () => { order.push('drain-join'); const result = await idle(); order.push('drain-done'); return result; };

      await daemon.stop();

      expect(order.indexOf('broker-close')).toBeLessThan(order.indexOf('drain-join'));   // the broker closes before the drain joins
      expect(credential?.reason).toBe('cancelled');                                    // the close released it, not the 120 s timeout
      expect(callsAtClose).toContain('cleanup:j1');                                     // the retirement settled
      expect(recordAtClose).toMatchObject({ result: 'ok', type: 'ABANDON' });           // and its outcome write
      expect(order.at(-1)).toBe('journal-close');                                       // the journal closes last
    } finally {
      await daemon.stop();
      server.stop();
    }
  });
});
