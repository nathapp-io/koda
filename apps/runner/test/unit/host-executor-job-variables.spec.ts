// apps/runner/test/unit/host-executor-job-variables.spec.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import type { CredentialProvider } from '../../src/credentials/broker';
import type { JobVariablesAnswer } from '../../src/credentials/job-variable-cache';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import type { SpawnHandle } from '../../src/executor/job-executor';
import { jobProfilePath } from '../../src/executor/job-profile';
import type { SpawnNaxOptions } from '../../src/executor/nax-process';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { forgeTokensIn } from '../helpers/forge-tokens';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const SENTINEL = 'sentinel-job-variable-value';
const BOT = 'koda-fleet[bot]';
const HANDLE: SpawnHandle = { pid: 4242, pgid: 4242 };
const PRD = JSON.stringify({ branchName: 'feat/feat', userStories: [{ id: 'S-1' }] });
type Command = 'RUN' | 'PLAN' | 'REVIEW' | 'FIX' | 'AGENT';

const COMMAND_ASSIGN: Readonly<Record<Command, Partial<AssignPayload>>> = {
  RUN: {},
  PLAN: { planFrom: 'docs/spec.md' },
  REVIEW: { feature: 'review-pr-42', review: { prNumber: 42, botLogin: BOT } },
  FIX: { feature: 'review-pr-42', review: { prNumber: 42, botLogin: BOT, decisions: [{ id: 'm1', statement: 's' }] } },
  AGENT: { agent: { name: 'spec-reviewer', task: 'Review the spec' } },
};

const granted = (variables: Record<string, string> = { APP_SETTING: SENTINEL }): JobVariablesAnswer => ({ ok: true, variables });

/** A real checkout and job dir, a fake credential provider answering `answer`, and a nax start that only records. */
async function world(command: Command, answer: JobVariablesAnswer = granted()) {
  const base = await tmp.make('job-vars');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x', 'docs/spec.md': '# spec\n', '.nax/features/feat/prd.json': PRD } });
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const assign: AssignPayload = {
    jobId: 'cjob1', command, repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    ref: 'main', feature: 'feat', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: BOT, email: 'bot@x' }, ...COMMAND_ASSIGN[command],
  };
  const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const calls: { readonly argv: readonly string[]; readonly options: SpawnNaxOptions }[] = [];
  const asked: { jobId: string; isCancelled: (() => boolean) | undefined }[] = [];
  const state = { answer };
  const credentials: CredentialProvider = {
    acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }),
    release: async () => undefined,
    freshToken: async () => ({ ok: true, token: 'tok-x' }),
    forgeTokens: forgeTokensIn(join(await tmp.make('f'), 's')),
    serveProviderKeys: async (job) => join(job.jobDir, 'provider.sock'),
    releaseProviderKeys: async () => undefined,
    jobVariables: async (job, isCancelled) => { asked.push({ jobId: job.jobId, isCancelled }); return state.answer; },
  };
  const log = createMemoryLogger();
  const ex = new HostExecutor({ privatePaths: async () => [],
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log, nowMs: () => Date.now(), credentials,
    approvals: NO_APPROVALS, allowLocalCloneUrls: true,
    spawnNax: (argv, options) => { calls.push({ argv, options }); return HANDLE; },
  });
  expect((await ex.prepare(row)).ok).toBe(true);
  return { ex, row, naxHome, calls, asked, log, state };
}
type World = Awaited<ReturnType<typeof world>>;

/** A review step has run and posted: the fix step needs the plan cost ledger to have budget left. */
async function reviewed(w: World): Promise<void> {
  const costDir = join(w.row.jobDir, 'nax-out', 'cost');
  await mkdir(costDir, { recursive: true });
  await writeFile(join(costDir, 'plan.jsonl'), `${JSON.stringify({ callId: 'review-call', costUsd: 0.3 })}\n`);
}

/** Every file under `dir` with its text; a socket or a missing directory contributes nothing. */
async function filesUnder(dir: string): Promise<{ path: string; text: string }[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    return { path, text: await readFile(path, 'utf8') };
  }));
}
const fileNames = async (w: World): Promise<string[]> =>
  [...await filesUnder(w.row.jobDir), ...await filesUnder(join(w.naxHome, 'profiles'))].map((file) => file.path).sort();

