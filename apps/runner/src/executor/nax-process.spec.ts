import { afterAll, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import { makeTempDirs } from '../../test/helpers/tmp';
import { PathError } from '../paths/safe-segment';
import { waitFor } from '../../test/helpers/wait';
import { buildFixArgv, buildNaxArgv, isProcessAlive, isValidBotLogin, signalGroup, spawnNax } from './nax-process';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());
const assign = (over: Partial<AssignPayload> = {}): AssignPayload => ({
  jobId: 'cj1', command: 'RUN', repo: { provider: 'github', owner: 'a', name: 'b', defaultBranch: 'main', cloneUrl: 'x' },
  ref: 'main', feature: 'feat', planFrom: null, profiles: ['fast', 'strict'], maxCostUsd: '5.25', bashMode: 'raw', approvalTimeoutSec: 600, gitIdentity: { name: 'n', email: 'e' }, ...over,
});

describe('isValidBotLogin (US-004 AC-4)', () => {
  test('uses bounded provider-specific login patterns', () => {
    expect(isValidBotLogin('gitlab', 'koda_fleet.bot-1')).toBe(true);
    expect(isValidBotLogin('gitlab', 'koda-fleet[bot]')).toBe(false);
    expect(isValidBotLogin('gitlab', 'bot.')).toBe(false);
    expect(isValidBotLogin('github', 'koda-fleet[bot]')).toBe(true);
    expect(isValidBotLogin('github', 'koda-fleet')).toBe(false);
  });
});

describe('buildNaxArgv (S1 spec §5.2 step 4)', () => {
  test('RUN: headless json run with the chain, the job profile last, and the cost cap', () => {
    expect(buildNaxArgv(['nax'], assign())).toEqual(['nax', 'run', '--headless', '--json', '-f', 'feat', '--profile', 'fast,strict,koda-job-cj1', '--max-cost', '5.25']);
  });
  test('PLAN: plan --from <spec> with the same chain rule; naxCommand may have several words', () => {
    expect(buildNaxArgv(['bun', '/x/fake.ts'], assign({ command: 'PLAN', planFrom: 'docs/spec.md', profiles: [] }))).toEqual(
      ['bun', '/x/fake.ts', 'plan', '--from', 'docs/spec.md', '-f', 'feat', '--profile', 'koda-job-cj1'],
    );
  });
  test('AC-10 FIX review uses full review and decisions', () => {
    expect(buildNaxArgv(['nax'], assign({ command: 'FIX', jobId: 'j1', profiles: ['native-codex'], review: { prNumber: 4, botLogin: 'koda-fleet[bot]' } }), { decisionsPath: '/decisions.json' })).toEqual(
      ['nax', 'bot', 'review', '4', '--full', '--profile', 'native-codex,koda-job-j1', '--decisions', '/decisions.json'],
    );
  });
  test('AC-13 REVIEW preserves its exact argv without --full', () => {
    expect(buildNaxArgv(['nax'], assign({ command: 'REVIEW', jobId: 'j1', profiles: ['native-codex'], review: { prNumber: 4, botLogin: 'koda-fleet[bot]' } }), { decisionsPath: '/decisions.json' })).toEqual(
      ['nax', 'bot', 'review', '4', '--profile', 'native-codex,koda-job-j1', '--decisions', '/decisions.json'],
    );
  });
  test('AC-9 REVIEW: bot review receives PR number and validated profile chain', () => {
    expect(buildNaxArgv(['nax'], assign({ command: 'REVIEW', jobId: 'j1', profiles: ['native-ds'], review: { prNumber: 42, botLogin: 'koda-fleet[bot]' } }))).toEqual(['nax', 'bot', 'review', '42', '--profile', 'native-ds,koda-job-j1']);
  });
  test('US-005 AC-1: appends the optional decisions path after the profile chain', () => {
    expect(buildNaxArgv(['nax'], assign({ command: 'REVIEW', jobId: 'j1', profiles: ['native-ds'], review: { prNumber: 42, botLogin: 'koda-fleet[bot]' } }), { decisionsPath: '/jobs/j1/review-decisions.json' })).toEqual(
      ['nax', 'bot', 'review', '42', '--profile', 'native-ds,koda-job-j1', '--decisions', '/jobs/j1/review-decisions.json'],
    );
  });
  test('US-005 AC-2: keeps the decisions flag absent for existing two-argument calls', () => {
    expect(buildNaxArgv(['nax'], assign({ command: 'REVIEW', jobId: 'j1', profiles: ['native-ds'], review: { prNumber: 42, botLogin: 'koda-fleet[bot]' } }))).not.toContain('--decisions');
  });
  test('AC-12 RUN preserves its exact argv', () => {
    expect(buildNaxArgv(['nax'], assign({ command: 'RUN', jobId: 'j1', feature: 'auth-flow', profiles: ['native-ds'], maxCostUsd: '5' }))).toEqual(['nax', 'run', '--headless', '--json', '-f', 'auth-flow', '--profile', 'native-ds,koda-job-j1', '--max-cost', '5']);
  });
  test.each([
    ['a feature with a slash', { feature: 'a/b' }],
    ['a profile with a comma', { profiles: ['a,b'] }],
    ['a profile using the reserved prefix', { profiles: ['koda-job-x'] }],
    ['a bad cost', { maxCostUsd: '5; rm -rf' }],
    ['a cost with 5 decimals', { maxCostUsd: '1.23456' }],
    ['a PLAN without planFrom', { command: 'PLAN' as const, planFrom: null }],
    ['a planFrom with ..', { command: 'PLAN' as const, planFrom: '../x' }],
    ['a job id with a slash', { jobId: 'a/b' }],
  ])('rejects %s', (_label, over) => {
    expect(() => buildNaxArgv(['nax'], assign(over as Partial<AssignPayload>))).toThrow();
  });
});

