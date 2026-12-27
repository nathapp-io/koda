import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import { NO_JOB_CHECK, NaxJobCheck, StaticJobCheck, type JobCheck } from '../../src/capabilities/job-check';
import { ForgeTokenFiles } from '../../src/credentials/forge-token-files';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import { jobProfilePath } from '../../src/executor/job-profile';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import { FakeNaxCli, type NaxAnswers } from '../helpers/fake-nax-cli';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => { isolateGit(); });
afterAll(() => tmp.cleanup());

type Command = 'PLAN' | 'RUN' | 'REVIEW' | 'FIX' | 'AGENT';
const BOT = 'koda-fleet[bot]';
const PRIVATE = ['/runner/identity.json', '/runner/journal.db'];
const PRD = JSON.stringify({ branchName: 'feat/feat', userStories: [{ id: 'OLD-1' }] });

const COMMAND_ASSIGN: Record<Command, Partial<AssignPayload>> = {
  PLAN: { planFrom: 'docs/spec.md' },
  RUN: {},
  REVIEW: { feature: 'review-pr-42', review: { prNumber: 42, botLogin: BOT } },
  FIX: { feature: 'review-pr-42', review: { prNumber: 42, botLogin: BOT, decisions: [{ id: 'm1', statement: 's' }] } },
  AGENT: { agent: { name: 'spec-reviewer', task: 'Review' } },
};

const repoDeny = (denyRead: readonly string[], allowWrite?: readonly string[]): NaxAnswers =>
  ({ config: { default: { transport: 'native', providers: [], sandbox: false, denyRead, ...(allowWrite ? { allowWrite } : {}) } } });

const nativeCheck = (answers: NaxAnswers): JobCheck => new NaxJobCheck({ nax: new FakeNaxCli(answers), capabilities: () => null });

async function world(command: Command, jobCheck: JobCheck = nativeCheck(repoDeny(['secrets/local'])), files: Record<string, string> = {}) {
  const base = await tmp.make('private-job');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x', 'docs/spec.md': '# spec\n', '.nax/features/feat/prd.json': PRD, ...files } });
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const assign: AssignPayload = {
    jobId: 'cjob1', command, repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    ref: 'main', feature: 'feat', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: BOT, email: 'bot@x' }, ...COMMAND_ASSIGN[command],
  };
  const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const state = { private: PRIVATE as readonly string[] };
  const socketDir = join(await tmp.make('f'), 's');
  const forgeTokens = new ForgeTokenFiles({ socketDir, runnerId: 'r1', uid: process.getuid?.() ?? 0 });
  const ex = new HostExecutor({
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log: createMemoryLogger(), nowMs: () => Date.now(), sleep: async () => undefined,
    credentials: { acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }), release: async () => undefined, freshToken: async () => ({ ok: true, token: 'tok-x' }), forgeTokens },
    approvals: NO_APPROVALS, jobCheck, privatePaths: async () => state.private, allowLocalCloneUrls: true,
    spawnNax: () => ({ pid: 1, pgid: 1 }),
  });
  const profile = async (): Promise<{ execution?: { sandbox?: { enabled?: boolean; filesystem?: { denyRead?: string[]; allowWrite?: string[] } } } }> =>
    JSON.parse(await readFile(jobProfilePath(naxHome, 'cjob1'), 'utf8'));
  const denyRead = async (): Promise<string[] | undefined> => (await profile()).execution?.sandbox?.filesystem?.denyRead;
  const allowWrite = async (): Promise<string[] | undefined> => (await profile()).execution?.sandbox?.filesystem?.allowWrite;
  return { ex, row, naxHome, workspaceRoot, socketDir, forgeTokens, state, profile, denyRead, allowWrite };
}

/** A review step has run: the fix step needs the plan cost ledger to have budget left. */
async function reviewed(row: JobRow): Promise<void> {
  const costDir = join(row.jobDir, 'nax-out', 'cost');
  await mkdir(costDir, { recursive: true });
  await writeFile(join(costDir, 'plan.jsonl'), `${JSON.stringify({ callId: 'c', costUsd: 0.3 })}\n`);
}

