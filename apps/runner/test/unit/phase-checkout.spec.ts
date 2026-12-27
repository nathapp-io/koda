import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload, PhaseAssign } from '@nathapp/fleet-protocol';
import { createGit } from '../../src/executor/git';
import { preparePhaseCheckout, type PhaseCheckout } from '../../src/executor/phase-job/phase-checkout';
import { cleanWorkspace, ensureClone } from '../../src/executor/workspace';
import { git as sh, isolateGit, makeOrigin, pushCommit, type OriginSpec } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());
const g = createGit();
const identity = { name: 'phase-bot', email: 'phase-bot@koda.test' };
const LOCAL_ORIGIN = { allowLocalCloneUrls: true };
const BRANCH = 'mission/demo';

async function setup(extra: Partial<OriginSpec> = {}) {
  const base = await tmp.make('phase-co');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x\n', 'shared.txt': 'seed\n' }, ...extra });
  const repoDir = join(base, 'clone');
  await ensureClone(g, { repoDir, cloneUrl: origin.url, identity, ...LOCAL_ORIGIN });
  const fetch = () => cleanWorkspace(g, repoDir, null, LOCAL_ORIGIN);
  await fetch();
  return { base, origin, repoDir, fetch };
}
const withMission = { branches: [{ name: BRANCH, files: { 'phase-1.txt': '1\n' } }] };

const phase = (over: Partial<PhaseAssign> = {}): PhaseAssign => ({
  branch: BRANCH, missionName: 'demo', number: 1, task: 't', model: 'p/m', timeoutSec: 600, protectedPaths: [], ...over,
});
const assign = (over: Partial<PhaseAssign> = {}): AssignPayload => ({
  jobId: 'j1', command: 'PHASE', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'x' },
  ref: BRANCH, feature: 'demo', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
  gitIdentity: identity, phase: phase(over),
});
const run = (repoDir: string, over: Partial<PhaseAssign> = {}) => preparePhaseCheckout({ git: g, repoDir, assign: assign(over) });
const rev = (repoDir: string, ref: string) => sh(repoDir, 'rev-parse', ref);
const branchOf = (repoDir: string) => sh(repoDir, 'symbolic-ref', '--short', 'HEAD');
const commitLocal = async (repoDir: string, name: string) => {
  await Bun.write(join(repoDir, name), 'local\n');
  await sh(repoDir, 'add', '-A');
  await sh(repoDir, 'commit', '-q', '-m', `local ${name}`);
};
const okOf = (result: PhaseCheckout) => {
  if (!result.ok) throw new Error(result.reason);
  return result;
};