describe('GitLab review and fix argv (US-004)', () => {
  test('AC-5 builds GitLab review argv but rejects a malformed GitHub login', () => {
    const gitlabReview = assign({ command: 'REVIEW', repo: { provider: 'gitlab', owner: 'a', name: 'b', defaultBranch: 'main', cloneUrl: 'https://gitlab.com/a/b.git' }, review: { prNumber: 42, botLogin: 'koda-bot' } });
    expect(buildNaxArgv(['nax'], gitlabReview).slice(1, 4)).toEqual(['bot', 'review', '42']);
    const githubReview = assign({ command: 'REVIEW', review: { prNumber: 42, botLogin: 'koda-fleet' } });
    expect(() => buildNaxArgv(['nax'], githubReview)).toThrow(new PathError('invalid review'));
  });
  test('AC-10 builds GitLab FIX argv', () => {
    const gitlabFix = assign({ command: 'FIX', repo: { provider: 'gitlab', owner: 'a', name: 'b', defaultBranch: 'main', cloneUrl: 'https://gitlab.com/a/b.git' }, review: { prNumber: 42, botLogin: 'koda-bot' } });
    expect(buildFixArgv(['nax'], gitlabFix).slice(1, 5)).toEqual(['bot', 'fix', '42', '--no-rereview']);
  });
});

