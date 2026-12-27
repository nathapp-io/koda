import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import type { JobCheck } from '../../src/capabilities/job-check';
import { NaxJobRulesCheck } from '../../src/capabilities/job-rules-check';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import { jobProfilePath, readProfileAllowWrite } from '../../src/executor/job-profile';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import type { NaxCli, NaxResult } from '../../src/nax/nax-cli';
import { jobDirFor, repoDirFor } from '../../src/paths/safe-segment';
import { json } from '../helpers/fake-nax-cli';
import { forgeTokensIn } from '../helpers/forge-tokens';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => { isolateGit(); });
afterAll(() => tmp.cleanup());

type Command = 'PLAN' | 'RUN' | 'REVIEW' | 'FIX' | 'AGENT';
const PRIVATE = ['/runner/identity.json'];
const RESERVED = 'reserved nax profile name in the repository';
const NOT_APPLIED = 'sandbox rules not applied';
const ASSIGN: Record<Command, Partial<AssignPayload>> = {
  PLAN: { planFrom: 'docs/spec.md' },
  RUN: {},
  REVIEW: { feature: 'review-pr-42', review: { prNumber: 42, botLogin: 'koda-fleet[bot]' } },
  FIX: { feature: 'review-pr-42', review: { prNumber: 42, botLogin: 'koda-fleet[bot]' } },
  AGENT: { agent: { name: 'spec-reviewer', task: 'Review' } },
};

/** Answers `config` as nax does: the job's own profile is read from the nax home and, when `over` is set, replaced. */
function mergingNax(naxHome: string, state: { over?: unknown }) {
  const calls: (readonly string[])[] = [];
  const nax: NaxCli = {
    run: async (args): Promise<NaxResult> => {
      calls.push(args);
      const name = (args[args.indexOf('--profile') + 1] ?? '').split(',').at(-1);
      const profile = JSON.parse(await readFile(join(naxHome, 'profiles', `${name}.json`), 'utf8')) as { execution: { sandbox: unknown } };
      return json({ config: { execution: { sandbox: state.over ?? profile.execution.sandbox } } });
    },
  };
  return { nax, calls };
}

async function world(command: Command, files: Record<string, string> = {}, jobCheck?: JobCheck) {
  const base = await tmp.make('jp');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x', 'docs/spec.md': '# spec\n', '.nax/features/feat/prd.json': JSON.stringify({ branchName: 'feat/feat', userStories: [{ id: 'OLD-1' }] }), ...files } });
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const assign: AssignPayload = {
    jobId: 'cjob1', command, repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    ref: 'main', feature: 'feat', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: 'koda-fleet[bot]', email: 'bot@x' }, ...ASSIGN[command],
  };
  const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const answers: { over?: unknown } = {};
  const log = createMemoryLogger();
  const fake = mergingNax(naxHome, answers);
  const starts: (readonly string[])[] = [];
  const forgeTokens = forgeTokensIn(join(await tmp.make('f'), 's'));
  const ex = new HostExecutor({
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log, nowMs: () => Date.now(), sleep: async () => undefined,
    credentials: { acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }), release: async () => undefined, freshToken: async () => ({ ok: true, token: 'tok-x' }), forgeTokens },
    approvals: NO_APPROVALS, privatePaths: async () => PRIVATE, allowLocalCloneUrls: true,
    rulesCheck: new NaxJobRulesCheck({ nax: fake.nax }), ...(jobCheck === undefined ? {} : { jobCheck }),
    spawnNax: (argv) => { starts.push(argv); return { pid: 1, pgid: 1 }; },
  });
  const repoDir = repoDirFor(workspaceRoot, 'acme', 'app');
  const plant = async (name: string): Promise<void> => {
    await mkdir(join(repoDir, '.nax', 'profiles'), { recursive: true });
    await writeFile(join(repoDir, '.nax', 'profiles', name), '{}');
  };
  return { ex, row, repoDir, workspaceRoot, naxHome, log, answers, calls: fake.calls, starts, forgeTokens, plant };
}

async function reviewed(row: JobRow): Promise<void> {
  const costDir = join(row.jobDir, 'nax-out', 'cost');
  await mkdir(costDir, { recursive: true });
  await writeFile(join(costDir, 'plan.jsonl'), `${JSON.stringify({ callId: 'c', costUsd: 0.3 })}\n`);
}

