import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { AgentSession } from '@nathapp/nax-agent';
import { CANCELLED_REASON, type CredentialProvider } from '../../src/credentials/broker';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { ThreadJobRun } from '../../src/thread/thread-job-run';
import { threadProjectDir, threadScratchDir } from '../../src/thread/thread-paths';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { waitFor } from '../helpers/wait';

const root = join(import.meta.dir, `.thread-job-run-project-${crypto.randomUUID()}`);
const homeDir = join(root, 'runner-home');
const workspaceRoot = join(root, 'workspace');
const SENTINEL = 'sentinel-thread-value';
const jobId = 'thread-job-p1';
const threadId = 'thread-p1';
const leaseEpoch = 1;
const skill = {
  sourceId: 'skill-source-1', owner: 'acme', repo: 'skills', sha: 'a'.repeat(40),
  skills: [{ name: 'spec-writing', dir: 'spec-writing', description: 'writes specs' }],
};
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const idleSession: AgentSession = {
  id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
  async *send() { yield { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never; },
  answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
};

interface Variables {
  readonly mode: ThreadAssign['mode'];
  readonly jobVariables: NonNullable<CredentialProvider['jobVariables']>;
}

function setup(kind?: 'PROJECT' | 'REPO', variables?: Variables) {
  const thread: ThreadAssign = {
    ...(variables === undefined ? {} : { mode: variables.mode }),
    threadId, action: 'SESSION', ...(kind === undefined ? {} : { kind }), feature: `thread-${threadId}`, resume: false,
    instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' },
    skills: [skill], initialMessage: { messageId: 'm1', text: 'hi' },
  };
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir: join(workspaceRoot, '.jobs', jobId) });
  const calls: string[] = [];
  const hooks: { onJobVariables?: () => void } = {};
  const state: { open?: Record<string, unknown>; scratchExistedAtOpen?: boolean; streamRegistered?: boolean } = {};
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const host = {
    sessions: { async open(input: Record<string, unknown>) {
      calls.push('sessions.open'); state.open = input;
      state.scratchExistedAtOpen = await stat(threadScratchDir(homeDir, threadId)).then((s) => s.isDirectory(), () => false);
      return { ok: true as const, session: idleSession, resumed: false };
    } },
    credentials: {
      async acquire() { calls.push('credentials.acquire'); return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; },
      async release() { calls.push('credentials.release'); },
      ...(variables === undefined ? {} : {
        jobVariables: ((job, isCancelled) => {
          calls.push('credentials.jobVariables');
          hooks.onJobVariables?.();
          return variables.jobVariables(job, isCancelled);
        }) satisfies CredentialProvider['jobVariables'],
      }),
    },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir, workspaceRoot,
    async prepareWorktree() { calls.push('prepareWorktree'); return { ok: true as const, worktree: join(root, 'wt'), tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { calls.push('ensureSkills'); return { ok: true as const }; },
  };
  const logs = { register() { state.streamRegistered = true; }, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const log = createMemoryLogger();
  const deps = { journal, log, now: () => new Date(clock.nowMs()), sleep: clock.sleep, mutex: { acquire: async () => () => undefined }, logs, host, tuning };
  return { journal, calls, hooks, log, state, clock, run: new ThreadJobRun(deps, jobId, leaseEpoch) };
}

function stateEvents(journal: Journal): string[] {
  return journal.pendingEvents(jobId, leaseEpoch, 100).filter((event) => event.type === 'state')
    .map((event) => (event.payload as { to: string }).to);
}

async function running(kind?: 'PROJECT' | 'REPO') {
  const context = setup(kind);
  await mkdir(join(workspaceRoot, '.jobs', jobId), { recursive: true });
  const starting = context.run.start('prepare');
  // RUNNING is recorded before openStream finishes initializing the command writer.
  await waitFor(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING' && context.state.streamRegistered === true);
  return { ...context, finish: async () => { context.run.halt(); await starting; context.journal.close(); } };
}

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('ThreadJobRun PROJECT session (US-006)', () => {
  test('US-011 AC-3: a PROJECT session opens on the thread project directory, not the scratch one', async () => {
    const ctx = await running('PROJECT');
    expect(ctx.state.open?.['worktree']).toBe(threadProjectDir(homeDir, threadId));
    expect((await stat(threadProjectDir(homeDir, threadId))).isDirectory()).toBe(true);
    await ctx.finish();
  });

  test('US-006 AC-9: the session opens with only the skill tools', async () => {
    const ctx = await running('PROJECT');
    const tools = ctx.state.open?.['tools'] as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name)).toEqual(['load_skill', 'read_skill_file']);
    await ctx.finish();
  });

  test('US-006 AC-10: credentials.acquire is never called', async () => {
    const ctx = await running('PROJECT');
    expect(ctx.calls).not.toContain('credentials.acquire');
    await ctx.finish();
  });

  test('US-006 AC-11: prepareWorktree is never called', async () => {
    const ctx = await running('PROJECT');
    expect(ctx.calls).not.toContain('prepareWorktree');
    expect(ctx.calls).toEqual(['ensureSkills', 'sessions.open']);
    await ctx.finish();
  });

  test('US-006 AC-12: the scratch directory exists before the session opens', async () => {
    const ctx = await running('PROJECT');
    expect(ctx.state.scratchExistedAtOpen).toBe(true);
    await ctx.finish();
  });

  test('US-013 AC-4: THREAD_PUBLISH on a running PROJECT run with no worktree named is rejected as no_worktree', async () => {
    const ctx = await running('PROJECT');
    expect(ctx.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'rejected', detail: 'no_worktree' });
    await ctx.finish();
  });

  test('US-006 AC-14: a SESSION with no kind still prepares the worktree', async () => {
    const ctx = await running(undefined);
    expect(ctx.calls).toContain('prepareWorktree');
    expect(ctx.calls).toContain('credentials.acquire');
    await ctx.finish();
  });
});