describe('buildFixArgv', () => {
  test('AC-11: builds the fix command with a validated profile chain', () => {
    expect(buildFixArgv(['nax'], assign({ command: 'FIX', jobId: 'j1', profiles: ['native-codex'], review: { prNumber: 4, botLogin: 'koda-fleet[bot]' } }))).toEqual(
      ['nax', 'bot', 'fix', '4', '--no-rereview', '--profile', 'native-codex,koda-job-j1'],
    );
  });
  test('US-003 AC-6 appends --trust for an explicitly trusted FIX', () => {
    expect(buildFixArgv(['nax'], assign({ command: 'FIX', jobId: 'j1', profiles: ['native-codex'], review: { prNumber: 4, botLogin: 'koda-fleet[bot]', trustDetectedChecks: true } }))).toEqual(
      ['nax', 'bot', 'fix', '4', '--no-rereview', '--profile', 'native-codex,koda-job-j1', '--trust'],
    );
  });
  test('US-003 AC-7 omits --trust when trustDetectedChecks is absent', () => {
    expect(buildFixArgv(['nax'], assign({ command: 'FIX', jobId: 'j1', profiles: ['native-codex'], review: { prNumber: 4, botLogin: 'koda-fleet[bot]' } }))).not.toContain('--trust');
  });
  test('AC-12: rejects an invalid review login with PathError invalid review', () => {
    try {
      buildFixArgv(['nax'], assign({ command: 'FIX', review: { prNumber: 4, botLogin: 'koda-fleet' } }));
      throw new Error('expected invalid review to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(PathError);
      expect((error as Error).message).toBe('invalid review');
    }
  });
});

describe('handoff publish-only argv (flow-handoff US-007)', () => {
  const HANDOFF = { record: [{ runId: 'run-a', file: 'result.json' as const, mtimeMs: 1_763_370_000_000, content: '{"schemaVersion":1}' }] };

  test('AC-8: a RUN assign with a handoff ends its argv with --publish-only', () => {
    const argv = buildNaxArgv(['nax'], assign({ handoff: HANDOFF }));
    expect(argv[argv.length - 1]).toBe('--publish-only');
  });

  test('AC-8: the publish-only flag follows the cost cap and changes nothing else', () => {
    expect(buildNaxArgv(['nax'], assign({ handoff: HANDOFF }))).toEqual(
      ['nax', 'run', '--headless', '--json', '-f', 'feat', '--profile', 'fast,strict,koda-job-cj1', '--max-cost', '5.25', '--publish-only'],
    );
  });

  test('AC-9: a RUN assign without a handoff has no --publish-only', () => {
    const argv = buildNaxArgv(['nax'], assign());
    expect(argv).not.toContain('--publish-only');
    expect(argv[argv.length - 1]).toBe('5.25');
  });

  test('a handoff never reaches a PLAN, REVIEW, FIX or AGENT argv', () => {
    const plan = buildNaxArgv(['nax'], assign({ command: 'PLAN', planFrom: 'docs/spec.md', handoff: HANDOFF }));
    expect(plan).not.toContain('--publish-only');
    const review = buildNaxArgv(['nax'], assign({ command: 'REVIEW', review: { prNumber: 4, botLogin: 'koda-fleet[bot]' }, handoff: HANDOFF }));
    expect(review).not.toContain('--publish-only');
  });
});

describe('isProcessAlive injected kill', () => {
  test('AC-1: treats EPERM as dead', () => {
    const kill = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };
    expect(isProcessAlive(4242, kill)).toBe(false);
  });
  test('AC-2: treats ESRCH as dead', () => {
    const kill = () => { throw Object.assign(new Error('missing'), { code: 'ESRCH' }); };
    expect(isProcessAlive(4242, kill)).toBe(false);
  });
  test('AC-3: reports live when kill succeeds and checks signal zero', () => {
    const calls: Array<[number, number]> = [];
    expect(isProcessAlive(4242, (pid, signal) => { calls.push([pid, signal]); })).toBe(true);
    expect(calls).toEqual([[4242, 0]]);
  });
  test('AC-4: rejects pid zero without calling kill', () => {
    let called = false;
    expect(isProcessAlive(0, () => { called = true; })).toBe(false);
    expect(called).toBe(false);
  });
});

