import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadMockRef, ThreadMockSet } from '@nathapp/fleet-protocol';
import { git, isolateGit } from '../../test/helpers/git-fixture';
import { makeTempDirs } from '../../test/helpers/tmp';
import { createGit, type Git } from '../executor/git';
import { publishThreadDocs } from './thread-publish';

beforeAll(isolateGit);
const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const MOCKS = '.nax/features/f/mocks';
const SET_SHA = 'c'.repeat(64);
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const ref = (slug: string, body: string): ThreadMockRef =>
  ({ id: `id-${slug}`, slug, version: 1, sha256: sha(body), bytes: Buffer.byteLength(body) });
const setOf = (bodies: Record<string, string>): ThreadMockSet =>
  ({ sha256: SET_SHA, mocks: Object.entries(bodies).map(([slug, body]) => ref(slug, body)) });

async function repo(files: Record<string, string> = {}, message = 'seed\n\nKoda-Thread: t1'): Promise<string> {
  const root = await tmp.make('publish-mocks');
  await git(root, 'init', '-q', '-b', 'main');
  for (const [path, content] of Object.entries({ 'README.md': 'seed\n', ...files })) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await git(root, 'add', '-A', '-f');
  await git(root, 'commit', '-q', '-m', message);
  // The clone's base is on the remote; whatever is committed after it was made here.
  await git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await git(root, 'checkout', '-q', '--detach');
  return root;
}

interface Options {
  readonly bodies?: Record<string, string>;
  readonly set?: ThreadMockSet;
  readonly mode?: 'read' | 'full';
  readonly fetch?: (wanted: ThreadMockRef) => Promise<Uint8Array>;
  readonly locked?: boolean;
  readonly git?: Git;
}

function publish(worktree: string, options: Options = {}) {
  const set = options.set ?? (options.bodies === undefined ? undefined : setOf(options.bodies));
  const fetch = options.fetch ?? (async (wanted: ThreadMockRef) => new TextEncoder().encode(options.bodies?.[wanted.slug] ?? ''));
  return publishThreadDocs({
    git: options.git ?? createGit(), mutex: { acquire: async () => () => {}, isLocked: () => options.locked === true }, repoKey: 'repo', worktree,
    feature: 'f', threadId: 't1', title: 'Mocks', identity: { name: 'Bot', email: 'bot@koda.test' },
    mode: options.mode ?? 'read',
    ...(set === undefined ? {} : { mocks: { set, fetch } }),
  });
}

