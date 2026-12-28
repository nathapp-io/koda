import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFile, chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assignFor } from '../../../test/helpers/assign';
import { git as sh, isolateGit, makeOrigin } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit } from '../git';
import { startGateStep, type GateStepInput } from './gate-step';
import { readPhaseState } from './phase-state';
import { preparePhaseWork } from './phase-start';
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

/** A remote, and where the runner makes the job's clone of it. */
async function remote(files: Record<string, string> = SEED, patterns: string[] = PATTERNS) {
  const base = await tmp.make('attacks');
  const origin = await makeOrigin(base, 'origin', { files });
  const assign = assignFor('PHASE', {
    gitIdentity: IDENTITY, repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    phase: { branch: BRANCH, missionName: 'demo', number: 1, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: patterns },
  });
  const workspaceRoot = join(base, 'ws');
  return { base, origin, assign, workspaceRoot, repoDir: join(workspaceRoot, '.phase', assign.jobId), mirrorDir: join(base, 'mirror'), jobDir: join(base, 'job') };
}
type Remote = Awaited<ReturnType<typeof remote>>;

/** The runner's steps before the agent. Null, or why the phase cannot run. */
async function prepare(w: Remote): Promise<string | null> {
  await mkdir(w.jobDir, { recursive: true });
  const work = await preparePhaseWork({
    git: createGit(), assign: w.assign, workspaceRoot: w.workspaceRoot, mirrorDir: w.mirrorDir, jobDir: w.jobDir,
    credentialHelper: null, allowLocalCloneUrls: true, warn: () => undefined,
  });
  return work.ok ? null : work.reason;
}

function gate(w: Remote) {
  const spawned: string[] = [];
  const input: GateStepInput = {
    git: createGit(), repoDir: w.repoDir, jobDir: w.jobDir, mirrorDir: w.mirrorDir, naxCommand: ['nax'], env: {}, nowMs: () => 1,
    assign: w.assign, spawn: () => { spawned.push('gates'); return { pid: 1, pgid: 1 }; },
  };
  return { spawned, run: () => startGateStep(input) };
}

