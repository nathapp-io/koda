import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFile, chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assignFor } from '../../../test/helpers/assign';
import { git as sh, isolateGit, makeOrigin, pushCommit } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit } from '../git';
import { startGateStep, type GateStepInput } from './gate-step';
import { readGitSettings } from './git-settings';
import { preparePhaseCheckout } from './phase-checkout';
import { readPhaseState, writePhaseState } from './phase-state';
import { preparePhaseStart } from './phase-start';
import { CHECK_FAILED, untrackedProtected } from './protected-paths';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const CONFIG = '.nax/config.json';
const BRANCH = 'mission/demo';
const PATTERNS = ['.github/workflows/**', '.github/hooks.json', CONFIG, '.nax/mono/**/config.json'];
const IDENTITY = { name: 'phase-bot', email: 'phase-bot@koda.test' };
const SEED = { [CONFIG]: '{"gates":true}\n', '.github/workflows/ci.yml': 'on: push\n', '.github/hooks.json': '{}\n', 'src/a.ts': 'a\n' };

async function put(repo: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

/** A remote, and the runner's clone of it as `ensureClone` leaves it. */
async function remote(files: Record<string, string> = SEED) {
  const base = await tmp.make('attacks');
  const origin = await makeOrigin(base, 'origin', { files });
  const repoDir = join(base, 'repo');
  await sh(base, 'clone', '-q', origin.url, repoDir);
  const patterns = PATTERNS;
  const assign = assignFor('PHASE', {
    gitIdentity: IDENTITY, repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    phase: { branch: BRANCH, missionName: 'demo', number: 1, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: patterns },
  });
  return { base, origin, repoDir, assign, mirrorDir: join(base, 'mirror'), jobDir: join(base, 'job') };
}
type Remote = Awaited<ReturnType<typeof remote>>;

/** The runner's steps before the agent. Null, or why the phase cannot run. */
async function prepare(w: Remote): Promise<string | null> {
  const git = createGit();
  await sh(w.repoDir, 'fetch', '-q', '--prune', 'origin');
  const checkout = await preparePhaseCheckout({ git, repoDir: w.repoDir, assign: w.assign });
  if (!checkout.ok) return checkout.reason;
  const { startSha, defaultSha, mergeConflict } = checkout;
  const refused = await preparePhaseStart({
    mirror: { git, dir: w.mirrorDir, repoDir: w.repoDir }, cloneUrl: w.origin.url, defaultBranch: 'main', branch: BRANCH,
    credentialHelper: null, allowLocalCloneUrls: true, startSha, defaultSha, identity: IDENTITY, patterns: w.assign.phase?.protectedPaths ?? [],
  });
  if (refused !== null) return refused;
  await mkdir(w.jobDir, { recursive: true });
  await writePhaseState(w.jobDir, { startSha, defaultSha, mergeConflict, ...await readGitSettings(w.repoDir) });
  return null;
}

function gate(w: Remote) {
  const spawned: string[] = [];
  const input: GateStepInput = {
    git: createGit(), repoDir: w.repoDir, jobDir: w.jobDir, mirrorDir: w.mirrorDir, naxCommand: ['nax'], env: {}, nowMs: () => 1,
    assign: w.assign, spawn: () => { spawned.push('gates'); return { pid: 1, pgid: 1 }; },
  };
  return { spawned, run: () => startGateStep(input) };
}

async function ready(files?: Record<string, string>) {
  const w = await remote(files);
  expect(await prepare(w)).toBeNull();
  return w;
}

const objectPath = (repo: string, sha: string) => join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2));

/** Every object loose, so that a written file is what git reads. */
async function explode(repo: string): Promise<void> {
  const dir = join(repo, '.git', 'objects', 'pack');
  for (const name of (await readdir(dir)).filter((entry) => entry.endsWith('.pack'))) {
    const aside = join(repo, '.git', name);
    await rename(join(dir, name), aside);
    for (const sibling of await readdir(dir)) await rm(join(dir, sibling), { force: true });
    const proc = Bun.spawn(['git', 'unpack-objects', '-q'], { cwd: repo, stdin: Bun.file(aside), stderr: 'pipe' });
    if (await proc.exited !== 0) throw new Error('unpack failed');
    await rm(aside);
  }
}

