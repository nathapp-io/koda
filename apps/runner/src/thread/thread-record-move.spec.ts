import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFileTranscriptStore } from '@nathapp/nax-agent';
import { makeTempDirs } from '../../test/helpers/tmp';
import { createMemoryLogger } from '../logger';
import { threadDirFor, threadMetaPath, threadRecordDir, threadTranscriptDir } from './thread-paths';
import { moveThreadRecord, moveThreadRecords, type RecordFs } from './thread-records';
import { prepareThreadWorktree, pruneArchivedThreads, readThreadMeta, updateThreadWorktrees, writeThreadMeta } from './thread-worktree';
import { pruneThreadWorktrees } from './thread-worktree-prune';
import { createThreadExposureStore, webExposurePathFor } from './web/exposure-store';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const REASON = 'thread records could not be moved';
const DOC = { savedAt: '2026-01-10T00:00:00.000Z', messages: [] };
const META = JSON.stringify({ repoDir: '/somewhere' });
const EXPOSURE = { exposedAt: null, seenUrls: ['https://example.test/a'], searches: 1 };
const now = (): Date => new Date('2026-02-01T00:00:00.000Z');
const NODE_FS: RecordFs = { rename, cp, rm, sync: async () => undefined };

/** A thread as an older layout left it: its record inside the thread folder. */
async function oldThread(home: string, threadId = 't1'): Promise<string> {
  const dir = threadDirFor(home, threadId);
  await mkdir(join(dir, 'wt'), { recursive: true });
  await writeFile(join(dir, 'thread.json'), META);
  await createFileTranscriptStore(join(dir, 'transcript')).save(threadId, DOC);
  await writeFile(join(dir, 'transcript', 'web-exposure.json'), JSON.stringify(EXPOSURE));
  return dir;
}

/** A file where the thread's record folder goes: no record of this thread can move until it is gone. */
async function block(home: string, threadId = 't1'): Promise<() => Promise<void>> {
  await mkdir(join(home, 'thread-records'), { recursive: true });
  await writeFile(threadRecordDir(home, threadId), 'in the way');
  return () => rm(threadRecordDir(home, threadId));
}

async function expectMoved(home: string): Promise<void> {
  expect(await readdir(threadDirFor(home, 't1'))).toEqual(['wt']);
  expect(await createFileTranscriptStore(threadTranscriptDir(home, 't1')).load('t1')).toEqual(DOC);
  expect(await readFile(threadMetaPath(home, 't1'), 'utf8')).toBe(META);
  expect(JSON.parse(await readFile(webExposurePathFor(home, 't1'), 'utf8'))).toEqual(EXPOSURE);
}

