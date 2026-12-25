import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadMockRef, ThreadMockSet } from '@nathapp/fleet-protocol';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { syncThreadMocks, threadMockSource } from './thread-mock-sync';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const ref = (slug: string, body: string): ThreadMockRef =>
  ({ id: `id-${slug}`, slug, version: 1, sha256: sha(body), bytes: Buffer.byteLength(body) });
const setOf = (...refs: ThreadMockRef[]): ThreadMockSet => ({ sha256: 'a'.repeat(64), mocks: refs });
const fetcher = (bodies: Record<string, string>) => async (wanted: ThreadMockRef): Promise<Uint8Array> =>
  new TextEncoder().encode(bodies[wanted.slug] ?? '');

const FEATURE = 'f';
const MOCKS = `.nax/features/${FEATURE}/mocks`;

/** Every entry under `dir` with its kind and content, so "nothing changed" is checked byte for byte. */
async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (path: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(path)).sort()) {
      const full = join(path, name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) out.push(`${prefix}${name} -> ${await readlink(full)}`);
      else if (info.isDirectory()) {
        out.push(`${prefix}${name}/`);
        await walk(full, `${prefix}${name}/`);
      } else out.push(`${prefix}${name}=${await readFile(full, 'base64')}`);
    }
  };
  await walk(dir, '');
  return out;
}