describe('the job profile has the last word', () => {
  test.each(['PLAN', 'RUN', 'REVIEW', 'FIX', 'AGENT'] as const)('a %s job asks nax once, and leaves an empty profiles folder', async (command) => {
    const w = await world(command);
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    await w.ex.spawn(w.row);
    expect(w.calls).toHaveLength(1);
    expect(w.starts).toHaveLength(1);
    expect(await readdir(join(w.repoDir, '.nax', 'profiles'))).toEqual([]);
  });

  test.each(['PLAN', 'RUN', 'REVIEW', 'FIX', 'AGENT'] as const)('a %s job\'s profile leaves what nax loads from .claude alone', async (command) => {
    const w = await world(command);
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    expect(JSON.parse(await readFile(jobProfilePath(w.naxHome, 'cjob1'), 'utf8'))).not.toHaveProperty('resources');
  });

  test('a repository that holds a profile of the job\'s name does not run', async () => {
    const w = await world('RUN', { '.nax/profiles/koda-job-cjob1.json': '{}' });
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: RESERVED });
    expect(w.calls).toEqual([]);
  });

  test('the job does not start when nax resolves other rules than the job\'s', async () => {
    const w = await world('RUN');
    w.answers.over = { enabled: true, filesystem: { denyRead: [] } };
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: NOT_APPLIED });
    w.answers.over = { enabled: false, filesystem: { denyRead: PRIVATE } };
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: NOT_APPLIED });
  });

  test('a file made after the checkout stops the start, and the token goes with it', async () => {
    const w = await world('REVIEW');
    await w.ex.prepare(w.row);
    await w.plant('koda-job-cjob1.json');
    await expect(w.ex.spawn(w.row)).rejects.toThrow(RESERVED);
    expect(w.starts).toEqual([]);
    await expect(readFile(w.forgeTokens.path(w.row), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('the fix step checks the clone again', async () => {
    const w = await world('FIX');
    await w.ex.prepare(w.row);
    await reviewed(w.row);
    await w.plant('Koda-Job-cjob1.env');
    await expect(w.ex.spawnFixStep(w.row)).rejects.toThrow(RESERVED);
    expect(w.starts).toEqual([]);
  });

  test('the fix step asks nax again, and does not start on other rules', async () => {
    const w = await world('FIX');
    await w.ex.prepare(w.row);
    await reviewed(w.row);
    w.answers.over = { enabled: false, filesystem: { denyRead: PRIVATE } };
    await expect(w.ex.spawnFixStep(w.row)).rejects.toThrow(NOT_APPLIED);
    expect(w.starts).toEqual([]);
    delete w.answers.over;
    await w.ex.spawnFixStep(w.row);
    expect(w.calls).toHaveLength(3);
    expect(w.starts).toHaveLength(1);
  });
});

describe('a repository that lets its commands write the runner\'s files', () => {
  const writing = { enabled: true, filesystem: { denyRead: PRIVATE, allowWrite: ['/runner'] } };
  const warned = [{ level: 'warn', message: 'job may write the runner\'s private files', fields: { jobId: 'cjob1', setting: 'execution.sandbox.filesystem.allowWrite' } }];

  test.each(['RUN', 'AGENT'] as const)('a %s job does not get past prepare', async (command) => {
    const w = await world(command);
    w.answers.over = writing;
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: NOT_APPLIED });
    expect(w.starts).toEqual([]);
    expect(w.log.lines.filter((line) => line.level === 'warn')).toEqual(warned);
    expect(JSON.stringify(w.log.lines.filter((line) => line.level === 'warn'))).not.toContain('/runner"');
  });

  test('the fix step of a FIX is not started', async () => {
    const w = await world('FIX');
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    await w.ex.spawn(w.row);
    await reviewed(w.row);
    w.answers.over = writing;
    await expect(w.ex.spawnFixStep(w.row)).rejects.toThrow(new Error(NOT_APPLIED));
    expect(w.starts).toHaveLength(1);
    expect(w.log.lines.filter((line) => line.level === 'warn')).toEqual(warned);
  });
});

describe('what the repository lets its commands write, as the job check read it', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const writing = (allowWrite: readonly string[]): JobCheck => ({ check: async () => ({ ok: true, denyRead: [], allowWrite }) });

  test.each([
    ['the runner\'s private files', () => '/runner'],
    ['the nax home', (w: World) => w.naxHome],
    ['the workspace', (w: World) => w.workspaceRoot],
    ['another job\'s clone', (w: World) => join(w.workspaceRoot, 'acme', 'other')],
    ['its own job folder', (w: World) => w.row.jobDir],
    ['a folder outside the repository, by a relative path', () => '../shared'],
  ])('a job does not start when it may write %s', async (_name, entry) => {
    const list: string[] = [];
    const w = await world('RUN', {}, writing(list));
    list.push(entry(w));
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: NOT_APPLIED });
    expect(w.log.lines.filter((line) => line.level === 'warn').map((line) => line.fields?.['setting'])).toEqual(['execution.sandbox.filesystem.allowWrite']);
  });

  test('a job with an ordinary list starts', async () => {
    const w = await world('RUN', {}, writing(['./dist', '.nax/x', '~/.cache/koda-absent-tool']));
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    await w.ex.spawn(w.row);
    expect(w.starts).toHaveLength(1);
  });
});

describe('which of the writable paths the job profile holds', () => {
  const writing = (allowWrite: readonly string[]): JobCheck => ({ check: async () => ({ ok: true, denyRead: [], allowWrite }) });
  const held = async (entries: readonly string[]) => {
    const w = await world('RUN', {}, writing(entries));
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    return readProfileAllowWrite(w.naxHome, 'cjob1');
  };
  const KEPT = ['.nax/x', './.nax/x', '~/.cache/koda-absent-tool', '/nonexistent/koda-cache'];

  test('leaves out folders of the clone, and keeps the others as written', async () => {
    expect(await held(['./dist', ...KEPT, 'dist', '.', 'a/b/', '.nax', '.nax/../dist'])).toEqual(KEPT);
  });

  test('is an empty list when nothing is left', async () => {
    expect(await held(['./dist', '.'])).toEqual([]);
  });

  test('a folder of the clone that leads to the runner\'s files is refused all the same', async () => {
    const linked: JobCheck = {
      check: async (_job, repoDir) => {
        await symlink('/runner', join(repoDir, 'dist'));
        return { ok: true, denyRead: [], allowWrite: ['dist'] };
      },
    };
    const w = await world('RUN', {}, linked);
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: NOT_APPLIED });
    expect(w.log.lines.filter((line) => line.level === 'warn').map((line) => line.fields?.['setting'])).toEqual(['execution.sandbox.filesystem.allowWrite']);
  });
});