describe('the job profile closes the runner\'s own files to the sandbox', () => {
  test('keeps the repository\'s own entries and adds the runner\'s', async () => {
    const w = await world('RUN');
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    expect(await w.denyRead()).toEqual(['secrets/local', ...PRIVATE]);
  });

  test('every kind of nax job gets it', async () => {
    for (const command of ['PLAN', 'RUN', 'REVIEW', 'FIX', 'AGENT'] as const) {
      const w = await world(command);
      expect((await w.ex.prepare(w.row)).ok).toBe(true);
      expect(await w.denyRead()).toEqual(['secrets/local', ...PRIVATE]);
      if (command !== 'FIX') continue;
      await reviewed(w.row);
      await w.ex.spawnFixStep(w.row);
      expect(await w.denyRead()).toEqual(['secrets/local', ...PRIVATE]);
    }
  });

  test('the fix step keeps what the profile held and adds files made since, once each', async () => {
    const w = await world('FIX');
    await w.ex.prepare(w.row);
    await reviewed(w.row);
    w.state.private = [...PRIVATE, '/runner/runner.log.1'];
    await w.ex.spawnFixStep(w.row);
    expect(await w.denyRead()).toEqual(['secrets/local', ...PRIVATE, '/runner/runner.log.1']);
  });

  test('the fix step does not start when the job profile cannot be read', async () => {
    const w = await world('FIX');
    await w.ex.prepare(w.row);
    await reviewed(w.row);
    await rm(jobProfilePath(w.naxHome, 'cjob1'));
    await expect(w.ex.spawnFixStep(w.row)).rejects.toThrow(new Error('sandbox rules not readable'));
    await expect(stat(join(w.row.jobDir, 'forge-token'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('static capabilities keep the repository\'s own entries too', async () => {
    const w = await world('RUN', new StaticJobCheck({ nax: new FakeNaxCli(repoDeny(['secrets/local'])), capabilities: () => null }));
    await w.ex.prepare(w.row);
    expect(await w.denyRead()).toEqual(['secrets/local', ...PRIVATE]);
  });

  test('without a configured job check the runner\'s own paths are written alone', async () => {
    const w = await world('RUN', NO_JOB_CHECK);
    await w.ex.prepare(w.row);
    expect(await w.denyRead()).toEqual(PRIVATE);
  });

  test('keeps the other sandbox keys', async () => {
    const run = await world('RUN');
    await run.ex.prepare(run.row);
    expect((await run.profile()).execution?.sandbox?.enabled).toBe(true);
    const plan = await world('PLAN');
    await plan.ex.prepare(plan.row);
    expect((await plan.profile()).execution?.sandbox).not.toHaveProperty('enabled');
  });

  test('does not start when the config cannot be read', async () => {
    const unreadable: NaxAnswers = { config: { default: { code: 0, stdout: JSON.stringify({ requirements: { transport: 'native', providers: [], sandbox: false }, config: {} }), stderr: '', timedOut: false } } };
    const w = await world('RUN', nativeCheck(unreadable));
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: 'sandbox rules not readable' });
    await expect(stat(jobProfilePath(w.naxHome, 'cjob1'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('the job profile holds the writable paths that were judged', () => {
  const WRITES = ['.nax/x', '~/.cache/tool'];
  const WRITTEN = ['./dist', ...WRITES];

  test.each(['PLAN', 'RUN', 'REVIEW', 'FIX', 'AGENT'] as const)('a %s job\'s profile holds the repository\'s list without the folders of the clone', async (command) => {
    const w = await world(command, nativeCheck(repoDeny([], WRITTEN)));
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    expect(await w.allowWrite()).toEqual(WRITES);
  });

  test('a repository without a list gets an empty one, which replaces any other layer\'s', async () => {
    for (const jobCheck of [nativeCheck(repoDeny([])), NO_JOB_CHECK]) {
      const w = await world('RUN', jobCheck);
      await w.ex.prepare(w.row);
      expect(await w.allowWrite()).toEqual([]);
    }
  });

  test('static mode writes the same list', async () => {
    const w = await world('RUN', new StaticJobCheck({ nax: new FakeNaxCli(repoDeny([], WRITTEN)), capabilities: () => null }));
    await w.ex.prepare(w.row);
    expect(await w.allowWrite()).toEqual(WRITES);
  });

  test('the fix step keeps the list the profile held', async () => {
    const w = await world('FIX', nativeCheck(repoDeny([], WRITTEN)));
    await w.ex.prepare(w.row);
    await reviewed(w.row);
    await w.ex.spawnFixStep(w.row);
    expect(await w.allowWrite()).toEqual(WRITES);
  });
});

const absent = (path: string) => expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });

describe('where a job\'s forge token is kept', () => {
  test('a REVIEW job\'s token is in the socket folder, not in the job directory, and cleanup removes it', async () => {
    const w = await world('REVIEW');
    await w.ex.prepare(w.row);
    await w.ex.spawn(w.row);
    const path = w.forgeTokens.path(w.row);
    expect(dirname(path)).toBe(w.socketDir);
    expect(await readFile(path, 'utf8')).toBe('tok-x');
    await absent(join(w.row.jobDir, 'forge-token'));
    await w.ex.cleanup(w.row);
    await absent(path);
  });

  test('the fix step\'s token is there too, and releasing the job\'s credentials removes it', async () => {
    const w = await world('FIX');
    await w.ex.prepare(w.row);
    await reviewed(w.row);
    await w.ex.spawnFixStep(w.row);
    await absent(join(w.row.jobDir, 'forge-token'));
    expect(await readFile(w.forgeTokens.path(w.row), 'utf8')).toBe('tok-x');
    await w.ex.releaseCredentials(w.row);
    await absent(w.forgeTokens.path(w.row));
  });

  test('a new attempt removes the earlier lease\'s file', async () => {
    const w = await world('REVIEW');
    await w.ex.prepare(w.row);
    await w.ex.spawn(w.row);
    const earlier = w.forgeTokens.path(w.row);
    await w.ex.prepare({ ...w.row, leaseEpoch: 2 });
    await absent(earlier);
  });

  test('a token file an older runner left in the job directory goes at a new attempt and at cleanup', async () => {
    const w = await world('REVIEW');
    await mkdir(w.row.jobDir, { recursive: true });
    const legacy = join(w.row.jobDir, 'forge-token');
    await writeFile(legacy, 'x');
    await w.ex.prepare(w.row);
    await absent(legacy);
    await writeFile(legacy, 'x');
    await w.ex.cleanup(w.row);
    await absent(legacy);
  });
});