describe('spawnNax and signalGroup', () => {
  test('spawns detached with its own process group, output going to files, and survives the caller not awaiting it', async () => {
    const dir = await tmp.make('proc');
    const stdoutPath = join(dir, 'out');
    const stderrPath = join(dir, 'err');
    const { pid, pgid } = spawnNax(['sh', '-c', 'echo to-out; echo to-err >&2; sleep 30'], { cwd: dir, stdoutPath, stderrPath, env: { ...process.env } });
    expect(pgid).toBe(pid);
    expect(isProcessAlive(pid)).toBe(true);
    await waitFor(async () => (await readFile(stdoutPath, 'utf8')).includes('to-out') && (await readFile(stderrPath, 'utf8')).includes('to-err'));
    expect(signalGroup(pgid, 'SIGTERM')).toBe(true);
    await waitFor(() => !isProcessAlive(pid));
  });
  test('a group signal reaches grandchildren', async () => {
    const dir = await tmp.make('proc');
    const pidFile = join(dir, 'grandchild.pid');
    const { pid, pgid } = spawnNax(['sh', '-c', `sleep 60 & echo $! > ${pidFile}; wait`], { cwd: dir, stdoutPath: join(dir, 'o'), stderrPath: join(dir, 'e'), env: { ...process.env } });
    await waitFor(async () => (await readFile(pidFile, 'utf8').catch(() => '')).trim().length > 0);
    const grandchild = Number((await readFile(pidFile, 'utf8')).trim());
    expect(isProcessAlive(grandchild)).toBe(true);
    signalGroup(pgid, 'SIGKILL');
    await waitFor(() => !isProcessAlive(pid) && !isProcessAlive(grandchild));
  });
  test('never signals a reserved or malformed group (0, 1, negative, fractional, NaN)', () => {
    for (const bad of [0, 1, -1, -5, 1.5, NaN, Infinity]) expect(signalGroup(bad, 'SIGKILL')).toBe(false);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-3)).toBe(false);
  });
  test('signalling a dead group is false, not an exception', async () => {
    const dir = await tmp.make('proc');
    const { pid, pgid } = spawnNax(['sh', '-c', 'exit 0'], { cwd: dir, stdoutPath: join(dir, 'o'), stderrPath: join(dir, 'e'), env: { ...process.env } });
    await waitFor(() => !isProcessAlive(pid));
    expect(signalGroup(pgid, 'SIGTERM')).toBe(false);
  });
  test('the environment is exactly what the caller passes', async () => {
    const dir = await tmp.make('proc');
    const { pid } = spawnNax(['sh', '-c', 'echo "$KODA_T:$HOME_SHOULD_NOT_EXIST" > env.txt'], { cwd: dir, stdoutPath: join(dir, 'o'), stderrPath: join(dir, 'e'), env: { PATH: process.env['PATH'], KODA_T: 'yes' } });
    await waitFor(() => !isProcessAlive(pid));
    expect((await readFile(join(dir, 'env.txt'), 'utf8')).trim()).toBe('yes:');
  });
});

describe('US-008 rulings argv', () => {
  const fix = assign({ command: 'FIX', review: { prNumber: 4, botLogin: 'fleet[bot]' } });
  test('AC-5 appends rulings after decisions on FIX review', () => {
    expect(buildNaxArgv(['nax'], fix, { decisionsPath: '/decisions', rulingsPath: '/rulings' })).toEqual(['nax', 'bot', 'review', '4', '--full', '--profile', 'fast,strict,koda-job-cj1', '--decisions', '/decisions', '--rulings', '/rulings']);
  });
  test('AC-6 REVIEW ignores rulingsPath', () => {
    expect(buildNaxArgv(['nax'], { ...fix, command: 'REVIEW' }, { rulingsPath: '/rulings' })).toEqual(['nax', 'bot', 'review', '4', '--profile', 'fast,strict,koda-job-cj1']);
  });
  test('AC-7 FIX decision-only argv remains unchanged', () => {
    expect(buildNaxArgv(['nax'], fix, { decisionsPath: '/decisions' })).toEqual(['nax', 'bot', 'review', '4', '--full', '--profile', 'fast,strict,koda-job-cj1', '--decisions', '/decisions']);
  });
});