describe('ThreadJobRun PROJECT stream startup and cancellation (US-004)', () => {
  test('US-004 AC-2: a cancel at the RUNNING notification seals the project stream and leaves no later event', async () => {
    const context = setup('PROJECT');
    const jobDir = join(workspaceRoot, '.jobs', jobId);
    await mkdir(jobDir, { recursive: true });
    let delivered = false;
    context.journal.onWrite(() => {
      if (delivered || context.journal.getJob(jobId, leaseEpoch)?.state !== 'RUNNING') return;
      delivered = true;
      context.run.requestCancel();
    });
    await context.run.start('prepare');
    const lines = (await readFile(join(jobDir, 'thread-events.jsonl'), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as { type: string; reason?: string });
    expect(lines.map((line) => line.type)).toEqual(['session_started', 'todo_list', 'session_closed']);
    expect(lines[2]?.reason).toBe('cancelled');
    expect(stateEvents(context.journal)).toEqual(['RUNNING', 'UPLOADING', 'CANCELLED']);
    expect(context.journal.getJob(jobId, leaseEpoch)?.doneAt).not.toBeNull();
    const stamped = context.journal.pendingEvents(jobId, leaseEpoch, 100).length;
    // Two heartbeat intervals and the idle expiry pass after the run ended: nothing more is written.
    context.clock.advance(tuning.threadHeartbeatMs * 2 + tuning.threadIdleMs);
    await Bun.sleep(50);
    expect(context.journal.pendingEvents(jobId, leaseEpoch, 100).length).toBe(stamped);
    expect(stateEvents(context.journal)).toEqual(['RUNNING', 'UPLOADING', 'CANCELLED']);
    context.journal.close();
  });
});

describe('ThreadJobRun PROJECT variables', () => {
  const granted = async () => ({ ok: true as const, variables: { API_URL: SENTINEL } });

  test('asks once, after the skills and before the session, and passes the values on', async () => {
    const context = setup('PROJECT', { mode: 'ask', jobVariables: granted });
    await mkdir(join(workspaceRoot, '.jobs', jobId), { recursive: true });
    const starting = context.run.start('prepare');
    await waitFor(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING' && context.state.streamRegistered === true);
    expect(context.calls).toEqual(['ensureSkills', 'credentials.jobVariables', 'sessions.open']);
    expect(context.state.open?.['commandEnv']).toEqual({ API_URL: SENTINEL });
    expect(Bun.inspect(context.run, { depth: 12 })).not.toContain(SENTINEL);
    context.run.halt(); await starting;
    expect(JSON.stringify(context.log.lines)).not.toContain(SENTINEL);
    expect(JSON.stringify(context.journal.pendingEvents(jobId, leaseEpoch, 100))).not.toContain(SENTINEL);
    context.journal.close();
  });

  test('a store that is down ends the job with the reason, and opens no session', async () => {
    const reason = 'job variables: secret store unavailable';
    const context = setup('PROJECT', { mode: 'ask', jobVariables: async () => ({ ok: false, reason, code: 'store_unavailable' }) });
    await context.run.start('prepare');
    expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('FAILED');
    expect(context.journal.pendingEvents(jobId, leaseEpoch, 100).filter((event) => event.type === 'state').map((event) => event.payload))
      .toEqual([{ to: 'FAILED', reason }]);
    expect(context.calls).not.toContain('sessions.open');
    context.journal.close();
  });

  test('a cancel during the wait for variables ends as cancelled', async () => {
    const context = setup('PROJECT', { mode: 'full', jobVariables: async () => ({ ok: false, reason: CANCELLED_REASON }) });
    context.hooks.onJobVariables = () => { context.run.requestCancel(); };
    await context.run.start('prepare');
    expect(stateEvents(context.journal)).toEqual(['CANCELLED']);
    expect(context.calls).not.toContain('sessions.open');
    context.journal.close();
  });

  test('a halt during the wait for variables leaves no event', async () => {
    const context = setup('PROJECT', { mode: 'full', jobVariables: granted });
    context.hooks.onJobVariables = () => context.run.halt();
    await context.run.start('prepare');
    expect(stateEvents(context.journal)).toEqual([]);
    expect(context.calls).not.toContain('sessions.open');
    context.journal.close();
  });
});