describe('HostExecutor job variables: which starts ask', () => {
  test.each(['RUN', 'AGENT'] as const)('%s asks and nax gets the variables', async (command) => {
    const w = await world(command);
    const isCancelled = (): boolean => false;
    expect(await w.ex.spawn(w.row, { isCancelled })).toEqual(HANDLE);
    expect(w.asked).toEqual([{ jobId: 'cjob1', isCancelled }]);
    expect(w.calls[0]?.options.env['APP_SETTING']).toBe(SENTINEL);
  });

  test.each(['PLAN', 'REVIEW', 'FIX'] as const)('the first step of %s never asks', async (command) => {
    const w = await world(command);
    await w.ex.spawn(w.row);
    expect(w.asked).toEqual([]);
    expect(w.calls[0]?.options.env['APP_SETTING']).toBeUndefined();
  });

  test('the fix step asks, after a review step that did not, and its nax gets the variables', async () => {
    const w = await world('FIX');
    await w.ex.spawn(w.row);
    await reviewed(w);
    const isCancelled = (): boolean => false;
    await w.ex.spawnFixStep(w.row, { isCancelled });
    expect(w.asked).toEqual([{ jobId: 'cjob1', isCancelled }]);
    expect(w.calls[1]?.options.env['APP_SETTING']).toBe(SENTINEL);
    expect(w.calls[1]?.options.env['NAX_FORGE_LOGIN']).toBe(BOT);
  });

  test('every start asks afresh: nothing is kept from the one before', async () => {
    const w = await world('RUN');
    await w.ex.spawn(w.row);
    w.state.answer = granted({ APP_SETTING: 'rotated' });
    await w.ex.spawn(w.row);
    expect(w.asked).toHaveLength(2);
    expect(w.calls[1]?.options.env['APP_SETTING']).toBe('rotated');
  });

  test('a provider that hands out no variables starts nax as before', async () => {
    const w = await world('RUN', granted({}));
    await w.ex.spawn(w.row);
    expect(w.calls).toHaveLength(1);
    expect(w.log.lines.some((line) => line.message === 'job variables received')).toBe(false);
  });
});

describe('HostExecutor job variables: a refusal', () => {
  const REFUSED = 'job variables: secret store unavailable';

  test.each(['RUN', 'AGENT'] as const)('%s: nothing is started and the call writes no file', async (command) => {
    const w = await world(command, { ok: false, reason: REFUSED });
    const before = await fileNames(w);
    await expect(w.ex.spawn(w.row)).rejects.toThrow(new Error(REFUSED));
    expect(w.calls).toEqual([]);
    expect(await fileNames(w)).toEqual(before);
    await expect(stat(join(w.row.jobDir, 'agent-task.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('the fix step: nothing is started, the review profile stands and no token file is written', async () => {
    const w = await world('FIX', { ok: false, reason: REFUSED });
    await reviewed(w);
    const before = await fileNames(w);
    const profile = await readFile(jobProfilePath(w.naxHome, 'cjob1'), 'utf8');
    await expect(w.ex.spawnFixStep(w.row)).rejects.toThrow(new Error(REFUSED));
    expect(w.calls).toEqual([]);
    expect(await fileNames(w)).toEqual(before);
    expect(await readFile(jobProfilePath(w.naxHome, 'cjob1'), 'utf8')).toBe(profile);
  });

  test('cancelled is passed on as it is', async () => {
    const w = await world('RUN', { ok: false, reason: 'cancelled' });
    await expect(w.ex.spawn(w.row)).rejects.toThrow(new Error('cancelled'));
    expect(w.calls).toEqual([]);
  });

  test.each(['PATH', 'NAX_GLOBAL_CONFIG_DIR', 'KODA_PROVIDER_CRED_SOCKET', 'NAX_FORGE_TOKEN_FILE', 'not-a-name'])(
    'a granted variable named %s refuses the whole answer', async (name) => {
      const w = await world('RUN', granted({ APP_SETTING: SENTINEL, [name]: SENTINEL }));
      await expect(w.ex.spawn(w.row)).rejects.toThrow(new Error('job variables: invalid answer'));
      expect(w.calls).toEqual([]);
    },
  );
});

describe('HostExecutor job variables: no value is written or logged', () => {
  test.each(['RUN', 'AGENT', 'FIX'] as const)('%s', async (command) => {
    const w = await world(command);
    await w.ex.spawn(w.row);
    if (command === 'FIX') {
      await reviewed(w);
      await w.ex.spawnFixStep(w.row);
    }
    expect(w.calls.at(-1)?.options.env['APP_SETTING']).toBe(SENTINEL);
    expect(w.calls.at(-1)?.argv.join(' ')).not.toContain(SENTINEL);
    const files = [...await filesUnder(w.row.jobDir), ...await filesUnder(join(w.naxHome, 'profiles'))];
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => file.text.includes(SENTINEL)).map((file) => file.path)).toEqual([]);
    expect(JSON.stringify(w.log.lines)).not.toContain(SENTINEL);
    expect(w.log.lines).toContainEqual({ level: 'info', message: 'job variables received', fields: { jobId: 'cjob1', count: 1 } });
  });
});