describe('publishThreadDocs with a mock set', () => {
  test('commits the mocks in read mode and echoes the set digest', async () => {
    const worktree = await repo();
    await writeFile(join(worktree, 'code.ts'), 'left alone\n');
    const result = await publish(worktree, { bodies: { inbox: '<p>i</p>', row: '<p>r</p>' } });
    expect(result).toMatchObject({ ok: true, paths: [`${MOCKS}/inbox.html`, `${MOCKS}/row.html`], ignored: ['code.ts'], mockSetSha256: SET_SHA });
    expect(result).not.toHaveProperty('mockSkip');
    expect(await git(worktree, 'show', `refs/heads/feat/f:${MOCKS}/inbox.html`)).toBe('<p>i</p>');
    expect(await git(worktree, 'log', '-1', '--format=%s')).toStartWith('docs(f):');
  });

  test('commits the removal of a mock the set no longer names, and of every mock for an empty set', async () => {
    const worktree = await repo({ [`${MOCKS}/inbox.html`]: 'i', [`${MOCKS}/old.html`]: 'o' });
    const first = await publish(worktree, { bodies: { inbox: 'i' } });
    expect(first).toMatchObject({ ok: true, paths: [`${MOCKS}/old.html`], mockSetSha256: SET_SHA });
    expect(first).not.toHaveProperty('mockSkip');
    const second = await publish(worktree, { bodies: {} });
    expect(second).toMatchObject({ ok: true, paths: [`${MOCKS}/inbox.html`], mockSetSha256: SET_SHA });
    expect(second).not.toHaveProperty('mockSkip');
    expect(await git(worktree, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('README.md');
  });

  test.each([
    ['another thread', 'docs(f): x\n\nKoda-Thread: t2'],
    ['a person', 'add a mock by hand'],
    ['a squash of this thread and another', 'f (#1)\n\n* a\n\nKoda-Thread: t1\n\n* b\n\nKoda-Thread: t2'],
  ])('leaves a mock last committed by %s', async (_name, message) => {
    const worktree = await repo({ [`${MOCKS}/theirs.html`]: 'theirs' }, message);
    expect(await publish(worktree, { bodies: { mine: 'm' } })).toMatchObject({ ok: true, paths: [`${MOCKS}/mine.html`], mockSetSha256: SET_SHA });
    expect(await publish(worktree, { bodies: {} })).toMatchObject({ ok: true, paths: [`${MOCKS}/mine.html`] });
    expect(await git(worktree, 'ls-tree', '-r', '--name-only', 'HEAD', `${MOCKS}/`)).toBe(`${MOCKS}/theirs.html`);
  });

  test('removes its own mock after a squash merge that kept its line', async () => {
    const worktree = await repo({ [`${MOCKS}/old.html`]: 'o' }, 'f (#1)\n\n* a\n\nKoda-Thread: t1\n\n* b\n\nKoda-Thread: t1');
    expect(await publish(worktree, { bodies: {} })).toMatchObject({ ok: true, paths: [`${MOCKS}/old.html`] });
  });

  test.each(['read', 'full'] as const)('publishes no change to the mock of another thread in %s mode', async (mode) => {
    const files = { [`${MOCKS}/edited.html`]: 'e', [`${MOCKS}/deleted.html`]: 'd' };
    const worktree = await repo(files, 'docs(f): x\n\nKoda-Thread: t2');
    await writeFile(join(worktree, MOCKS, 'edited.html'), 'changed by the agent');
    await rm(join(worktree, MOCKS, 'deleted.html'));
    expect(await publish(worktree, { bodies: { mine: 'm' }, mode })).toMatchObject({ ok: true, paths: [`${MOCKS}/mine.html`], ignored: [] });
    expect(await readFile(join(worktree, MOCKS, 'edited.html'), 'utf8')).toBe('e');
    expect(await readFile(join(worktree, MOCKS, 'deleted.html'), 'utf8')).toBe('d');
  });

  test('publishes nothing an agent committed by itself: not its own mock, nor its change to one of another thread', async () => {
    const worktree = await repo({ [`${MOCKS}/edited.html`]: 'e', [`${MOCKS}/deleted.html`]: 'd' }, 'docs(f): x\n\nKoda-Thread: t2');
    await writeFile(join(worktree, MOCKS, 'edited.html'), 'changed');
    await writeFile(join(worktree, MOCKS, 'stray.html'), 'not approved');
    await rm(join(worktree, MOCKS, 'deleted.html'));
    await git(worktree, 'add', '-A', '-f');
    await git(worktree, 'commit', '-q', '-m', 'wip');
    expect(await publish(worktree, { bodies: { mine: 'm' }, mode: 'full' })).toMatchObject({
      ok: true, paths: ['deleted', 'edited', 'mine', 'stray'].map((slug) => `${MOCKS}/${slug}.html`), ignored: [], mockSetSha256: SET_SHA,
    });
    expect(await git(worktree, 'ls-tree', '-r', '--name-only', 'HEAD', `${MOCKS}/`)).toBe(['deleted', 'edited', 'mine'].map((slug) => `${MOCKS}/${slug}.html`).join('\n'));
    expect(await git(worktree, 'show', `HEAD:${MOCKS}/edited.html`)).toBe('e');
  });

  test('a publish that left the mocks out does not make what the agent committed before it acceptable', async () => {
    const worktree = await repo({ [`${MOCKS}/edited.html`]: 'e' }, 'docs(f): x\n\nKoda-Thread: t2');
    await writeFile(join(worktree, MOCKS, 'edited.html'), 'changed');
    await writeFile(join(worktree, MOCKS, 'stray.html'), 'not approved');
    await git(worktree, 'add', '-A', '-f');
    await git(worktree, 'commit', '-q', '-m', 'wip');
    await writeFile(join(worktree, 'code.ts'), 'x\n');
    const skipped = await publish(worktree, { bodies: { mine: 'm' }, mode: 'full', fetch: async () => { throw new Error('gone'); } });
    expect(skipped).toMatchObject({ ok: true, paths: ['code.ts'], mockSkip: 'fetch_failed' });

    expect(await publish(worktree, { bodies: { mine: 'm' }, mode: 'full' })).toMatchObject({ ok: true, mockSetSha256: SET_SHA });
    expect(await git(worktree, 'ls-tree', '-r', '--name-only', 'HEAD', `${MOCKS}/`)).toBe(['edited', 'mine'].map((slug) => `${MOCKS}/${slug}.html`).join('\n'));
    expect(await git(worktree, 'show', `HEAD:${MOCKS}/edited.html`)).toBe('e');
  });

  test('a mock of another thread that this thread changed in a publish stays', async () => {
    const worktree = await repo({ [`${MOCKS}/theirs.html`]: 'e' }, 'docs(f): x\n\nKoda-Thread: t2');
    await writeFile(join(worktree, MOCKS, 'theirs.html'), 'changed as code');
    expect(await publish(worktree, { mode: 'full' })).toMatchObject({ ok: true, paths: [`${MOCKS}/theirs.html`] });
    expect(await publish(worktree, { bodies: {}, mode: 'full' })).toMatchObject({ ok: true, paths: [] });
    expect(await git(worktree, 'ls-tree', '-r', '--name-only', 'HEAD', `${MOCKS}/`)).toBe(`${MOCKS}/theirs.html`);
  });

  test('a name another thread removed and this one took is this thread\'s to remove', async () => {
    const worktree = await repo({ [`${MOCKS}/inbox.html`]: 'theirs' }, 'docs(f): x\n\nKoda-Thread: t2');
    await git(worktree, 'rm', '-q', `${MOCKS}/inbox.html`);
    await git(worktree, 'commit', '-q', '-m', 'docs(f): y\n\nKoda-Thread: t2');
    expect(await publish(worktree, { bodies: { inbox: 'mine' } })).toMatchObject({ ok: true, paths: [`${MOCKS}/inbox.html`] });
    expect(await publish(worktree, { bodies: {} })).toMatchObject({ ok: true, paths: [`${MOCKS}/inbox.html`] });
    expect(await git(worktree, 'ls-tree', '-r', '--name-only', 'HEAD', `${MOCKS}/`)).toBe('');
  });

  /** Two branches that change the mocks of thread t2, merged with `settle` deciding what the merge holds. */
  const merged = async (settle: (worktree: string) => Promise<void>): Promise<string> => {
    const worktree = await repo({ [`${MOCKS}/theirs.html`]: 'base' }, 'docs(f): x\n\nKoda-Thread: t2');
    const base = await git(worktree, 'rev-parse', 'HEAD');
    const change = async (body: string): Promise<string> => {
      await git(worktree, 'checkout', '-q', '--detach', base);
      await writeFile(join(worktree, MOCKS, 'theirs.html'), body);
      await git(worktree, 'commit', '-q', '-a', '-m', 'docs(f): y\n\nKoda-Thread: t2');
      return git(worktree, 'rev-parse', 'HEAD');
    };
    const side = await change('side');
    await change('main');
    await createGit().run(['merge', '--no-commit', '--no-ff', side], { cwd: worktree });
    await settle(worktree);
    await git(worktree, 'commit', '-q', '-m', 'Merge side');
    await git(worktree, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    return worktree;
  };

  test('keeps the version of another thread\'s mock that a merge settled, also after the agent changed it', async () => {
    const worktree = await merged(async (root) => {
      await writeFile(join(root, MOCKS, 'theirs.html'), 'settled');
      await git(root, 'add', '-A', '-f');
    });
    expect(await publish(worktree, { bodies: { mine: 'm' } })).toMatchObject({ ok: true, paths: [`${MOCKS}/mine.html`] });
    expect(await git(worktree, 'show', `HEAD:${MOCKS}/theirs.html`)).toBe('settled');

    await writeFile(join(worktree, MOCKS, 'theirs.html'), 'changed');
    await git(worktree, 'commit', '-q', '-a', '-m', 'wip');
    await git(worktree, 'update-ref', 'refs/heads/feat/f', 'HEAD');
    expect(await publish(worktree, { bodies: { mine: 'm' }, mode: 'full' })).toMatchObject({ ok: true, paths: [`${MOCKS}/theirs.html`] });
    expect(await git(worktree, 'show', `HEAD:${MOCKS}/theirs.html`)).toBe('settled');
  });

  test('does not bring back a mock that a merge removed', async () => {
    const worktree = await merged(async (root) => { await git(root, 'rm', '-q', '-f', `${MOCKS}/theirs.html`); });
    const result = await publish(worktree, { bodies: { mine: 'm' } });
    expect(result).toMatchObject({ ok: true, paths: [`${MOCKS}/mine.html`] });
    expect(result).not.toHaveProperty('mockSkip');
  });

  test('changes to many mocks of another thread do not use up the room of the published line', async () => {
    const files = Object.fromEntries(Array.from({ length: 700 }, (_, index) => [`${MOCKS}/${'long-name-'.repeat(5)}${index}.html`, 'x']));
    const worktree = await repo(files, 'docs(f): x\n\nKoda-Thread: t2');
    for (const path of Object.keys(files)) await writeFile(join(worktree, path), 'changed');
    const result = await publish(worktree, { bodies: { mine: 'm' }, mode: 'full' });
    expect(result).toMatchObject({ ok: true, paths: [`${MOCKS}/mine.html`] });
    expect(result).not.toHaveProperty('mockSkip');
  });

  test('removes a mock file nobody committed', async () => {
    const worktree = await repo();
    await fill(worktree, 1, () => `${MOCKS}/draft.html`);
    expect(await publish(worktree, { bodies: { mine: 'm' }, mode: 'full' })).toMatchObject({ ok: true, paths: [`${MOCKS}/mine.html`] });
    expect(await readdir(join(worktree, MOCKS))).toEqual(['mine.html']);
  });

  test('mocks already committed with the same bytes count as committed', async () => {
    const worktree = await repo({ [`${MOCKS}/inbox.html`]: 'i' });
    const head = await git(worktree, 'rev-parse', 'HEAD');
    const result = await publish(worktree, { bodies: { inbox: 'i' } });
    expect(result).toMatchObject({ ok: true, sha: head, paths: [], mockSetSha256: SET_SHA });
    expect(result).not.toHaveProperty('mockSkip');
  });

  test('a repository that ignores .nax/ reports not_committed beside the digest', async () => {
    const worktree = await repo({ '.gitignore': '.nax/\n' });
    const result = await publish(worktree, { bodies: { inbox: 'i' } });
    expect(result).toMatchObject({ ok: true, paths: [], mockSetSha256: SET_SHA, mockSkip: 'not_committed' });
  });

  test('a refused sync reports its reason and the digest, and the publish still succeeds', async () => {
    const worktree = await repo();
    await mkdir(join(worktree, 'docs'));
    await writeFile(join(worktree, 'docs/a.md'), 'doc\n');
    const result = await publish(worktree, { bodies: { inbox: 'i' }, fetch: async () => { throw new Error('gone'); } });
    expect(result).toMatchObject({ ok: true, paths: ['docs/a.md'], mockSetSha256: SET_SHA, mockSkip: 'fetch_failed' });
  });

  test('without a set there are no mock fields and an existing mocks directory is left alone', async () => {
    const worktree = await repo({ [`${MOCKS}/old.html`]: 'o' });
    const result = await publish(worktree);
    expect(result).toMatchObject({ ok: true, paths: [] });
    expect(result).not.toHaveProperty('mockSetSha256');
    expect(result).not.toHaveProperty('mockSkip');
    expect(await readFile(join(worktree, MOCKS, 'old.html'), 'utf8')).toBe('o');
  });

  test('a busy repository and a missing worktree fetch nothing', async () => {
    const worktree = await repo();
    let fetched = 0;
    const fetch = async () => { fetched += 1; return new Uint8Array(); };
    expect(await publish(worktree, { bodies: { inbox: 'i' }, fetch, locked: true })).toEqual({ ok: false, reason: 'repo_busy' });
    await rm(join(worktree, '.git'), { recursive: true });
    expect(await publish(worktree, { bodies: { inbox: 'i' }, fetch })).toEqual({ ok: false, reason: 'no_worktree' });
    expect(fetched).toBe(0);
  });
});

/** Writes `count` files named by `name` into the worktree. */
async function fill(worktree: string, count: number, name: (index: number) => string, content = 'x'): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await mkdir(join(worktree, name(index), '..'), { recursive: true });
    await writeFile(join(worktree, name(index)), content);
  }
}

const slugOf = (index: number): string => `m-${index}`;
const bodiesFor = (count: number, body: (index: number) => string = () => 'x'): Record<string, string> =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [slugOf(index), body(index)]));

