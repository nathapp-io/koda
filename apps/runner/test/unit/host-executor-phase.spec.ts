import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import type { CredentialProvider } from '../../src/credentials/broker';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import type { SpawnHandle } from '../../src/executor/job-executor';
import { jobProfilePath } from '../../src/executor/job-profile';
import type { SpawnNaxOptions } from '../../src/executor/nax-process';
import { PHASE_AGENT, repoPhaseAgentRefusal, writePhaseAgent } from '../../src/executor/phase-job/phase-agent';
import { readPhaseState, writePhaseState, type PhaseState } from '../../src/executor/phase-job/phase-state';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import { git as sh, isolateGit, makeOrigin, pushCommit } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const HANDLE: SpawnHandle = { pid: 4242, pgid: 4242 };
const BRANCH = 'mission/demo';
const RESERVED = 'reserved nax agent name in the repository';
const MERGE_FIRST = 'First merge `origin/main` into this branch and resolve the conflicts.';
const agentFile = (name: string) => `---\nname: ${name}\ndescription: A repository agent.\n---\nbody\n`;

async function world(options: { files?: Record<string, string>; conflict?: boolean } = {}) {
  const base = await tmp.make('phase-ex');
  const origin = await makeOrigin(base, 'origin', {
    files: { 'README.md': 'x\n', 'shared.txt': 'seed\n', ...options.files },
    ...(options.conflict === true ? { branches: [{ name: BRANCH, files: { 'shared.txt': 'mission\n' } }] } : {}),
  });
  if (options.conflict === true) await pushCommit(base, origin.url, 'main', 'shared.txt', 'main\n');
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const assign: AssignPayload = {
    jobId: 'cjob1', command: 'PHASE', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    ref: BRANCH, feature: 'demo', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: 'phase-bot', email: 'phase-bot@koda.test' },
    phase: { branch: BRANCH, missionName: 'demo', number: 1, task: 'Build the next step.', model: 'provider/model', timeoutSec: 900, protectedPaths: [] },
  };
  const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const calls: { readonly argv: readonly string[]; readonly options: SpawnNaxOptions }[] = [];
  const asked: string[] = [];
  const credentials: CredentialProvider = {
    acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }),
    release: async () => undefined,
    jobVariables: async (job) => { asked.push(job.jobId); return { ok: true, variables: { APP_SETTING: 'value' } }; },
  };
  const ex = new HostExecutor({ privatePaths: async () => [],
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log: createMemoryLogger(), nowMs: () => Date.now(), credentials,
    approvals: NO_APPROVALS, allowLocalCloneUrls: true,
    spawnNax: (argv, spawnOptions) => { calls.push({ argv, options: spawnOptions }); return HANDLE; },
  });
  const repoDir = join(workspaceRoot, 'acme', 'app');
  return { ex, row, repoDir, naxHome, calls, asked, taskPath: join(row.jobDir, 'agent-task.md') };
}
const put = async (path: string, content: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
};

describe('HostExecutor PHASE prepare', () => {
  test('checks out the mission branch and records the phase state at 0600', async () => {
    const w = await world();
    expect(await w.ex.prepare(w.row)).toEqual({ ok: true, branch: BRANCH });
    expect(await sh(w.repoDir, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    const head = await sh(w.repoDir, 'rev-parse', 'HEAD');
    expect(await readPhaseState(w.row.jobDir)).toEqual({
      startSha: head, defaultSha: head, mergeConflict: false, gitConfig: await readFile(join(w.repoDir, '.git', 'config'), 'utf8'),
    });
    expect((await stat(join(w.row.jobDir, 'phase-state.json'))).mode & 0o777).toBe(0o600);
  });

  test('the recorded git config is the one holding the job identity', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    expect((await readPhaseState(w.row.jobDir))?.gitConfig).toContain('name = phase-bot');
  });

  test('refuses a repository with an agent of the reserved name, whatever its file is called', async () => {
    const w = await world({ files: { '.claude/agents/helper.md': agentFile(PHASE_AGENT) } });
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: RESERVED });
  });

  test('forces the sandbox in the job profile', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    const profile = JSON.parse(await readFile(jobProfilePath(w.naxHome, 'cjob1'), 'utf8')) as { execution: { sandbox: { enabled?: boolean } } };
    expect(profile.execution.sandbox.enabled).toBe(true);
  });
});