describe('preparePhaseCheckout', () => {
  test('the first phase cuts the mission branch from origin/<default>', async () => {
    const { repoDir } = await setup();
    const tip = await rev(repoDir, 'origin/main');
    expect(await run(repoDir)).toEqual({ ok: true, startSha: tip, defaultSha: tip, mergeConflict: false });
    expect(await branchOf(repoDir)).toBe(BRANCH);
    expect(await rev(repoDir, 'HEAD')).toBe(tip);
  });

  test('a stale local mission branch with no origin branch is cut again from the default branch', async () => {
    const { repoDir } = await setup();
    await sh(repoDir, 'checkout', '-q', '-b', BRANCH);
    await commitLocal(repoDir, 'never-pushed.txt');
    const result = okOf(await run(repoDir));
    expect(result.startSha).toBe(await rev(repoDir, 'origin/main'));
  });

  test('a later phase continues origin/mission/<name>', async () => {
    const { repoDir } = await setup(withMission);
    const result = okOf(await run(repoDir));
    expect(result.startSha).toBe(await rev(repoDir, `origin/${BRANCH}`));
    expect(await rev(repoDir, 'HEAD')).toBe(result.startSha);
    expect(await branchOf(repoDir)).toBe(BRANCH);
  });

  test.each(['behind', 'ahead of', 'diverged from'] as const)('origin wins when the local branch is %s it', async (relation) => {
    const { repoDir, base, origin, fetch } = await setup(withMission);
    await sh(repoDir, 'checkout', '-q', '-B', BRANCH, `origin/${BRANCH}`);
    if (relation !== 'behind') await commitLocal(repoDir, 'local-only.txt');
    if (relation !== 'ahead of') await pushCommit(base, origin.url, BRANCH, 'phase-2.txt', '2\n');
    await sh(repoDir, 'checkout', '-q', 'main');
    await fetch();
    const result = okOf(await run(repoDir));
    expect(result.startSha).toBe(await rev(repoDir, `origin/${BRANCH}`));
    expect(await rev(repoDir, 'HEAD')).toBe(result.startSha);
  });

  test('new commits on the default branch are merged, and startSha is the merge commit with the job identity', async () => {
    const { repoDir, base, origin, fetch } = await setup(withMission);
    const mainTip = await pushCommit(base, origin.url, 'main', 'from-main.txt', 'm\n');
    await fetch();
    const missionTip = await rev(repoDir, `origin/${BRANCH}`);
    const result = okOf(await run(repoDir));
    expect(result).toMatchObject({ defaultSha: mainTip, mergeConflict: false });
    expect(result.startSha).toBe(await rev(repoDir, 'HEAD'));
    expect((await sh(repoDir, 'log', '-1', '--format=%P')).split(' ')).toEqual([missionTip, mainTip]);
    // The fixture sets GIT_AUTHOR_*; the job identity must still win.
    expect(await sh(repoDir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe('phase-bot <phase-bot@koda.test>|phase-bot <phase-bot@koda.test>');
  });

  test('a conflict leaves a clean tree at the old head with mergeConflict true', async () => {
    const { repoDir, base, origin, fetch } = await setup({ branches: [{ name: BRANCH, files: { 'shared.txt': 'mission\n' } }] });
    const mainTip = await pushCommit(base, origin.url, 'main', 'shared.txt', 'main\n');
    await fetch();
    const missionTip = await rev(repoDir, `origin/${BRANCH}`);
    expect(await run(repoDir)).toEqual({ ok: true, startSha: missionTip, defaultSha: mainTip, mergeConflict: true });
    expect(await rev(repoDir, 'HEAD')).toBe(missionTip);
    expect(await sh(repoDir, 'status', '--porcelain')).toBe('');
    expect(await stat(join(repoDir, '.git', 'MERGE_HEAD')).catch(() => null)).toBeNull();
    expect(await readFile(join(repoDir, 'shared.txt'), 'utf8')).toBe('mission\n');
  });

  /** A previous HEAD that ignores `stale.log`, which `clean` therefore kept, and one plain untracked file. */
  async function leaveBehind(repoDir: string): Promise<void> {
    await sh(repoDir, 'checkout', '-q', '-b', 'earlier');
    await Bun.write(join(repoDir, '.gitignore'), 'stale.log\n');
    await sh(repoDir, 'add', '-A');
    await sh(repoDir, 'commit', '-q', '-m', 'ignore stale.log');
    await Bun.write(join(repoDir, 'stale.log'), 'from an earlier job\n');
    await Bun.write(join(repoDir, 'untracked.txt'), 'from an earlier job\n');
  }
  const exists = (path: string) => stat(path).then(() => true, () => false);

  test('leftovers of an earlier HEAD, untracked or ignored there, are gone from the mission branch', async () => {
    const { repoDir } = await setup(withMission);
    await leaveBehind(repoDir);
    okOf(await run(repoDir));
    expect(await exists(join(repoDir, 'stale.log'))).toBe(false);
    expect(await exists(join(repoDir, 'untracked.txt'))).toBe(false);
    expect(await sh(repoDir, 'status', '--porcelain')).toBe('');
  });

  test('a conflict is undone to a clean tree with both kinds of leftover present', async () => {
    const { repoDir, base, origin, fetch } = await setup({ branches: [{ name: BRANCH, files: { 'shared.txt': 'mission\n' } }] });
    await pushCommit(base, origin.url, 'main', 'shared.txt', 'main\n');
    await fetch();
    await leaveBehind(repoDir);
    expect(okOf(await run(repoDir)).mergeConflict).toBe(true);
    expect(await exists(join(repoDir, 'stale.log'))).toBe(false);
    expect(await exists(join(repoDir, 'untracked.txt'))).toBe(false);
    expect(await sh(repoDir, 'status', '--porcelain')).toBe('');
  });

  test.each([
    ['a branch outside mission/', { branch: 'feat/demo' }],
    ['the default branch', { branch: 'main' }],
    ['a name that is not the mission name', { branch: 'mission/other' }],
    ['a name with a slash', { branch: 'mission/a/b', missionName: 'a/b' }],
    ['a name over 48 characters', { branch: `mission/${'a'.repeat(49)}`, missionName: 'a'.repeat(49) }],
  ])('refuses %s', async (_label, over) => {
    const { repoDir } = await setup();
    const before = await rev(repoDir, 'HEAD');
    expect(await run(repoDir, over)).toEqual({ ok: false, reason: 'checkout: invalid branchName' });
    expect(await rev(repoDir, 'HEAD')).toBe(before);
  });

  test('a default branch origin does not have is ref not found', async () => {
    const { repoDir } = await setup();
    const input = assign();
    const result = await preparePhaseCheckout({ git: g, repoDir, assign: { ...input, repo: { ...input.repo, defaultBranch: 'trunk' } } });
    expect(result).toEqual({ ok: false, reason: 'checkout: ref not found' });
  });
});

describe('preparePhaseCheckout and ignored files', () => {
  const PATTERNS = ['.nax/mono/**/config.json', '.github/workflows/**'];
  const exists = (path: string) => stat(path).then(() => true, () => false);

  test('removes what an earlier job left that a protected pattern matches, or leads to one, and nothing else', async () => {
    const { repoDir } = await setup({ files: { '.gitignore': '.nax/mono\n.github/\nbuild/\n' } });
    await Bun.write(join(repoDir, '.nax/mono/api/Config.json'), '{}');
    await Bun.write(join(repoDir, '.nax/mono/api/cache.bin'), 'x');
    await Bun.write(join(repoDir, '.github/workflows/left.yml'), 'x');
    await Bun.write(join(repoDir, 'build/out.js'), 'x');
    okOf(await run(repoDir, { protectedPaths: PATTERNS }));
    expect(await exists(join(repoDir, '.nax/mono/api/Config.json'))).toBe(false);
    expect(await exists(join(repoDir, '.github/workflows/left.yml'))).toBe(false);
    expect(await exists(join(repoDir, '.nax/mono/api/cache.bin'))).toBe(true);
    expect(await exists(join(repoDir, 'build/out.js'))).toBe(true);
  });

  test('removes an ignored link on the way to a pattern, not what it points at', async () => {
    const { repoDir } = await setup({ files: { '.gitignore': '.nax/mono\n', 'kept/a.txt': 'a\n' } });
    await mkdir(join(repoDir, '.nax'), { recursive: true });
    await symlink('../kept', join(repoDir, '.nax/mono'));
    okOf(await run(repoDir, { protectedPaths: PATTERNS }));
    expect(await exists(join(repoDir, '.nax/mono'))).toBe(false);
    expect(await exists(join(repoDir, 'kept/a.txt'))).toBe(true);
  });

  test('no patterns, nothing ignored is removed', async () => {
    const { repoDir } = await setup({ files: { '.gitignore': 'build/\n' } });
    await Bun.write(join(repoDir, 'build/out.js'), 'x');
    okOf(await run(repoDir));
    expect(await exists(join(repoDir, 'build/out.js'))).toBe(true);
  });
});