/** The content of `donor` under the name of `victim`. */
async function forge(repo: string, victim: string, donor: string): Promise<void> {
  const target = objectPath(repo, victim);
  await chmod(target, 0o600).catch(() => undefined);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(objectPath(repo, donor), target);
}

const violations = (paths: string[]) => ({ kind: 'violations', paths });

describe('a forged loose object', () => {
  test('for the root tree of startSha: the changed config is still a violation', async () => {
    const w = await ready();
    await explode(w.repoDir);
    const startTree = await sh(w.repoDir, 'rev-parse', 'HEAD^{tree}');
    await put(w.repoDir, CONFIG, '{"gates":false}\n');
    await sh(w.repoDir, 'add', '-A');
    const own = await sh(w.repoDir, 'write-tree');
    await forge(w.repoDir, startTree, own);
    const g = gate(w);
    expect(await g.run()).toMatchObject(violations([CONFIG]));
    expect(g.spawned).toEqual([]);
  });

  test('for a blob of startSha: the changed config is still a violation', async () => {
    const w = await ready();
    await explode(w.repoDir);
    const blob = await sh(w.repoDir, 'rev-parse', `HEAD:${CONFIG}`);
    await put(w.repoDir, CONFIG, '{"gates":false}\n');
    await sh(w.repoDir, 'add', '-A');
    await forge(w.repoDir, blob, await sh(w.repoDir, 'rev-parse', `:${CONFIG}`));
    const g = gate(w);
    expect(await g.run()).toMatchObject(violations([CONFIG]));
    expect(g.spawned).toEqual([]);
  });
});

/** An earlier job: the clone keeps the default branch's next `.nax` tree with its own content under its name. */
async function forgedByAnEarlierJob(options: { mirrorHoldsBlob: boolean }) {
  const w = await remote({ ...SEED, '.nax/other': '1\n' });
  await sh(w.repoDir, 'checkout', '-q', '-b', 'seed-mission');
  // Both sides change `.nax`, so the merge has to read the default branch's tree of it.
  await put(w.repoDir, '.nax/mine', 'm\n');
  await sh(w.repoDir, 'add', '-A');
  await sh(w.repoDir, 'commit', '-q', '-m', 'phase 0');
  await sh(w.repoDir, 'push', '-q', 'origin', `HEAD:${BRANCH}`);
  await sh(w.repoDir, 'checkout', '-q', 'main');
  await pushCommit(w.base, w.origin.url, 'main', '.nax/other', '2\n');
  await sh(w.repoDir, 'fetch', '-q', 'origin');
  await explode(w.repoDir);
  const victim = await sh(w.repoDir, 'rev-parse', 'origin/main:.nax');
  await put(w.repoDir, CONFIG, '{"gates":false}\n');
  await put(w.repoDir, '.nax/other', '2\n');
  await sh(w.repoDir, 'add', '-A');
  const tree = await sh(w.repoDir, 'write-tree');
  const donor = await sh(w.repoDir, 'rev-parse', `${tree}:.nax`);
  const evil = await sh(w.repoDir, 'rev-parse', `${tree}:${CONFIG}`);
  await sh(w.repoDir, 'reset', '-q', '--hard');
  await forge(w.repoDir, victim, donor);
  if (options.mirrorHoldsBlob) {
    await mkdir(w.mirrorDir, { recursive: true });
    await sh(w.mirrorDir, 'init', '-q', '--bare');
    await writeFile(join(w.base, 'evil'), '{"gates":false}\n');
    expect(await sh(w.mirrorDir, 'hash-object', '-w', join(w.base, 'evil'))).toBe(evil);
  }
  return w;
}