describe('HostExecutor PHASE spawn', () => {
  test('writes the agent file and the task, and starts the phase agent with the job variables', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    expect(await w.ex.spawn(w.row)).toEqual(HANDLE);
    expect(w.calls[0]?.argv).toEqual([
      'nax', 'agents', 'run', 'koda-job-phase', '--task-file', w.taskPath, '--json', '--profile', 'koda-job-cjob1',
      '--model', 'provider/model', '--timeout', '900',
    ]);
    expect(await readFile(w.taskPath, 'utf8')).toBe('Build the next step.');
    expect((await stat(w.taskPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(join(w.naxHome, 'agents', 'koda-job-phase.md'), 'utf8')).toContain('tools: Read, Glob, Grep, Git, Write, Edit, Delete, Bash');
    expect(w.asked).toEqual(['cjob1']);
    expect(w.calls[0]?.options.env['APP_SETTING']).toBe('value');
    expect(w.calls[0]?.options.env['NAX_FORGE_TOKEN_FILE']).toBeUndefined();
    expect(w.calls[0]?.options.cwd).toBe(w.repoDir);
  });

  test('a merge that conflicted is the first thing the task asks for', async () => {
    const w = await world({ conflict: true });
    await w.ex.prepare(w.row);
    await w.ex.spawn(w.row);
    expect(await readFile(w.taskPath, 'utf8')).toBe(`${MERGE_FIRST}\n\nBuild the next step.`);
  });

  test('an agent of the reserved name that appeared after prepare stops the start', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await put(join(w.repoDir, '.claude', 'agents', 'late.md'), agentFile(PHASE_AGENT));
    await expect(w.ex.spawn(w.row)).rejects.toThrow(RESERVED);
    expect(w.calls).toEqual([]);
  });

  test('no start without the phase state', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await writeFile(join(w.row.jobDir, 'phase-state.json'), 'not json');
    await expect(w.ex.spawn(w.row)).rejects.toThrow('phase state not readable');
    expect(w.calls).toEqual([]);
  });

  test('cleanup removes the task and keeps the agent file', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await w.ex.spawn(w.row);
    await w.ex.cleanup(w.row);
    expect(await stat(w.taskPath).catch(() => null)).toBeNull();
    expect(await stat(join(w.naxHome, 'agents', 'koda-job-phase.md')).then(() => true)).toBe(true);
  });
});

describe('writePhaseAgent', () => {
  test('names the writing tools and no model, at 0600, replacing whatever was there', async () => {
    const home = await tmp.make('agent-home');
    const path = join(home, 'agents', 'koda-job-phase.md');
    await put(path, 'stale');
    await chmod(path, 0o644);
    await writePhaseAgent(home);
    const [, frontmatter] = (await readFile(path, 'utf8')).split('---\n');
    const data = Bun.YAML.parse(frontmatter ?? '') as Record<string, unknown>;
    expect(data).toEqual({ name: PHASE_AGENT, description: expect.any(String), tools: 'Read, Glob, Grep, Git, Write, Edit, Delete, Bash' });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test('several starts at once leave one whole file and no leftovers', async () => {
    const home = await tmp.make('agent-many');
    await writePhaseAgent(home);
    const expected = await readFile(join(home, 'agents', 'koda-job-phase.md'), 'utf8');
    await Promise.all(Array.from({ length: 20 }, () => writePhaseAgent(home)));
    expect(await readdir(join(home, 'agents'))).toEqual(['koda-job-phase.md']);
    expect(await readFile(join(home, 'agents', 'koda-job-phase.md'), 'utf8')).toBe(expected);
  });
});

describe('repoPhaseAgentRefusal', () => {
  test.each([
    ['quoted', `---\nname: "${PHASE_AGENT}"\ndescription: d\n---\n`],
    ['with CRLF', `---\r\nname: ${PHASE_AGENT}\r\ndescription: d\r\n---\r\n`],
    ['with frontmatter YAML cannot parse', `---\nname: ${PHASE_AGENT}\ndescription: [unclosed\n---\n`],
    ['on the last of two name lines YAML cannot parse', `---\nname: other\nname: ${PHASE_AGENT}\ndescription: [unclosed\n---\n`],
  ])('refuses the name %s', async (_label, content) => {
    const repo = await tmp.make('agents');
    await put(join(repo, '.claude', 'agents', 'a.md'), content);
    expect(await repoPhaseAgentRefusal(repo)).toBe(RESERVED);
  });

  test('passes a repository without agents, with other agents, or with the name only in a body', async () => {
    const repo = await tmp.make('agents-ok');
    expect(await repoPhaseAgentRefusal(repo)).toBeNull();
    await put(join(repo, '.claude', 'agents', 'other.md'), agentFile('reviewer'));
    await put(join(repo, '.claude', 'agents', 'note.md'), `no frontmatter\nname: ${PHASE_AGENT}\n`);
    await put(join(repo, '.claude', 'agents', 'body.md'), `${agentFile('writer')}name: ${PHASE_AGENT}\n`);
    expect(await repoPhaseAgentRefusal(repo)).toBeNull();
  });
});

describe('phase state', () => {
  const STATE: PhaseState = { startSha: 'a'.repeat(40), defaultSha: 'b'.repeat(40), mergeConflict: true, gitConfig: '[core]\n\tbare = false\n' };

  test('reads back what was written and replaces an older one', async () => {
    const dir = await tmp.make('state');
    await writePhaseState(dir, { ...STATE, mergeConflict: false });
    await writePhaseState(dir, STATE);
    expect(await readPhaseState(dir)).toEqual(STATE);
    expect(await readdir(dir)).toEqual(['phase-state.json']);
  });

  test.each([['nothing', null], ['not json', '{'], ['a wrong shape', '{"startSha":1}']])('%s reads as null', async (_label, content) => {
    const dir = await tmp.make('state-bad');
    if (content !== null) await writeFile(join(dir, 'phase-state.json'), content);
    expect(await readPhaseState(dir)).toBeNull();
  });
});