describe('a record that did not move at start', () => {
  test('is moved by the next use of the thread, with nothing set aside', async () => {
    const home = await tmp.make('later');
    await oldThread(home);
    const unblock = await block(home);
    await moveThreadRecords(home, createMemoryLogger());
    await unblock();
    expect(await readThreadMeta(home, 't1')).toEqual({ repoDir: '/somewhere' });
    await expectMoved(home);
    expect((await readdir(threadRecordDir(home, 't1'))).sort()).toEqual(['thread.json', 'transcript']);
  });

  test('keeps the exposure as stored', async () => {
    const home = await tmp.make('later-web');
    await oldThread(home);
    const unblock = await block(home);
    await moveThreadRecords(home, createMemoryLogger());
    await unblock();
    expect(await createThreadExposureStore(home, now, () => undefined).load('t1')).toEqual(EXPOSURE);
  });

  test('that still fails is neither read nor replaced', async () => {
    const home = await tmp.make('stuck');
    const dir = await oldThread(home);
    await block(home);
    await expect(readThreadMeta(home, 't1')).rejects.toThrow(REASON);
    await expect(writeThreadMeta(home, 't1', { repoDir: '/other' })).rejects.toThrow(REASON);
    await expect(updateThreadWorktrees(home, 't1', () => [])).rejects.toThrow(REASON);
    expect(await readFile(join(dir, 'thread.json'), 'utf8')).toBe(META);
    expect(await readFile(threadRecordDir(home, 't1'), 'utf8')).toBe('in the way');
  });

  test('that still fails restores as exposed and saves no exposure', async () => {
    const home = await tmp.make('stuck-web');
    await oldThread(home);
    await block(home);
    const warnings: string[] = [];
    const store = createThreadExposureStore(home, now, (message) => warnings.push(message));
    expect(await store.load('t1')).toEqual({ exposedAt: now().toISOString(), seenUrls: [], searches: 0 });
    const persistence = store.persist('t1', {
      onChange: (listener: (snapshot: unknown) => void) => { listener(EXPOSURE); return () => undefined; },
    } as never);
    await persistence.stop();
    expect(warnings.length).toBeGreaterThan(0);
    expect(await readFile(threadRecordDir(home, 't1'), 'utf8')).toBe('in the way');
  });

  test('that still fails is skipped by the prune with one warning, and the others are pruned', async () => {
    const home = await tmp.make('stuck-prune');
    const dir = await oldThread(home);
    await oldThread(home, 't2');
    await block(home);
    const log = createMemoryLogger();
    await pruneArchivedThreads({
      homeDir: home, workspaceRoot: join(home, 'workspace'), threadIds: ['t1', 't2'], activeThreadIds: [], log,
    });
    expect((await readdir(dir)).sort()).toEqual(['thread.json', 'transcript', 'wt']);
    expect(existsSync(threadDirFor(home, 't2'))).toBe(false);
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toMatchObject({ level: 'warn', fields: { threadId: 't1' } });
  });
});

describe('the worktree paths and a record that cannot be moved', () => {
  const git = { run: async () => { throw new Error('git ran'); }, ok: async () => { throw new Error('git ran'); } };
  const mutex = { acquire: async () => () => undefined, isLocked: () => false };

  test('preparing a worktree refuses with the reason, before git runs', async () => {
    const home = await tmp.make('stuck-prepare');
    await oldThread(home);
    await block(home);
    const result = await prepareThreadWorktree({
      git, mutex, repoKey: 'acme/app', repoDir: join(home, 'workspace', 'app'), cloneUrl: 'https://example.test/acme/app.git',
      identity: { owner: 'acme', repo: 'app' }, homeDir: home, threadId: 't1', baseRef: 'main', feature: 'f',
    });
    expect(result).toEqual({ ok: false, reason: REASON });
  });

  test('the worktree prune warns once, skips the thread and goes on', async () => {
    const home = await tmp.make('stuck-worktrees');
    await mkdir(threadRecordDir(home, 't1'), { recursive: true });
    await mkdir(threadDirFor(home, 't1'), { recursive: true });
    await symlink(await tmp.make('elsewhere'), join(threadDirFor(home, 't1'), 'transcript'));
    const log = createMemoryLogger();
    const result = await pruneThreadWorktrees({
      git, homeDir: home, workspaceRoot: join(home, 'workspace'), mutex, doneWorktrees: [], archivedThreadIds: [],
      currentActiveThreadIds: () => new Set(), idleTtlMs: 1, nowMs: 2, log,
    });
    expect(result.removed).toEqual([]);
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toMatchObject({ level: 'warn', fields: { threadId: 't1' } });
  });
});