describe('publishThreadDocs when the mocks cannot be published', () => {
  test('without a set a dirty mock-shaped file is ignored in read mode, as before', async () => {
    const worktree = await repo({ [`${MOCKS}/old.html`]: 'o' });
    await writeFile(join(worktree, MOCKS, 'old.html'), 'edited');
    await writeFile(join(worktree, MOCKS, 'new.html'), 'new');
    const head = await git(worktree, 'rev-parse', 'HEAD');
    expect(await publish(worktree)).toEqual({
      ok: true, sha: head, paths: [], ignored: [`${MOCKS}/new.html`, `${MOCKS}/old.html`], specPresent: false,
    });
  });

  test('without a set a mock-shaped file keeps the code-change commit subject in full mode', async () => {
    const worktree = await repo();
    await fill(worktree, 1, () => `${MOCKS}/new.html`);
    expect(await publish(worktree, { mode: 'full' })).toMatchObject({ ok: true, paths: [`${MOCKS}/new.html`] });
    expect(await git(worktree, 'log', '-1', '--format=%s')).toStartWith('feat(f):');
  });

  test.each(['read', 'full'] as const)('a mocks directory replaced by a symlink publishes the rest in %s mode', async (mode) => {
    const worktree = await repo({ [`${MOCKS}/inbox.html`]: 'i', 'elsewhere/inbox.html': 'other' });
    await rm(join(worktree, MOCKS), { recursive: true });
    await symlink(join(worktree, 'elsewhere'), join(worktree, MOCKS));
    await fill(worktree, 1, () => 'docs/a.md');
    const result = await publish(worktree, { bodies: { inbox: 'new' }, mode });
    expect(result).toMatchObject({ ok: true, paths: ['docs/a.md'], mockSetSha256: SET_SHA, mockSkip: 'unsafe_path' });
    expect(result.ok && result.ignored).toContain(`${MOCKS}/inbox.html`);
    expect(await git(worktree, 'show', `HEAD:${MOCKS}/inbox.html`)).toBe('i');
  });

  test.each(['read', 'full'] as const)('a failed fetch commits none of the dirty files in the directory in %s mode', async (mode) => {
    const worktree = await repo({ [`${MOCKS}/inbox.html`]: 'i' });
    await writeFile(join(worktree, MOCKS, 'inbox.html'), 'edited');
    await writeFile(join(worktree, MOCKS, 'new.html'), 'new');
    await writeFile(join(worktree, MOCKS, 'notes.md'), 'notes');
    await fill(worktree, 1, () => 'docs/a.md');
    const result = await publish(worktree, { bodies: { inbox: 'i' }, mode, fetch: async () => { throw new Error('gone'); } });
    expect(result).toMatchObject({
      ok: true, paths: ['docs/a.md'], ignored: [`${MOCKS}/inbox.html`, `${MOCKS}/new.html`, `${MOCKS}/notes.md`],
      mockSetSha256: SET_SHA, mockSkip: 'fetch_failed',
    });
  });

  test('a read-only mocks directory is write_failed and nothing under it is staged', async () => {
    const worktree = await repo({ [`${MOCKS}/inbox.html`]: 'i' });
    await writeFile(join(worktree, MOCKS, 'inbox.html'), 'edited');
    await fill(worktree, 1, () => 'docs/a.md');
    await chmod(join(worktree, MOCKS), 0o500);
    try {
      const result = await publish(worktree, { bodies: { inbox: 'new' } });
      expect(result).toMatchObject({ ok: true, paths: ['docs/a.md'], mockSetSha256: SET_SHA, mockSkip: 'write_failed' });
      expect(await git(worktree, 'show', `HEAD:${MOCKS}/inbox.html`)).toBe('i');
    } finally {
      await chmod(join(worktree, MOCKS), 0o700);
    }
  });

  test('a set whose changes do not fit the line beside the other paths writes nothing and publishes the rest', async () => {
    const worktree = await repo({ [`${MOCKS}/old.html`]: 'o' });
    await fill(worktree, 60, (index) => `src/${index}.ts`);
    const result = await publish(worktree, { bodies: bodiesFor(150), mode: 'full' });
    expect(result).toMatchObject({ ok: true, mockSetSha256: SET_SHA, mockSkip: 'too_many_paths' });
    expect(result.ok && result.paths).toHaveLength(60);
    expect(await readdir(join(worktree, MOCKS))).toEqual(['old.html']);
    expect(await readFile(join(worktree, MOCKS, 'old.html'), 'utf8')).toBe('o');
  });

  test('unchanged mocks are not counted: 200 of them and one changed file fit', async () => {
    const files = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`${MOCKS}/${slugOf(index)}.html`, 'x']));
    const worktree = await repo(files);
    await fill(worktree, 1, () => 'docs/a.md');
    const result = await publish(worktree, { bodies: bodiesFor(200) });
    expect(result).toMatchObject({ ok: true, paths: ['docs/a.md'], mockSetSha256: SET_SHA });
    expect(result).not.toHaveProperty('mockSkip');
  });

  test('untracked mocks the sync removes are not counted against the limit', async () => {
    const worktree = await repo();
    await fill(worktree, 150, (index) => `${MOCKS}/left-${index}.html`);
    const result = await publish(worktree, { bodies: bodiesFor(100) });
    expect(result).toMatchObject({ ok: true, mockSetSha256: SET_SHA });
    expect(result).not.toHaveProperty('mockSkip');
    expect(result.ok && result.paths).toHaveLength(100);
  });

  test('excluded mock files that would overflow the ignored list do not fail the publish', async () => {
    const worktree = await repo();
    await fill(worktree, 201, (index) => `${MOCKS}/left-${index}.html`);
    await fill(worktree, 1, () => 'docs/a.md');
    const result = await publish(worktree, { bodies: { inbox: 'i' }, fetch: async () => { throw new Error('gone'); } });
    expect(result).toMatchObject({ ok: true, paths: ['docs/a.md'], ignored: [], mockSkip: 'fetch_failed' });
  });

  test('a publish that does not fit without the mocks fails as before', async () => {
    const worktree = await repo();
    await fill(worktree, 201, (index) => `src/${index}.ts`);
    expect(await publish(worktree, { bodies: { inbox: 'i' }, mode: 'full' })).toMatchObject({ ok: false, reason: 'git_error' });
    expect(await readdir(worktree)).not.toContain('.nax');
  });

  test('branch_moved after the sync has no mock fields, and the next publish picks the files up', async () => {
    const worktree = await repo();
    await git(worktree, 'commit', '-q', '--allow-empty', '-m', 'elsewhere');
    await git(worktree, 'branch', 'feat/f');
    await git(worktree, 'checkout', '-q', '--detach', 'HEAD~1');
    expect(await publish(worktree, { bodies: { inbox: 'i' } })).toEqual({ ok: false, reason: 'branch_moved' });
    expect(await readFile(join(worktree, MOCKS, 'inbox.html'), 'utf8')).toBe('i');
    await git(worktree, 'branch', '-D', 'feat/f');
    expect(await publish(worktree, { bodies: { inbox: 'i' } })).toMatchObject({ ok: true, paths: [`${MOCKS}/inbox.html`], mockSetSha256: SET_SHA });
  });

  test('git_error after the sync has no mock fields', async () => {
    const worktree = await repo();
    const real = createGit();
    const failing: Git = {
      run: (args, options) => real.run(args, options),
      ok: (args, options) => args.includes('commit') ? Promise.reject(new Error('no commit')) : real.ok(args, options),
    };
    const result = await publish(worktree, { bodies: { inbox: 'i' }, git: failing });
    expect(result).toEqual({ ok: false, reason: 'git_error', detail: 'no commit' });
  });
});
