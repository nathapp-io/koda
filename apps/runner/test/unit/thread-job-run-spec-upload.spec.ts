import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadAssign, ThreadWorktreeAssign } from '@nathapp/fleet-protocol';
import type { AgentSession } from '@nathapp/nax-agent';
import type { RepoCredentialProvider } from '../../src/credentials/broker';
import { createGit, type Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger, type MemoryLogger } from '../../src/logger';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { ThreadJobRun } from '../../src/thread/thread-job-run';
import { THREAD_SPEC_UPLOAD_CLOSE_MS, type ReportThreadSpecRefusalFn, type ThreadSpecUploadCall, type UploadThreadSpecVersionFn } from '../../src/thread/thread-spec-upload';
import { threadProjectWorktreeDir } from '../../src/thread/thread-paths';
import { assignFor } from '../helpers/assign';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { manualClock } from '../helpers/manual-clock';
import { waitFor } from '../helpers/wait';

/**
 * US-004: the runner uploads each worktree's feature spec at session start, at the end of every turn and once more
 * before the session closes. Real files and a real journal; only the upload route, the git binary of the REPO path and
 * the session factory are substituted.
 */
beforeAll(isolateGit);
const roots: string[] = [];
afterAll(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

const threadId = 't-spec';
const jobId = 'thread-spec-1';
const leaseEpoch = 1;
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0, threadSearchTimeoutMs: 1_000,
  threadSkillFetchTimeoutMs: 1_000, logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000,
  threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const turnEnd = { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' };
const idles: AgentSession = {
  id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
  async *send() { yield turnEnd as never; },
  answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
};
const sha256Of = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const specFile = (dir: string, feature: string): string => join(dir, '.nax', 'features', feature, 'spec.md');

async function writeSpec(dir: string, feature: string, content: string | Buffer): Promise<void> {
  await mkdir(join(dir, '.nax', 'features', feature), { recursive: true });
  await writeFile(specFile(dir, feature), content);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

/** A REPO session: one worktree on disk, no git binary work, a journal in memory and a manual clock. */
function repoSetup(options: {
  upload?: UploadThreadSpecVersionFn;
  report?: ReportThreadSpecRefusalFn;
  /** False leaves `ThreadHostDeps.uploadThreadSpecVersion` out entirely (US-004 AC-20). */
  withSeam?: boolean;
  initialMessage?: { messageId: string; text: string };
} = {}) {
  const root = join(import.meta.dir, `.thread-spec-upload-${crypto.randomUUID()}`);
  roots.push(root);
  const homeDir = join(root, 'runner-home');
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', jobId);
  const worktree = join(root, 'wt');
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const journal = Journal.open(':memory:');
  const thread: ThreadAssign = {
    threadId, action: 'SESSION', feature: 'f', resume: false, instructions: 'be helpful',
    backend: { kind: 'native', model: 'test' }, skills: [], initialMessage: options.initialMessage ?? null,
  };
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir });
  const log: MemoryLogger = createMemoryLogger();
  let streamRegistered = false;
  const upload = options.upload ?? (async () => ({ ok: true as const, version: 1, created: true }));
  const host = {
    sessions: { async open() { return { ok: true as const, session: idles, resumed: false }; } },
    credentials: {
      async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; },
      async release() {},
    },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir, workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree, tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; },
    ...(options.withSeam === false ? {} : { uploadThreadSpecVersion: upload }),
    ...(options.report === undefined ? {} : { reportThreadSpecRefusal: options.report }),
  };
  const logs = { register() { streamRegistered = true; }, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const deps = {
    journal, log, now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, host, tuning,
  };
  const run = new ThreadJobRun(deps, jobId, leaseEpoch);
  let starting: Promise<void> | undefined;
  return {
    root, worktree, jobDir, journal, log, clock, run,
    /** Starts the run and waits for the stream the commands need. */
    async started() {
      await mkdir(jobDir, { recursive: true });
      await mkdir(worktree, { recursive: true });
      starting = run.start('prepare');
      await waitFor(() => journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING' && streamRegistered);
    },
    writeSpec: (content: string | Buffer) => writeSpec(worktree, 'f', content),
    turn: (messageId: string) => run.command('THREAD_INPUT', { messageId, text: 'hi' }),
    state: () => journal.getJob(jobId, leaseEpoch)?.state,
    /** The turn released and its idle timer re-armed: the end of a turn, whatever its upload did. */
    turnEnded: async () => { await waitFor(() => run.idleSince !== null); },
    finish: async () => { run.halt(); await starting; journal.close(); },
  };
}

interface ProjectSpec { readonly repoId: string; readonly owner: string; readonly name: string; readonly feature: string }
const APP: ProjectSpec = { repoId: 'r1', owner: 'acme', name: 'app', feature: 'f' };
const LIB: ProjectSpec = { repoId: 'r2', owner: 'acme', name: 'lib', feature: 'g' };

/** A PROJECT session: two real origins, one prepared worktree each, so the live worktree set holds both. */
async function projectSetup(upload: UploadThreadSpecVersionFn) {
  const root = await mkdtemp(join(tmpdir(), 'thread-spec-project-'));
  roots.push(root);
  const homeDir = join(root, 'home');
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', jobId);
  const worktrees: ThreadWorktreeAssign[] = [];
  for (const spec of [APP, LIB]) {
    const origin = await makeOrigin(root, `origin-${spec.name}`, { files: { 'README.md': `${spec.name} main\n` } });
    worktrees.push({
      repoId: spec.repoId, owner: spec.owner, name: spec.name, defaultBranch: 'main',
      cloneUrl: origin.url, feature: spec.feature, baseRef: 'main',
    });
  }
  const thread: ThreadAssign = {
    threadId, kind: 'PROJECT', action: 'SESSION', feature: `thread-${threadId}`, resume: false,
    instructions: 'help', initialMessage: null, backend: { kind: 'native', model: 'test' }, skills: [],
    projectRepos: [], worktrees,
  };
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir });
  const log: MemoryLogger = createMemoryLogger();
  let streamRegistered = false;
  const provider: RepoCredentialProvider = {
    async acquireRepo() { return { ok: true, credentials: { helper: null, binDir: null } }; },
    async releaseRepo() {},
    async dropRepo() {},
  };
  const host = {
    sessions: { async open() { return { ok: true as const, session: idles, resumed: false }; } },
    credentials: { async acquire() { throw new Error('a PROJECT session has no job checkout'); }, async release() {} },
    repoCredentials: provider, git: createGit(), allowLocalCloneUrls: true,
    homeDir, workspaceRoot,
    async ensureSkills() { return { ok: true as const }; },
    uploadThreadSpecVersion: upload,
  };
  const logs = { register() { streamRegistered = true; }, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const deps = {
    journal, log, host, mutex: new RepoMutex(), now: () => new Date(), sleep: Bun.sleep,
    logs, tuning: { ...tuning, threadIdleMs: 600_000 },
  };
  const run = new ThreadJobRun(deps, jobId, leaseEpoch);
  await mkdir(jobDir, { recursive: true });
  const starting = run.start('prepare');
  await waitFor(() => journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING' && streamRegistered);
  return {
    root, journal, log, run,
    /** The prepared worktree directory of one repository. */
    dirOf: (spec: ProjectSpec) => threadProjectWorktreeDir(homeDir, threadId, spec.owner, spec.name),
    writeSpec: (spec: ProjectSpec, content: string) => writeSpec(threadProjectWorktreeDir(homeDir, threadId, spec.owner, spec.name), spec.feature, content),
    turn: (messageId: string) => run.command('THREAD_INPUT', { messageId, text: 'hi' }),
    turnEnded: async () => { await waitFor(() => run.idleSince !== null); },
    finish: async () => { run.halt(); await starting; journal.close(); },
  };
}

/** Waits for a queued pass (the upload happens off the turn) and answers the calls seen so far. */
async function callsSettled(calls: ThreadSpecUploadCall[], count: number, timeoutMs = 3_000): Promise<void> {
  await waitFor(() => calls.length === count, { timeoutMs, message: `${count} spec upload(s) expected, saw ${calls.length}` });
}

function recorder(answer?: (call: ThreadSpecUploadCall, index: number) => Promise<{ ok: true; version: number; created: boolean } | { ok: false; reason: 'no_worktree' }>) {
  const calls: ThreadSpecUploadCall[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const upload: UploadThreadSpecVersionFn = async (call) => {
    calls.push(call);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return answer === undefined ? { ok: true, version: calls.length, created: true } : await answer(call, calls.length - 1);
    } finally {
      inFlight -= 1;
    }
  };
  return { calls, upload, maxInFlight: () => maxInFlight };
}

describe('ThreadJobRun spec upload — REPO session (US-004)', () => {
  test('AC-1: ending a turn uploads the worktree spec once, without a repoId', async () => {
    const { calls, upload } = recorder();
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec('abc');
    context.turn('m2');
    await callsSettled(calls, 1);
    expect(calls).toEqual([{ jobId, leaseEpoch, sha256: sha256Of('abc'), content: 'abc' }]);
    expect('repoId' in (calls[0] as object)).toBe(false);
    await context.finish();
  });

  test('AC-13: a session that starts with a spec in its worktree uploads it before any turn ends', async () => {
    const { calls, upload } = recorder();
    const context = repoSetup({ upload });
    await mkdir(context.worktree, { recursive: true });
    await context.writeSpec('draft');
    await context.started();
    await callsSettled(calls, 1);
    expect(calls[0]).toMatchObject({ content: 'draft', sha256: sha256Of('draft') });
    await context.finish();
  });

  test('AC-5: a spec of 262145 bytes is not uploaded and logs a warning', async () => {
    const { calls, upload } = recorder();
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec(Buffer.alloc(262_145, 0x61));
    context.turn('m2');
    await context.turnEnded();
    await Bun.sleep(25);
    expect(calls).toEqual([]);
    expect(context.log.lines.some((line) => line.level === 'warn' && /spec/i.test(line.message))).toBe(true);
    await context.finish();
  });

  test('AC-6: an upload that rejects still ends the turn, and the next turn end uploads again', async () => {
    const { calls, upload } = recorder(async (_call, index) => {
      if (index === 0) throw new Error('route down');
      return { ok: true, version: 2, created: true };
    });
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec('abc');
    expect(context.turn('m2')).toEqual({ result: 'ok' });
    await callsSettled(calls, 1);
    await context.turnEnded();
    expect(context.turn('m3')).toEqual({ result: 'ok' });
    await callsSettled(calls, 2);
    expect(calls[1]).toMatchObject({ content: 'abc', sha256: sha256Of('abc') });
    expect(context.log.lines.some((line) => line.level === 'warn' && /upload/i.test(line.message))).toBe(true);
    await context.finish();
  });

  test('AC-7: an { ok: false, reason: no_worktree } answer is retried at the next turn end', async () => {
    const { calls, upload } = recorder(async (_call, index) => (
      index === 0 ? { ok: false as const, reason: 'no_worktree' as const } : { ok: true as const, version: 1, created: true }
    ));
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec('abc');
    context.turn('m2');
    await callsSettled(calls, 1);
    await context.turnEnded();
    context.turn('m3');
    await callsSettled(calls, 2);
    expect(calls[1]?.content).toBe('abc');
    await context.finish();
  });

  test('AC-18: a missing spec logs at debug (R-L1), and the pass after the file is created uploads it', async () => {
    const { calls, upload } = recorder();
    const context = repoSetup({ upload });
    await context.started();
    await Bun.sleep(25);
    expect(calls).toEqual([]);
    await waitFor(() => context.log.lines.some((line) => line.level === 'debug' && /spec/i.test(line.message)));
    expect(context.log.lines.some((line) => line.level === 'warn' && /spec/i.test(line.message))).toBe(false);
    context.turn('m2');
    await context.turnEnded();
    expect(calls).toEqual([]);
    await context.writeSpec('late');
    context.turn('m3');
    await callsSettled(calls, 1);
    expect(calls[0]).toMatchObject({ content: 'late', sha256: sha256Of('late') });
    await context.finish();
  });

  test('AC-19: an oversized spec logs a warning, and the pass after it shrinks uploads it', async () => {
    const { calls, upload } = recorder();
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec(Buffer.alloc(262_145, 0x61));
    context.turn('m2');
    await context.turnEnded();
    await Bun.sleep(25);
    expect(calls).toEqual([]);
    expect(context.log.lines.some((line) => line.level === 'warn' && /spec/i.test(line.message))).toBe(true);
    await context.writeSpec('small enough');
    context.turn('m3');
    await callsSettled(calls, 1);
    expect(calls[0]).toMatchObject({ content: 'small enough', sha256: sha256Of('small enough') });
    await context.finish();
  });

  test('US-005 AC-4: an oversized spec is reported once across a turn and close', async () => {
    const reports: Parameters<ReportThreadSpecRefusalFn>[0][] = [];
    const report: ReportThreadSpecRefusalFn = async (call) => { reports.push(call); return { ok: true }; };
    const context = repoSetup({ report });
    await context.started();
    await context.writeSpec(Buffer.alloc(300_000, 0x61));
    context.turn('m2');
    await waitFor(() => reports.length === 1);
    await context.turnEnded();
    expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
    await waitFor(() => context.state() === 'COMPLETED');
    expect(reports).toEqual([{ jobId, leaseEpoch, reason: 'too_large', bytes: 300_000 }]);
    await context.finish();
  });

  test('US-005 AC-6: omitting the reporter preserves the existing content upload seam', async () => {
    const { calls, upload } = recorder();
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec('abc');
    context.turn('m2');
    await callsSettled(calls, 1);
    expect(calls[0]).toEqual({ jobId, leaseEpoch, sha256: sha256Of('abc'), content: 'abc' });
    await context.finish();
  });

  test('AC-20: without the host seam, startup, turn release and close upload nothing', async () => {
    const context = repoSetup({ withSeam: false });
    await context.writeSpec('abc');
    await context.started();
    context.turn('m2');
    await context.turnEnded();
    expect(context.turn('m3')).toEqual({ result: 'ok' });
    await waitFor(() => context.run.idleSince !== null);
    expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
    await waitFor(() => context.state() === 'COMPLETED');
    expect(context.log.lines.some((line) => /spec/i.test(line.message))).toBe(false);
    await context.finish();
  });

  test('AC-14: closing while a turn\'s upload is pending makes one more upload before the close completes', async () => {
    const gate = deferred<{ ok: true; version: number; created: boolean }>();
    const { calls, upload } = recorder(async (_call, index) => (
      index === 0 ? gate.promise : { ok: true as const, version: 2, created: true }
    ));
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec('abc');
    context.turn('m2');
    await callsSettled(calls, 1);
    await context.turnEnded();
    expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
    await Bun.sleep(25);
    expect(context.state()).toBe('RUNNING');
    gate.resolve({ ok: true, version: 1, created: true });
    await callsSettled(calls, 2);
    expect(calls[1]).toEqual({ jobId, leaseEpoch, sha256: sha256Of('abc'), content: 'abc' });
    await waitFor(() => context.state() === 'COMPLETED');
    await context.finish();
  });

  test('AC-17: a hung upload during close does not hold the close past THREAD_SPEC_UPLOAD_CLOSE_MS', async () => {
    const hung = deferred<{ ok: true; version: number; created: boolean }>();
    const { calls, upload } = recorder(async () => hung.promise);
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec('abc');
    context.turn('m2');
    await callsSettled(calls, 1);
    await context.turnEnded();
    expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
    await Bun.sleep(25);
    expect(context.state()).toBe('RUNNING');
    context.clock.advance(THREAD_SPEC_UPLOAD_CLOSE_MS);
    await waitFor(() => context.state() === 'COMPLETED');
    expect(calls).toHaveLength(1);
    await context.finish();
  });

  test('AC-21: two turns ending while a pass is pending run no second pass until the first has finished', async () => {
    const gate = deferred<{ ok: false; reason: 'no_worktree' }>();
    const { calls, upload, maxInFlight } = recorder(async (_call, index) => (
      index === 0 ? gate.promise : { ok: true as const, version: 2, created: true }
    ));
    const context = repoSetup({ upload });
    await context.started();
    await context.writeSpec('abc');
    context.turn('m2');
    await callsSettled(calls, 1);
    await context.turnEnded();
    context.turn('m3');
    await context.turnEnded();
    await Bun.sleep(25);
    expect(calls).toHaveLength(1);
    gate.resolve({ ok: false, reason: 'no_worktree' });
    await callsSettled(calls, 2);
    expect(maxInFlight()).toBe(1);
    await context.finish();
  });
});

describe('ThreadJobRun spec upload — PROJECT session (US-004)', () => {
  test('AC-2: ending a turn uploads each worktree\'s spec with its own repoId', async () => {
    const { calls, upload } = recorder();
    const context = await projectSetup(upload);
    await context.writeSpec(APP, 'app spec');
    await context.writeSpec(LIB, 'lib spec');
    context.turn('m2');
    await callsSettled(calls, 2);
    expect(calls).toHaveLength(2);
    // The session-start pass and the turn-end pass are two passes that may each catch only one of the two specs: the
    // start pass can read one worktree before the spec is written and the other after. Which spec belongs to which
    // repository is the contract (US-004); the order the two calls arrive in is not.
    const byRepo = calls
      .map((call) => ({ repoId: call.repoId, content: call.content, sha256: call.sha256 }))
      .sort((left, right) => (left.repoId ?? '').localeCompare(right.repoId ?? ''));
    expect(byRepo).toEqual([
      { repoId: APP.repoId, content: 'app spec', sha256: sha256Of('app spec') },
      { repoId: LIB.repoId, content: 'lib spec', sha256: sha256Of('lib spec') },
    ]);
    await context.finish();
  });

  test('AC-3: a second turn with unchanged specs makes no call once both uploads answered ok', async () => {
    const { calls, upload } = recorder();
    const context = await projectSetup(upload);
    await context.writeSpec(APP, 'app spec');
    await context.writeSpec(LIB, 'lib spec');
    context.turn('m2');
    await callsSettled(calls, 2);
    await context.turnEnded();
    context.turn('m3');
    await context.turnEnded();
    await Bun.sleep(25);
    expect(calls).toHaveLength(2);
    await context.finish();
  });

  test('AC-4: after one spec changes, a turn end uploads only that worktree', async () => {
    const { calls, upload } = recorder();
    const context = await projectSetup(upload);
    await context.writeSpec(APP, 'app spec');
    await context.writeSpec(LIB, 'lib spec');
    context.turn('m2');
    await callsSettled(calls, 2);
    await context.turnEnded();
    await context.writeSpec(APP, 'app spec v2');
    context.turn('m3');
    await callsSettled(calls, 3);
    expect(calls[2]).toMatchObject({ repoId: APP.repoId, content: 'app spec v2', sha256: sha256Of('app spec v2') });
    await Bun.sleep(25);
    expect(calls).toHaveLength(3);
    await context.finish();
  });
});