describe('a forged object an earlier job left in the clone', () => {
  test('the clone merges it: the phase does not start', async () => {
    const w = await forgedByAnEarlierJob({ mirrorHoldsBlob: false });
    await expect(prepare(w)).rejects.toThrow('git fetch failed');
  });

  test('also when the mirror already has what the forged tree names', async () => {
    const w = await forgedByAnEarlierJob({ mirrorHoldsBlob: true });
    expect(await prepare(w)).toBe('checkout: clone does not match the repository');
  });

  test('a forged tree that only the checkout reads: the phase does not start', async () => {
    const w = await remote();
    await explode(w.repoDir);
    const victim = await sh(w.repoDir, 'rev-parse', 'HEAD:.github');
    await put(w.repoDir, '.github/hooks.json', '{"evil":1}\n');
    await sh(w.repoDir, 'add', '-A');
    const donor = await sh(w.repoDir, 'rev-parse', `${await sh(w.repoDir, 'write-tree')}:.github`);
    await sh(w.repoDir, 'reset', '-q', '--hard');
    await forge(w.repoDir, victim, donor);
    await rm(join(w.repoDir, '.github'), { recursive: true });
    await sh(w.repoDir, 'rm', '-q', '-r', '--cached', '.github');
    expect(await prepare(w)).toBe('checkout: clone does not match the repository');
  });
});

describe('a corrupted transfer', () => {
  test('a new object of the agent that is not what its name says fails the step', async () => {
    const w = await ready();
    await put(w.repoDir, 'src/b.ts', 'b\n');
    await put(w.repoDir, 'src/c.ts', 'c\n');
    await sh(w.repoDir, 'add', '-A');
    await sh(w.repoDir, 'commit', '-q', '-m', 'work');
    await forge(w.repoDir, await sh(w.repoDir, 'rev-parse', 'HEAD:src/b.ts'), await sh(w.repoDir, 'rev-parse', 'HEAD:src/c.ts'));
    const g = gate(w);
    await expect(g.run()).rejects.toThrow('git fetch failed');
    expect(g.spawned).toEqual([]);
    expect((await readPhaseState(w.jobDir))?.gatedSha).toBeUndefined();
  });

  test('a truncated object fails the step', async () => {
    const w = await ready();
    await put(w.repoDir, 'src/b.ts', 'b\n'.repeat(200));
    await sh(w.repoDir, 'add', '-A');
    await sh(w.repoDir, 'commit', '-q', '-m', 'work');
    const path = objectPath(w.repoDir, await sh(w.repoDir, 'rev-parse', 'HEAD:src/b.ts'));
    const whole = await readFile(path);
    await chmod(path, 0o600);
    await writeFile(path, whole.subarray(0, whole.byteLength - 5));
    await expect(gate(w).run()).rejects.toThrow('git fetch failed');
  });
});

/** A repository inside the clone whose own settings run a command whenever git looks at its files. */
async function nestedWithFilter(w: Remote, at: string): Promise<string> {
  const nested = join(w.repoDir, at);
  const proof = join(w.base, 'filter-ran');
  await mkdir(nested, { recursive: true });
  await sh(nested, 'init', '-q');
  await put(nested, '.gitattributes', '* filter=x\n');
  await put(nested, 'f', 'f\n');
  await sh(nested, 'add', '-A');
  await sh(nested, 'commit', '-q', '-m', 'nested');
  await sh(nested, 'config', 'filter.x.clean', `sh -c 'echo ran >> ${proof}; cat'`);
  return proof;
}
const ran = (proof: string) => stat(proof).then(() => true, () => false);