async function worktreeWith(files: Record<string, string> = {}): Promise<string> {
  const root = await tmp.make('mock-sync');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const run = (worktree: string, set: ThreadMockSet, fetch = fetcher({}), feature = FEATURE) =>
  syncThreadMocks({ worktree, feature, set, fetch });

describe('syncThreadMocks', () => {
  test('writes exactly the set, creating the directory', async () => {
    const worktree = await worktreeWith();
    const bodies = { inbox: '<p>inbox</p>', 'inbox-row-2': '<p>row</p>' };
    const result = await run(worktree, setOf(ref('inbox', bodies.inbox), ref('inbox-row-2', bodies['inbox-row-2'])), fetcher(bodies));
    expect(result).toEqual({ ok: true, paths: [`${MOCKS}/inbox.html`, `${MOCKS}/inbox-row-2.html`] });
    expect((await readdir(join(worktree, MOCKS))).sort()).toEqual(['inbox-row-2.html', 'inbox.html']);
    expect(await readFile(join(worktree, MOCKS, 'inbox.html'), 'utf8')).toBe(bodies.inbox);
  });

  test('rewrites a changed file, removes a stale mock and leaves other entries alone', async () => {
    const worktree = await worktreeWith({
      [`${MOCKS}/inbox.html`]: 'old bytes', [`${MOCKS}/old.html`]: 'stale', [`${MOCKS}/notes.md`]: 'notes',
      [`${MOCKS}/Upper.html`]: 'not a slug', [`${MOCKS}/sub/deep.html`]: 'deep',
    });
    const result = await run(worktree, setOf(ref('inbox', 'new bytes')), fetcher({ inbox: 'new bytes' }));
    expect(result.ok).toBe(true);
    expect((await readdir(join(worktree, MOCKS))).sort()).toEqual(['Upper.html', 'inbox.html', 'notes.md', 'sub']);
    expect(await readFile(join(worktree, MOCKS, 'inbox.html'), 'utf8')).toBe('new bytes');
    expect(await readFile(join(worktree, MOCKS, 'sub/deep.html'), 'utf8')).toBe('deep');
  });

  test('an empty set removes the mocks, and does nothing when there is no directory', async () => {
    const worktree = await worktreeWith({ [`${MOCKS}/old.html`]: 'stale' });
    expect(await run(worktree, setOf())).toEqual({ ok: true, paths: [] });
    expect(await readdir(join(worktree, MOCKS))).toEqual([]);
    const bare = await worktreeWith({ 'README.md': 'x' });
    expect(await run(bare, setOf())).toEqual({ ok: true, paths: [] });
    expect(await snapshot(bare)).toEqual([`README.md=${Buffer.from('x').toString('base64')}`]);
  });

  const good = setOf(ref('inbox', 'new'), ref('second', 'two'));
  const bodies = { inbox: 'new', second: 'two' };

  async function refuses(
    worktree: string, set: ThreadMockSet, fetch: (wanted: ThreadMockRef) => Promise<Uint8Array>, reason: string, feature = FEATURE,
  ): Promise<void> {
    const before = await snapshot(worktree);
    expect(await run(worktree, set, fetch, feature)).toEqual({ ok: false, reason: reason as never });
    expect(await snapshot(worktree)).toEqual(before);
  }

  test('refuses a mocks directory that is a symlink', async () => {
    const worktree = await worktreeWith({ 'elsewhere/keep.html': 'keep' });
    await mkdir(join(worktree, `.nax/features/${FEATURE}`), { recursive: true });
    await symlink(join(worktree, 'elsewhere'), join(worktree, MOCKS));
    await refuses(worktree, good, fetcher(bodies), 'unsafe_path');
  });

  test.each(['.nax', '.nax/features', `.nax/features/${FEATURE}`, MOCKS])('refuses when %s is a file', async (path) => {
    await refuses(await worktreeWith({ [path]: 'a file' }), good, fetcher(bodies), 'unsafe_path');
  });

  test('refuses a target that is a symlink or a directory', async () => {
    const linked = await worktreeWith({ 'outside.txt': 'out' });
    await mkdir(join(linked, MOCKS), { recursive: true });
    await symlink(join(linked, 'outside.txt'), join(linked, MOCKS, 'inbox.html'));
    await refuses(linked, good, fetcher(bodies), 'unsafe_path');
    await refuses(await worktreeWith({ [`${MOCKS}/second.html/x`]: 'x' }), good, fetcher(bodies), 'unsafe_path');
  });

  test.each(['../x', 'a/b', ''])('refuses the slug %j without fetching', async (slug) => {
    const worktree = await worktreeWith({ [`${MOCKS}/old.html`]: 'stale' });
    let fetched = 0;
    await refuses(worktree, setOf({ ...ref('x', 'body'), slug }), async () => { fetched += 1; return new Uint8Array(); }, 'unsafe_path');
    expect(fetched).toBe(0);
  });

  test.each(['..', 'a/b', '../x', ''])('refuses the unsafe feature %j', async (feature) => {
    await refuses(await worktreeWith({ 'README.md': 'x' }), good, fetcher(bodies), 'unsafe_path', feature);
  });

  test('refuses a checksum mismatch on a later mock and writes none', async () => {
    const worktree = await worktreeWith({ [`${MOCKS}/inbox.html`]: 'old', [`${MOCKS}/old.html`]: 'stale' });
    await refuses(worktree, good, fetcher({ inbox: 'new', second: 'tow' }), 'checksum_mismatch');
  });

  test('refuses a body longer than the ref says, even with the expected checksum', async () => {
    const worktree = await worktreeWith({ [`${MOCKS}/old.html`]: 'stale' });
    await refuses(worktree, setOf({ ...ref('inbox', 'long'), bytes: 3 }), fetcher({ inbox: 'long' }), 'checksum_mismatch');
  });

  test('refuses when a fetch throws, creating no directory', async () => {
    const worktree = await worktreeWith({ 'README.md': 'x' });
    await refuses(worktree, good, async (wanted) => {
      if (wanted.slug === 'second') throw new Error('409');
      return new TextEncoder().encode('new');
    }, 'fetch_failed');
  });

  test('an aborted signal fetches nothing', async () => {
    const worktree = await worktreeWith();
    const result = await syncThreadMocks({ worktree, feature: FEATURE, set: good, fetch: fetcher(bodies), signal: AbortSignal.abort() });
    expect(result).toEqual({ ok: false, reason: 'fetch_failed' });
  });

  test('a directory swapped for a symlink while fetching is refused', async () => {
    const worktree = await worktreeWith({ 'elsewhere/keep.html': 'keep' });
    await mkdir(join(worktree, `.nax/features/${FEATURE}`), { recursive: true });
    const result = await run(worktree, good, async (wanted) => {
      if (wanted.slug === 'inbox') await symlink(join(worktree, 'elsewhere'), join(worktree, MOCKS));
      return new TextEncoder().encode(bodies[wanted.slug as keyof typeof bodies]);
    });
    expect(result).toEqual({ ok: false, reason: 'unsafe_path' });
    expect(await readdir(join(worktree, 'elsewhere'))).toEqual(['keep.html']);
  });

  test('admit sees only what would change, and a refusal changes nothing', async () => {
    const worktree = await worktreeWith({ [`${MOCKS}/same.html`]: 'same', [`${MOCKS}/inbox.html`]: 'old', [`${MOCKS}/old.html`]: 'stale' });
    const before = await snapshot(worktree);
    const seen: unknown[] = [];
    const result = await syncThreadMocks({
      worktree, feature: FEATURE, set: setOf(ref('same', 'same'), ref('inbox', 'new'), ref('added', 'a')),
      fetch: fetcher({ same: 'same', inbox: 'new', added: 'a' }),
      admit: async (changes) => { seen.push(changes); return false; },
    });
    expect(result).toEqual({ ok: false, reason: 'too_many_paths' });
    expect(seen).toEqual([{ writes: [`${MOCKS}/inbox.html`, `${MOCKS}/added.html`], removals: [`${MOCKS}/old.html`], others: [], putBack: [] }]);
    expect(await snapshot(worktree)).toEqual(before);
  });

  test('a read-only directory is write_failed, for a write and for a removal', async () => {
    const worktree = await worktreeWith({ [`${MOCKS}/old.html`]: 'stale' });
    await chmod(join(worktree, MOCKS), 0o500);
    try {
      await refuses(worktree, good, fetcher(bodies), 'write_failed');
      await refuses(worktree, setOf(), fetcher({}), 'write_failed');
    } finally {
      await chmod(join(worktree, MOCKS), 0o700);
    }
  });

  test('a directory swapped for a symlink just before writing is refused and nothing is written through it', async () => {
    const worktree = await worktreeWith({ 'elsewhere/keep.html': 'keep', [`${MOCKS}/old.html`]: 'stale' });
    const result = await syncThreadMocks({
      worktree, feature: FEATURE, set: good, fetch: fetcher(bodies),
      admit: async () => {
        await rename(join(worktree, MOCKS), join(worktree, 'moved'));
        await symlink(join(worktree, 'elsewhere'), join(worktree, MOCKS));
        return true;
      },
    });
    expect(result).toEqual({ ok: false, reason: 'unsafe_path' });
    expect(await readdir(join(worktree, 'elsewhere'))).toEqual(['keep.html']);
    expect(await readdir(join(worktree, 'moved'))).toEqual(['old.html']);
  });

  test('removes its own leftover temporary files and nothing that only resembles one', async () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const own = `.inbox-row.html.${uuid}.tmp`;
    const others = [`.Inbox.html.${uuid}.tmp`, `inbox.html.${uuid}.tmp`, `.inbox.html.nope.tmp`, `.inbox.md.${uuid}.tmp`];
    const worktree = await worktreeWith(Object.fromEntries([own, ...others].map((name) => [`${MOCKS}/${name}`, 'x'])));
    await mkdir(join(worktree, MOCKS, `.dir.html.${uuid}.tmp`));
    expect((await run(worktree, setOf())).ok).toBe(true);
    expect((await readdir(join(worktree, MOCKS))).sort()).toEqual([...others, `.dir.html.${uuid}.tmp`].sort());
  });

  test('the signal reaches the transport', async () => {
    const signal = new AbortController().signal;
    const seen: unknown[] = [];
    const source = threadMockSource(good, { fetch: async (args) => { seen.push(args.signal); return new Uint8Array(); } }, { jobId: 'j', leaseEpoch: 1 }, signal);
    await source.fetch(good.mocks[0] as ThreadMockRef);
    expect(source.signal).toBe(signal);
    expect(seen).toEqual([signal]);
  });
});
