// apps/runner/test/unit/daemon-leftovers.spec.ts
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { JobLeftovers, SyncRequest, SyncResponse } from '@nathapp/fleet-protocol';
import { parseRunnerConfig, resolveHome, type RunnerConfig, type RunnerHome } from '../../src/config/runner-config';
import { startDaemon, type DaemonHandle, type DaemonOptions } from '../../src/daemon/daemon';
import { LeftoverWatch } from '../../src/daemon/leftover-watch';
import type { Tuning } from '../../src/daemon/tuning';
import { jobMarker } from '../../src/executor/job-marker';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import type { FetchFn } from '../../src/sync/http';
import { assignFor } from '../helpers/assign';
import { FakeExecutor } from '../helpers/fake-executor';
import { isolateGit } from '../helpers/git-fixture';
import { isNaxSandboxed } from '../helpers/test-environment';
import { makeTempDirs } from '../helpers/tmp';
import { waitFor } from '../helpers/wait';
import { withEnv } from '../helpers/with-env';

const tmp = makeTempDirs();
beforeAll(() => { isolateGit(); });
afterAll(async () => {
  await Promise.all(socketDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await tmp.cleanup();
});

const SERVER = 'https://runner.test';
const empty: SyncResponse = { jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] };

type Spawned = ReturnType<typeof Bun.spawn>;
const spawned: Spawned[] = [];
const socketDirs: string[] = [];
afterEach(async () => {
  for (const proc of spawned.splice(0)) {
    proc.kill('SIGKILL');
    await proc.exited;
  }
});

/**
 * A folder for the runner's credential sockets. A unix socket path is at most 100 bytes and the socket name is 21 of
 * them, so the folder is a short name of its own: a home under a long temp root is too deep for one.
 */
let socketSeq = 0;
async function socketDir(): Promise<string> {
  socketSeq += 1;
  const dir = join(tmpdir(), `kd${process.pid.toString(36)}${socketSeq}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  socketDirs.push(dir);
  return dir;
}

/**
 * A `ps` of this spec's own, in a folder on the daemon's `PATH`: it touches `ps-started` when the listing begins and
 * waits until `ps-release` exists, then prints nothing. So a look is still running for as long as the spec needs it to
 * be, on any host and inside the sandbox alike, and the daemon's other commands are unaffected.
 */
async function slowListing(base: string) {
  const bin = join(base, 'bin');
  const startedAt = join(base, 'ps-started');
  const release = join(base, 'ps-release');
  await mkdir(bin, { recursive: true });
  const ps = join(bin, 'ps');
  await writeFile(ps, '#!/bin/sh\n: > "$FAKE_PS_STARTED"\nwhile [ ! -f "$FAKE_PS_RELEASE" ]; do sleep 0.01; done\nexit 0\n');
  await chmod(ps, 0o755);
  return {
    env: { PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`, FAKE_PS_STARTED: startedAt, FAKE_PS_RELEASE: release },
    started: (): Promise<void> => waitFor(
      async () => { try { await stat(startedAt); return true; } catch { return false; } },
      { timeoutMs: 20_000, message: 'waitFor: the leftover listing never started' },
    ),
    release: (): Promise<void> => writeFile(release, '').then(() => undefined),
  };
}

/**
 * A `ps` of this spec's own, in a folder on the daemon's `PATH`: it lists one marked process for as long as that
 * process lives, in the formats of both systems (the process table of both, the plain command listing and the listing
 * with the environment), and prints nothing once the process is gone. So a stop pass ends after the process it
 * signalled has ended, on any host and inside the sandbox alike (a real `ps` is refused there).
 */