/** `threads` on another volume than the records: a rename out of it answers EXDEV. */
const otherVolume = (home: string): RecordFs => ({
  ...NODE_FS,
  rename: async (from, to) => {
    const threads = join(home, 'threads');
    if (String(from).startsWith(threads) && !String(to).startsWith(threads)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    return rename(from, to);
  },
});

const crashed = (): never => { throw new Error('crash'); };

describe('a threads folder on another volume', () => {
  test('is copied into place and then removed, with the modes kept', async () => {
    const home = await tmp.make('volume');
    const dir = await oldThread(home);
    const mode = (await stat(join(dir, 'transcript'))).mode & 0o777;
    await moveThreadRecord(home, 't1', otherVolume(home));
    await expectMoved(home);
    expect((await stat(threadTranscriptDir(home, 't1'))).mode & 0o777).toBe(mode);
    expect((await readdir(threadRecordDir(home, 't1'))).sort()).toEqual(['thread.json', 'transcript']);
  });

  const crashes: ReadonlyArray<readonly [string, (home: string) => RecordFs]> = [
    ['before the copy', (home) => ({ ...otherVolume(home), cp: async () => crashed() })],
    ['in the middle of the copy', (home) => ({
      ...otherVolume(home),
      cp: async (_from, to) => { await mkdir(to, { recursive: true }); await writeFile(join(String(to), 'half'), 'x'); crashed(); },
    })],
    ['after the copy', (home) => ({
      ...otherVolume(home),
      rename: async (from, to) => (String(from).endsWith('.moving') ? crashed() : otherVolume(home).rename(from, to)),
    })],
    ['after the copy is in place', (home) => ({
      ...otherVolume(home),
      rename: async (from, to) => (String(to).endsWith('.moved') ? crashed() : otherVolume(home).rename(from, to)),
    })],
  ];

  test.each(crashes)('a crash %s loses nothing and the next call finishes', async (_step, failing) => {
    const home = await tmp.make('crash');
    await oldThread(home);
    await expect(moveThreadRecord(home, 't1', failing(home))).rejects.toThrow(REASON);
    await moveThreadRecord(home, 't1', otherVolume(home));
    await moveThreadRecord(home, 't1', otherVolume(home));
    await expectMoved(home);
    expect((await readdir(threadRecordDir(home, 't1'))).filter((name) => name.endsWith('.moving'))).toEqual([]);
  });
});

describe('a link where a record or its folder goes', () => {
  const links: ReadonlyArray<readonly [string, (home: string) => string]> = [
    ['thread-records', (home) => join(home, 'thread-records')],
    ['the record folder', (home) => threadRecordDir(home, 't1')],
    ['the moved transcript', (home) => threadTranscriptDir(home, 't1')],
    ['the moved thread.json', (home) => threadMetaPath(home, 't1')],
    ['the transcript to move', (home) => join(threadDirFor(home, 't1'), 'transcript')],
    ['the thread.json to move', (home) => join(threadDirFor(home, 't1'), 'thread.json')],
  ];

  test.each(links)('at %s counts as a failed move', async (_name, at) => {
    const home = await tmp.make('link');
    await mkdir(threadDirFor(home, 't1'), { recursive: true });
    await writeFile(join(threadDirFor(home, 't1'), 'thread.json.1.x.tmp'), META);
    const elsewhere = await tmp.make('link-to');
    const path = at(home);
    await mkdir(join(path, '..'), { recursive: true });
    await symlink(elsewhere, path);
    await expect(moveThreadRecord(home, 't1')).rejects.toThrow(REASON);
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(await readdir(elsewhere)).toEqual([]);
  });

  test('a linked threads folder is allowed', async () => {
    const home = await tmp.make('link-threads');
    const volume = await tmp.make('link-volume');
    await symlink(volume, join(home, 'threads'));
    await oldThread(home);
    await moveThreadRecord(home, 't1');
    await expectMoved(home);
  });
});

describe('two calls for one thread', () => {
  test('at the same time do not disturb each other', async () => {
    const home = await tmp.make('both');
    await oldThread(home);
    await Promise.all([1, 2, 3].map(() => moveThreadRecord(home, 't1', otherVolume(home))));
    await expectMoved(home);
    expect((await readdir(threadRecordDir(home, 't1'))).sort()).toEqual(['thread.json', 'transcript']);
  });
});