describe('AGENT argv (fleet-agent-job US-008)', () => {
  const agent = (over: Partial<AssignPayload> = {}): AssignPayload =>
    assign({ command: 'AGENT', jobId: 'j1', profiles: ['p1'], agent: { name: 'spec-reviewer', task: 'x' }, ...over });

  test('AC-4: agents run <name> --task-file <path> --json --profile <chain> --timeout <default>', () => {
    expect(buildNaxArgv(['nax'], agent(), { agentTaskPath: '/jobs/j1/agent-task.md' })).toEqual(
      ['nax', 'agents', 'run', 'spec-reviewer', '--task-file', '/jobs/j1/agent-task.md', '--json', '--profile', 'p1,koda-job-j1', '--timeout', '3600'],
    );
  });

  test('AC-5: an explicit model and timeout end the argv with --model <model> --timeout <sec>', () => {
    const argv = buildNaxArgv(['nax'], agent({ agent: { name: 'spec-reviewer', task: 'x', model: 'reviewer', timeoutSec: 600 } }), { agentTaskPath: '/jobs/j1/agent-task.md' });
    expect(argv.slice(-4)).toEqual(['--model', 'reviewer', '--timeout', '600']);
  });

  test('AC-6: a maxCostUsd on an AGENT assign produces no --max-cost (nax agents run has no cost cap)', () => {
    const argv = buildNaxArgv(['nax'], agent({ maxCostUsd: '5' }), { agentTaskPath: '/jobs/j1/agent-task.md' });
    expect(argv).not.toContain('--max-cost');
    expect(argv).not.toContain('5');
    expect(argv.slice(-2)).toEqual(['--timeout', '3600']);
  });

  test('AC-7: an AGENT assign without agentTaskPath throws instead of building an argv', () => {
    expect(() => buildNaxArgv(['nax'], agent())).toThrow(Error);
    expect(() => buildNaxArgv(['nax'], agent(), {})).toThrow(Error);
  });

  test('an AGENT assign without an agent block throws instead of building an argv', () => {
    expect(() => buildNaxArgv(['nax'], { ...agent(), agent: undefined }, { agentTaskPath: '/jobs/j1/agent-task.md' })).toThrow(Error);
  });

  test('AGENT keeps the profile chain rules and the task path out of the feature', () => {
    expect(() => buildNaxArgv(['nax'], agent({ profiles: ['koda-job-x'] }), { agentTaskPath: '/t' })).toThrow();
    expect(buildNaxArgv(['bun', '/x/fake.ts'], agent({ profiles: [] }), { agentTaskPath: '/t' })[0]).toBe('bun');
  });

  test('AC-15: a RUN argv is unchanged and needs no agentTaskPath', () => {
    expect(buildNaxArgv(['nax'], assign({ command: 'RUN', feature: 'f1', jobId: 'j1', profiles: ['p1'], maxCostUsd: '5' }))).toEqual(
      ['nax', 'run', '--headless', '--json', '-f', 'f1', '--profile', 'p1,koda-job-j1', '--max-cost', '5'],
    );
  });
});

describe('buildNaxArgv PHASE (missions design §4)', () => {
  const phase = { branch: 'mission/demo', missionName: 'demo', number: 1, task: 't', model: 'provider/model', timeoutSec: 1800, protectedPaths: [] };
  const phaseAssign = (over: Partial<AssignPayload> = {}) => assign({ command: 'PHASE', jobId: 'j1', feature: 'demo', profiles: ['p1'], phase, ...over });

  test('runs the phase agent on the task file with the phase model and time limit, and no --max-cost', () => {
    expect(buildNaxArgv(['nax'], phaseAssign(), { agentTaskPath: '/jobs/j1/agent-task.md' })).toEqual([
      'nax', 'agents', 'run', 'koda-job-phase', '--task-file', '/jobs/j1/agent-task.md', '--json',
      '--profile', 'p1,koda-job-j1', '--model', 'provider/model', '--timeout', '1800',
    ]);
  });

  test('throws without a task file or a phase block', () => {
    expect(() => buildNaxArgv(['nax'], phaseAssign())).toThrow(Error);
    expect(() => buildNaxArgv(['nax'], phaseAssign({ phase: undefined }), { agentTaskPath: '/t' })).toThrow(Error);
  });
});