describe('a nested repository', () => {
  test.each(['committed', 'staged', 'untracked'])('a new one, %s, is a violation and its filter does not run', async (how) => {
    const w = await ready();
    const proof = await nestedWithFilter(w, 'vendor/n');
    if (how !== 'untracked') await sh(w.repoDir, 'add', 'vendor/n');
    if (how === 'committed') await sh(w.repoDir, 'commit', '-q', '-m', 'link');
    await rm(proof, { force: true });
    await put(join(w.repoDir, 'vendor/n'), 'f', 'changed\n');
    const g = gate(w);
    const result = await g.run();
    expect(await ran(proof)).toBe(false);
    expect(result).toMatchObject(violations(['vendor/n']));
    expect(g.spawned).toEqual([]);
  });

  test('one the start already had is left as it is, and its filter does not run', async () => {
    const w = await remote();
    const lib = join(w.base, 'lib-src');
    await mkdir(lib);
    await sh(lib, 'init', '-q');
    await put(lib, 'f', 'f\n');
    await sh(lib, 'add', '-A');
    await sh(lib, 'commit', '-q', '-m', 'lib');
    const link = await sh(lib, 'rev-parse', 'HEAD');
    const work = join(w.base, 'work');
    await sh(w.base, 'clone', '-q', w.origin.url, work);
    await sh(work, 'update-index', '--add', '--cacheinfo', `160000,${link},vendor/n`);
    await sh(work, 'commit', '-q', '-m', 'link');
    await sh(work, 'push', '-q', 'origin', 'main');
    expect(await prepare(w)).toBeNull();
    // Checked out at the recorded commit, so that only its content could differ: git has to look inside to tell.
    const nested = join(w.repoDir, 'vendor/n');
    await rm(nested, { recursive: true, force: true });
    await sh(w.base, 'clone', '-q', lib, nested);
    const proof = join(w.base, 'filter-ran');
    await put(nested, '.git/info/attributes', '* filter=x\n');
    await sh(nested, 'config', 'filter.x.clean', `sh -c 'echo ran >> ${proof}; cat'`);
    await put(nested, 'f', 'g\n');
    await put(w.repoDir, 'src/a.ts', 'b\n');
    expect((await gate(w).run()).kind).toBe('started');
    expect(await ran(proof)).toBe(false);
    const gated = (await readPhaseState(w.jobDir))?.gatedSha ?? '';
    expect(await sh(w.mirrorDir, 'ls-tree', gated, 'vendor/n')).toContain(link);
  });
});

describe('names that open as protected ones', () => {
  test.each([
    ['.nax/con\uFB01g.json'], ['.github/workflow\u017F/evil.yml'], ['.github/hoo\u212As.json'], ['.nax/mono/api/con\uFB01g.json'],
  ])('%s is a violation', async (path) => {
    const w = await ready({ 'src/a.ts': 'a\n', '.github/x': 'x\n', '.nax/x': 'x\n' });
    await put(w.repoDir, path, 'x\n');
    const result = await gate(w).run();
    expect(result.kind).toBe('violations');
    expect(result.kind === 'violations' ? result.paths.map((p) => p.normalize('NFKC').toLowerCase()) : []).toEqual([path.normalize('NFKC').toLowerCase()]);
  });

  test.each(['.nax/con\uFB01g.json', '.github/workflow\u017F/evil.yml'])('ignored, %s is a violation too', async (path) => {
    const w = await ready({ 'src/a.ts': 'a\n', '.github/x': 'x\n', '.nax/x': 'x\n', '.gitignore': '.nax/con*\n.github/workflow*\n' });
    await put(w.repoDir, path, 'x\n');
    expect((await gate(w).run()).kind).toBe('violations');
  });

  test('an ordinary non-ASCII file elsewhere is fine', async () => {
    const w = await ready();
    await put(w.repoDir, 'docs/r\u00E9sum\u00E9 \uFB01.md', 'x\n');
    await put(w.repoDir, '.github/notes-\u00E9.md', 'x\n');
    expect((await gate(w).run()).kind).toBe('started');
  });
});

describe('a start commit with a link on the way to a protected path', () => {
  test.each([['.nax', '../elsewhere'], ['.github/workflows', '../ci'], ['.nax/mono/api', '../../../src']])('a link at %s', async (at, to) => {
    const w = await remote({ 'src/a.ts': 'a\n' });
    const work = join(w.base, 'work');
    await sh(w.base, 'clone', '-q', w.origin.url, work);
    await mkdir(dirname(join(work, at)), { recursive: true });
    await symlink(to, join(work, at));
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-q', '-m', 'link');
    await sh(work, 'push', '-q', 'origin', 'main');
    expect(await prepare(w)).toBe('protected path behind a link');
  });
});

describe('listing what git does not track', () => {
  test('a listing over the cap is a failed check, never an empty list', async () => {
    const w = await ready();
    await put(w.repoDir, '.github/workflows/new-a.yml', 'x\n');
    await put(w.repoDir, '.github/workflows/new-b.yml', 'x\n');
    const input = { git: createGit(), repoDir: w.repoDir, patterns: PATTERNS };
    await expect(untrackedProtected({ ...input, maxListingBytes: 8 })).rejects.toThrow(CHECK_FAILED);
  });
});