async function listedProcess(base: string, row: { pid: number; uid: number; comm: string; command: string; env: string }) {
  const bin = join(base, 'bin');
  await mkdir(bin, { recursive: true });
  const rows = {
    darwinEnv: `${row.pid} ${row.command} ${row.env}`,
    darwinPlain: `${row.pid} ${row.command}`,
    linux: `${row.pid} 1 ${row.uid} S ${row.comm}`,
  };
  const files = {
    env: join(base, 'ps-darwin-env'), plain: join(base, 'ps-darwin-plain'), linux: join(base, 'ps-linux'),
  };
  await writeFile(files.env, `${rows.darwinEnv}\n`);
  await writeFile(files.plain, `${rows.darwinPlain}\n`);
  await writeFile(files.linux, `${rows.linux}\n`);
  const ps = join(bin, 'ps');
  await writeFile(ps, [
    '#!/bin/sh',
    'kill -0 "$FAKE_PS_PID" 2>/dev/null || exit 0',
    'case "$*" in',
    '  *-E*) cat "$FAKE_PS_DARWIN_ENV" ;;',
    '  *command=*) cat "$FAKE_PS_DARWIN_PLAIN" ;;',
    '  *) cat "$FAKE_PS_LINUX" ;;',
    'esac',
    '',
  ].join('\n'));
  await chmod(ps, 0o755);
  return {
    env: {
      PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`,
      FAKE_PS_PID: String(row.pid), FAKE_PS_DARWIN_ENV: files.env, FAKE_PS_DARWIN_PLAIN: files.plain, FAKE_PS_LINUX: files.linux,
    },
  };
}

/** One runner home, its configuration and a fake API that records every sync request it answers. */
async function runner(prefix: string, response: SyncResponse | (() => SyncResponse) = empty) {
  const base = await tmp.make(prefix);
  const home = resolveHome({}, join(base, 'home'));
  await mkdir(home.dir, { recursive: true });
  const config: RunnerConfig = parseRunnerConfig({
    serverUrl: SERVER, workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'), jobRetentionDays: 1, socketDir: await socketDir(),
    capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true }, tools: { git: true, gh: true, glab: false }, executors: ['host'] },
  }, {});
  const syncs: SyncRequest[] = [];
  const fetchFn: FetchFn = async (rawUrl, init) => {
    const url = new URL(new Request(rawUrl, init).url);
    const envelope = (data: unknown): Response => new Response(JSON.stringify({ ret: 0, data }), { status: 200 });
    if (url.pathname === '/api/fleet/runner/me') return envelope({ id: 'r1', name: 'box', labels: [], capacity: 1, enabled: true });
    if (url.pathname === '/api/fleet/runner/sync') {
      syncs.push(JSON.parse(String(init?.body ?? '{}')) as SyncRequest);
      await Bun.sleep(10);
      return envelope(typeof response === 'function' ? response() : response);
    }
    return new Response('nope', { status: 404 });
  };
  const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: SERVER, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
  const log = createMemoryLogger();
  const start = (over: Partial<Tuning> = {}, options: Partial<DaemonOptions> = {}): Promise<DaemonHandle> => startDaemon({
    fetchFn, home, config, identity, log, executorFactory: () => new FakeExecutor(),
    tuning: { syncMinGapMs: 5, statusPollMs: 5, ackPollMs: 5, ...over },
    ...options,
  });
  return { base, home, config, identity, syncs, log, start };
}

/** One finished job of this runner, in the journal the daemon opens. */
function finishJob(home: RunnerHome, workspaceRoot: string, jobId: string): void {
  const journal = Journal.open(home.journalPath);
  try {
    journal.insertJob({ assign: assignFor('RUN', { jobId }), leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(workspaceRoot, '.jobs', jobId) });
    journal.markDone(jobId, 1);
  } finally {
    journal.close();
  }
}

/**
 * A bun process of this spec's own that lives until it is killed, with the marker of one job on its PATH and nothing
 * else of this process's environment: a job's leftovers look like this.
 */
function markedBun(workspaceRoot: string, jobId: string): number {
  const kept = ['HOME', 'TMPDIR'].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]] as const]));
  const proc = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
    cwd: '/', detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    env: { PATH: `${jobMarker(workspaceRoot, jobId)}${delimiter}/usr/bin${delimiter}/bin`, ...Object.fromEntries(kept) },
  });
  spawned.push(proc);
  return proc.pid;
}

const reportsOf = (syncs: readonly SyncRequest[]): JobLeftovers[] => syncs.flatMap((sync) => sync.leftovers ?? []);

describe('restart waiting for the leftover watch', () => {
  // Hold the restart at idle() without depending on the timing of ps or the host's process table.
  async function pendingRestart() {
    let first = true;
    const w = await runner('dl-restart', () => {
      if (!first) return empty;
      first = false;
      return { ...empty, restart: true };
    });
    const drained = Promise.withResolvers<void>();
    const idle = spyOn(LeftoverWatch.prototype, 'idle').mockReturnValue(drained.promise);
    try {
      const daemon = await w.start({}, { supervised: true });
      await waitFor(() => idle.mock.calls.length > 0 && w.syncs.some((sync) => sync.freeSlots === 0));
      return { ...w, daemon, resume: drained.resolve };
    } finally {
      idle.mockRestore();
    }
  }

  test.each(['crash', 'stop'] as const)('%s cancels the deferred journal check', async (method) => {
    const { daemon, resume } = await pendingRestart();
    try {
      const stopping = daemon[method]();
      const reads = spyOn(daemon.journal, 'activeJobs');
      resume();
      await stopping;
      expect(await daemon.stopped).toBe('stopped');
      expect(reads).not.toHaveBeenCalled();
    } finally {
      await daemon.stop();
    }
  });

  test('a failed deferred journal check refuses the restart and restores capacity', async () => {
    const { daemon, resume, syncs, log } = await pendingRestart();
    try {
      const before = syncs.length;
      spyOn(daemon.journal, 'activeJobs').mockImplementationOnce(() => { throw new Error('journal read failed'); });
      resume();
      await waitFor(() => syncs.length >= before + 3);
      expect(log.lines.some((line) => line.level === 'warn' && /refusing to restart/.test(line.message))).toBe(true);
      expect(syncs.slice(before).some((sync) => sync.freeSlots > 0)).toBe(true);
    } finally {
      await daemon.stop();
    }
  });
});

describe('daemon stop-leftovers responses (operator-leftovers US-007)', () => {
  test.skipIf(isNaxSandboxed())('AC-3: stops a real detached bun leftover named by the sync answer', async () => {
    const w = await runner('dl-stop-response', { ...empty, stopLeftovers: ['job-stop'] });
    finishJob(w.home, w.config.workspaceRoot, 'job-stop');
    const pid = markedBun(w.config.workspaceRoot, 'job-stop');
    const daemon = await w.start();
    try {
      await waitFor(() => {
        try { process.kill(pid, 0); return false; } catch { return true; }
      }, { timeoutMs: 15_000, message: 'marked leftover was not stopped' });
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  /**
   * Review B6: one answer carried both a leftover stop and the restart. koda consumed the one-shot stop with that
   * answer; the shutdown that follows closes the watch, which clears its queued passes and fences every signal. The
   * restart therefore waits for the accepted pass to end, and the leftover is gone by the time it is reported.
   */
  test('a restart in the same answer as a stop is only reported once the accepted stop pass has ended', async () => {
    const combined: SyncResponse = { ...empty, stopLeftovers: ['job-restart'], restart: true };
    let answers = 0;
    const w = await runner('dl-combined', () => {
      answers += 1;
      return answers === 1 ? combined : empty;
    });
    finishJob(w.home, w.config.workspaceRoot, 'job-restart');
    const pid = markedBun(w.config.workspaceRoot, 'job-restart');
    const listing = await listedProcess(w.base, {
      pid, uid: process.getuid?.() ?? 0, comm: process.execPath, command: 'bun -e setInterval',
      env: `PATH=${jobMarker(w.config.workspaceRoot, 'job-restart')}:/usr/bin:/bin`,
    });
    await withEnv(listing.env, async () => {
      const daemon = await w.start({}, { supervised: true });
      try {
        const reason = await daemon.stopped;
        expect(reason).toMatchObject({ kind: 'restart' });
        // The stop was accepted by the same answer: it ended before the restart, not after it.
        expect(() => process.kill(pid, 0)).toThrow();
        expect(w.log.lines.map((line) => line.message)).toContain('leftover watch: stop pass');
      } finally {
        await daemon.stop();
      }
    });
  }, 30_000);

  /**
   * Review B9: the restart request is checked when it arrives, but the restart itself waits for the stop work the same
   * answer accepted, and the sync loop goes on through that wait. A job assigned in the window — here delivered by
   * the answer to a sync of the drain — is one a restart would strand, so the checkpoint right before the commit
   * reads the journal again and refuses the restart. Nothing of the accepted stop work is lost, and the runner goes
   * on with the job it was given.
   */
  test('a job assigned while the accepted stop work drains refuses the restart (review B9)', async () => {
    let answers = 0;
    let deliver = false;
    const w = await runner('dl-drain', () => {
      answers += 1;
      if (answers === 1) return { ...empty, stopLeftovers: ['job-drain'], restart: true };
      if (deliver) {
        deliver = false;
        return { ...empty, commands: [{ commandId: 'c-late', type: 'ASSIGN', jobId: 'job-late', leaseEpoch: 1, payload: assignFor('RUN', { jobId: 'job-late' }) }] };
      }
      return empty;
    });
    finishJob(w.home, w.config.workspaceRoot, 'job-drain');
    const termSeen = join(w.base, 'term-seen');
    // A leftover of the finished job that holds the accepted pass in flight: it ignores SIGTERM, so the pass keeps
    // listing it until this spec ends it.
    const proc = Bun.spawn([process.execPath, '-e', 'process.on("SIGTERM", () => { require("node:fs").writeFileSync(process.env.TERM_SEEN, "yes"); }); setInterval(() => {}, 1000)'], {
      cwd: '/', detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
      env: { PATH: `${jobMarker(w.config.workspaceRoot, 'job-drain')}${delimiter}/usr/bin${delimiter}/bin`, TERM_SEEN: termSeen },
    });
    spawned.push(proc);
    const listing = await listedProcess(w.base, {
      pid: proc.pid, uid: process.getuid?.() ?? 0, comm: process.execPath, command: 'bun -e setInterval',
      env: `PATH=${jobMarker(w.config.workspaceRoot, 'job-drain')}:/usr/bin:/bin`,
    });
    const ex = new FakeExecutor();   // the assigned job stays in flight: the restart would strand it
    await withEnv(listing.env, async () => {
      const daemon = await w.start({}, { supervised: true, executorFactory: () => ex });
      let settled: unknown = 'running';
      void daemon.stopped.then((reason) => { settled = reason; });
      try {
        // The accepted stop pass is in flight: the leftover saw its SIGTERM and is still listed.
        await waitFor(async () => { try { await stat(termSeen); return true; } catch { return false; } }, { timeoutMs: 15_000, message: 'the stop pass never reached the leftover' });
        // Review B9: while the restart waits for that pass, no free slot is advertised, so koda offers no work.
        await waitFor(() => w.syncs.some((sync) => sync.freeSlots === 0), { timeoutMs: 15_000, message: 'the draining runner still advertised a free slot' });
        // A job arrives in that window.
        deliver = true;
        await waitFor(() => daemon.journal.getJob('job-late', 1) !== undefined, { timeoutMs: 15_000, message: 'the assignment never reached the journal' });
        // The leftover goes, so the accepted pass ends and the checkpoint before the commit is reached.
        proc.kill('SIGKILL');
        await proc.exited;
        await waitFor(() => w.log.lines.some((line) => line.level === 'warn' && /refusing to restart/.test(line.message) && /strand/.test(line.message)), { timeoutMs: 20_000, message: 'the restart was not refused' });
        // Refused, not deferred: the loop was never stopped and the job that arrived is still this runner's work.
        const before = w.syncs.length;
        await waitFor(() => w.syncs.length > before, { timeoutMs: 15_000, message: 'the daemon stopped syncing after the refusal' });
        expect(settled).toBe('running');
        expect(daemon.journal.getJob('job-late', 1)?.cancelRequestedAt).toBeNull();
        expect(daemon.journal.getJob('job-late', 1)?.doneAt).toBeNull();
      } finally {
        ex.alive = false;
        await daemon.stop();
      }
    });
  }, 60_000);

  test.skipIf(isNaxSandboxed())('AC-4: daemon stop during TERM grace does not kill an ignoring leftover', async () => {
    const w = await runner('dl-stop-grace', { ...empty, stopLeftovers: ['job-ignore-term'] });
    finishJob(w.home, w.config.workspaceRoot, 'job-ignore-term');
    const termSeen = join(w.base, 'term-seen');
    const proc = Bun.spawn([process.execPath, '-e', 'process.on("SIGTERM", () => { require("node:fs").writeFileSync(process.env.TERM_SEEN, "yes"); }); setInterval(() => {}, 1000)'], {
      cwd: '/', detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
      env: { PATH: `${jobMarker(w.config.workspaceRoot, 'job-ignore-term')}${delimiter}/usr/bin${delimiter}/bin`, TERM_SEEN: termSeen },
    });
    spawned.push(proc);
    const daemon = await w.start();
    try {
      await waitFor(async () => {
        try { await stat(termSeen); return true; } catch { return false; }
      }, { timeoutMs: 15_000, message: 'leftover never received SIGTERM' });
      await daemon.stop();
      await Bun.sleep(6_000);
      expect(() => process.kill(proc.pid, 0)).not.toThrow();
    } finally {
      await daemon.stop();
      proc.kill('SIGKILL');
      await proc.exited;
    }
  }, 30_000);
});

describe('a daemon reports what its finished jobs left behind (operator-leftovers US-005)', () => {
  // The listing reads `ps`, which the sandbox of a nax session refuses.
  test.skipIf(isNaxSandboxed())('AC-6: a finished job with a live marked bun process is sent in leftovers of a sync request', async () => {
    const w = await runner('dl-report');
    finishJob(w.home, w.config.workspaceRoot, 'job-left');
    expect(markedBun(w.config.workspaceRoot, 'job-left')).toBeGreaterThan(1);
    const daemon = await w.start();
    try {
      await waitFor(() => reportsOf(w.syncs).some((entry) => entry.jobId === 'job-left'), { timeoutMs: 20_000 });
      const report = reportsOf(w.syncs).find((entry) => entry.jobId === 'job-left');
      expect(report?.processes).toBe(1);
      // `comm` as ps prints it: a name on Linux, a truncated path on macOS (US-003), never empty and never long.
      expect(report?.programs).toHaveLength(1);
      expect((report?.programs[0] ?? '').length).toBeGreaterThan(0);
      expect((report?.programs[0] ?? '').length).toBeLessThanOrEqual(60);
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  test.skipIf(isNaxSandboxed())('AC-7: a process started after the first look is reported by a later look', async () => {
    const w = await runner('dl-again');
    finishJob(w.home, w.config.workspaceRoot, 'job-late');
    const daemon = await w.start({ leftoverLookMs: 150 });
    try {
      // The first look found nothing, and an empty list is a report: the server is told there is nothing left.
      await waitFor(() => w.syncs.some((sync) => sync.leftovers !== undefined), { timeoutMs: 20_000 });
      expect(reportsOf(w.syncs)).toEqual([]);
      const before = w.syncs.length;

      expect(markedBun(w.config.workspaceRoot, 'job-late')).toBeGreaterThan(1);

      await waitFor(() => reportsOf(w.syncs.slice(before)).length > 0, { timeoutMs: 20_000 });
      expect(reportsOf(w.syncs.slice(before)).map((entry) => entry.jobId)).toEqual(['job-late']);
      expect(reportsOf(w.syncs.slice(before))[0]?.processes).toBe(1);
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  test.skipIf(isNaxSandboxed())('AC-8: a daemon with the marker of a finished job in its own environment reports no leftovers of that job', async () => {
    const w = await runner('dl-inherit');
    finishJob(w.home, w.config.workspaceRoot, 'job-inherited');
    finishJob(w.home, w.config.workspaceRoot, 'job-other');
    await withEnv({ KODA_RUNNER_INHERITED_MARKER: jobMarker(w.config.workspaceRoot, 'job-inherited') }, async () => {
      markedBun(w.config.workspaceRoot, 'job-inherited');
      markedBun(w.config.workspaceRoot, 'job-other');
      const daemon = await w.start();
      try {
        expect([...daemon.inheritedJobIds]).toEqual(['job-inherited']);
        await waitFor(() => reportsOf(w.syncs).some((entry) => entry.jobId === 'job-other'), { timeoutMs: 20_000 });
        expect(reportsOf(w.syncs).map((entry) => entry.jobId)).toContain('job-other');
        expect(reportsOf(w.syncs).map((entry) => entry.jobId)).not.toContain('job-inherited');
      } finally {
        await daemon.stop();
      }
    });
  }, 30_000);

  // No `ps` is needed here: the listing is a script of this spec's own that waits until the spec releases it, so the
  // look is still running when the daemon crashes.
  test('AC-9: crash() during a look leaves no unhandled rejection', async () => {
    const w = await runner('dl-crash');
    const listing = await slowListing(w.base);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      await withEnv(listing.env, async () => {
        const daemon = await w.start();
        try {
          await listing.started();
          daemon.crash();
          // The listing now ends: the look must end there instead of reading a journal that crash() closed.
          await listing.release();
          await Bun.sleep(300);
        } finally {
          await daemon.stop();
        }
      });
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections).toEqual([]);
  }, 30_000);

  // The other half of the fencing: a stop waits for the look in flight before the journal closes and the home is
  // released, so nothing reads a journal that is closed and nothing is left running on a home a successor took.
  test('stop() waits for a look in flight before it closes the journal', async () => {
    const w = await runner('dl-stop');
    const listing = await slowListing(w.base);
    await withEnv(listing.env, async () => {
      const daemon = await w.start();
      await listing.started();
      let stopped = false;
      const stopping = daemon.stop().then(() => { stopped = true; });
      await Bun.sleep(200);
      expect(stopped).toBe(false);   // the look has not ended yet, so the journal is still open
      await listing.release();
      await stopping;
      expect(stopped).toBe(true);
    });
  }, 30_000);
});