async function ready(files?: Record<string, string>, patterns?: string[]) {
  const w = await remote(files, patterns);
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

/** Commits to `main` of the remote, as someone else would have before the phase. */
async function pushed(w: Remote, files: Record<string, string>, message: string): Promise<void> {
  const work = join(w.base, 'work');
  if (!await stat(work).catch(() => null)) await sh(w.base, 'clone', '-q', w.origin.url, work);
  for (const [path, content] of Object.entries(files)) await put(work, path, content);
  // The named files only: `add -A` here would normalize the others in passing.
  await sh(work, 'add', '--', ...Object.keys(files));
  await sh(work, 'commit', '-q', '-m', message);
  await sh(work, 'push', '-q', 'origin', 'main');
}
const gatedOf = async (w: Remote) => (await readPhaseState(w.jobDir))?.gatedSha ?? '';
/** The blob's bytes, as stored: `sh` trims. */
const stored = async (w: Remote, path: string) =>
  new Response(Bun.spawn(['git', 'cat-file', 'blob', `${await gatedOf(w)}:${path}`], { cwd: w.mirrorDir, stdout: 'pipe' }).stdout).text();

describe('files the repository never normalized', () => {
  async function unnormalized() {
    const w = await remote({ 'src/a.ts': 'a\n', 'docs/old.txt': 'one\r\n', '.github/hooks.json': '{}\r\n' });
    await pushed(w, { '.gitattributes': '*.txt text eol=lf\n*.json text eol=lf\n' }, 'attributes');
    expect(await prepare(w)).toBeNull();
    return w;
  }

  test('the phase starts and they are not renormalized', async () => {
    const w = await unnormalized();
    await put(w.repoDir, 'src/a.ts', 'b\n');
    expect((await gate(w).run()).kind).toBe('started');
    expect(await stored(w, 'docs/old.txt')).toBe('one\r\n');
    expect(await stored(w, '.github/hooks.json')).toBe('{}\r\n');
    expect(await sh(w.mirrorDir, 'diff', '--name-only', 'refs/koda/start', await gatedOf(w))).toBe('src/a.ts');
  });

  test('an agent that does nothing gets no commit', async () => {
    const w = await unnormalized();
    await gate(w).run();
    expect(await gatedOf(w)).toBe((await readPhaseState(w.jobDir))?.startSha ?? 'none');
  });

  test('one the agent rewrote is committed as git would', async () => {
    const w = await unnormalized();
    await put(w.repoDir, 'docs/old.txt', 'two\r\n');
    await gate(w).run();
    expect(await stored(w, 'docs/old.txt')).toBe('two\n');
  });
});

describe('a protected file that reads differently from what is committed', () => {
  test.each(['ident', 'working-tree-encoding=UTF-16LE'])('the attribute %s on it', async (attribute) => {
    const w = await ready();
    await put(w.repoDir, '.gitattributes', `${CONFIG} ${attribute}\n`);
    const g = gate(w);
    // UTF-16 cannot be staged from these bytes, so git may fail the step before the attribute is asked.
    const result = await g.run().catch((error: Error) => error.message);
    expect(typeof result === 'string' ? result : result.kind).toMatch(attribute === 'ident' ? /violations/ : /violations|git add failed/);
    expect(g.spawned).toEqual([]);
  });

  test.each(['untracked', 'ignored'])('the attribute on an %s file below a pattern', async (how) => {
    const w = await ready({ ...SEED, '.gitignore': how === 'ignored' ? '.github/workflows/new.yml\n' : 'x\n' });
    await put(w.repoDir, '.gitattributes', '.github/workflows/new.yml ident\n');
    await put(w.repoDir, '.github/workflows/new.yml', 'x: $Id$\n');
    expect(await gate(w).run()).toMatchObject({ kind: 'violations' });
  });

  test('bytes that are not the blob: the line endings of a protected file', async () => {
    const w = await ready();
    await put(w.repoDir, '.gitattributes', '*.json text eol=lf\n');
    await put(w.repoDir, CONFIG, '{"gates":true}\r\n');
    expect(await gate(w).run()).toMatchObject(violations([CONFIG]));
  });

  test('a protected file the checkout itself converts is none', async () => {
    const w = await remote();
    await pushed(w, { '.gitattributes': `${CONFIG} text eol=crlf\n` }, 'crlf');
    expect(await prepare(w)).toBeNull();
    expect((await gate(w).run()).kind).toBe('started');
  });
});

describe('a folder git cannot list', () => {
  test('below a protected prefix is a failed check', async () => {
    const w = await ready();
    const dir = join(w.repoDir, '.github', 'workflows', 'sealed');
    await put(w.repoDir, '.github/workflows/sealed/evil.yml', 'x\n');
    await chmod(dir, 0o311);
    const g = gate(w);
    try {
      await expect(g.run()).rejects.toThrow(CHECK_FAILED);
      expect(g.spawned).toEqual([]);
    } finally {
      await chmod(dir, 0o755);
    }
  });
});

describe('a sharp s opens as two s', () => {
  test.each([
    ['.github/strasse/**', '.github/stra\u00DFe/x.yml'], ['.github/strasse/**', '.github/STRA\u1E9EE/x.yml'],
    ['.github/stra\u00DFe.yml', '.github/strasse.yml'], ['.github/stra\u1E9Ee.yml', '.github/strasse.yml'],
  ])('pattern %s, path %s', async (pattern, path) => {
    const w = await ready({ 'src/a.ts': 'a\n', '.github/x': 'x\n' }, [pattern]);
    await put(w.repoDir, path, 'x\n');
    expect((await gate(w).run()).kind).toBe('violations');
  });
});
