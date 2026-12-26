import { afterAll, describe, expect, test } from 'bun:test';
import { cp, mkdir, open, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { createMemoryLogger } from '../logger';
import { runnerPrivatePaths } from '../executor/private-paths';
import { threadDirFor, threadRecordDir } from './thread-paths';
import { moveThreadRecord, moveThreadRecords, type RecordFs } from './thread-records';
import { createThreadExposureStore } from './web/exposure-store';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const REASON = 'thread records could not be moved';
const OLD = new Date('2026-01-01T00:00:00.000Z');
const NEW = new Date('2026-01-02T00:00:00.000Z');
const now = (): Date => new Date('2026-02-01T00:00:00.000Z');
const UNEXPOSED = JSON.stringify({ exposedAt: null, seenUrls: ['https://example.test/mine'], searches: 1 });
const EXPOSED = JSON.stringify({ exposedAt: OLD.toISOString(), seenUrls: ['https://example.test/theirs'], searches: 3 });

interface Unit {
  readonly at: Date;
  readonly turns?: string;
  readonly meta?: string;
  readonly web?: string;
}

/** A record in `dir`, every file of it last written at `at`. */
async function write(dir: string, unit: Unit): Promise<void> {
  const files: ReadonlyArray<readonly [string, string | undefined]> = [
    ['transcript/turns.json', unit.turns], ['thread.json', unit.meta], ['transcript/web-exposure.json', unit.web],
  ];
  for (const [name, text] of files) {
    if (text === undefined) continue;
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), text);
    await utimes(join(dir, name), unit.at, unit.at);
  }
}

const text = (path: string): Promise<string | null> => readFile(path, 'utf8').catch(() => null);

/** `old`: still inside the thread folder. `kept`: in the record folder. */
async function world(old: Unit, kept: Unit) {
  const home = await tmp.make('newest');
  const from = threadDirFor(home, 't1');
  const to = threadRecordDir(home, 't1');
  await write(from, old);
  await write(to, kept);
  const active = async () => ({ turns: await text(join(to, 'transcript', 'turns.json')), meta: await text(join(to, 'thread.json')) });
  const load = () => createThreadExposureStore(home, now, () => undefined).load('t1');
  return { home, from, to, active, load };
}

describe('two records of one thread', () => {
  test('the newer one in the thread folder becomes active, and the other is set aside whole', async () => {
    const w = await world({ at: NEW, turns: 'later', meta: 'later-meta' }, { at: OLD, turns: 'first', meta: 'first-meta' });
    await moveThreadRecord(w.home, 't1');
    expect(await w.active()).toEqual({ turns: 'later', meta: 'later-meta' });
    expect(await text(join(w.to, 'transcript.old', 'turns.json'))).toBe('first');
    expect(await text(join(w.to, 'thread.json.old'))).toBe('first-meta');
    expect(await readdir(w.from)).toEqual([]);
  });

  test('the newer one in the record folder stays, and the other is set aside whole', async () => {
    const w = await world({ at: OLD, turns: 'first', meta: 'first-meta' }, { at: NEW, turns: 'later', meta: 'later-meta' });
    await moveThreadRecord(w.home, 't1');
    expect(await w.active()).toEqual({ turns: 'later', meta: 'later-meta' });
    expect(await text(join(w.to, 'transcript.old', 'turns.json'))).toBe('first');
    expect(await text(join(w.to, 'thread.json.old'))).toBe('first-meta');
    expect(await readdir(w.from)).toEqual([]);
  });

  test('a unit is not mixed: a name the newer one lacks is set aside with the older one', async () => {
    const newerOld = await world({ at: NEW, meta: 'later-meta' }, { at: OLD, turns: 'first', meta: 'first-meta' });
    await moveThreadRecord(newerOld.home, 't1');
    expect(await newerOld.active()).toEqual({ turns: null, meta: 'later-meta' });
    const newerKept = await world({ at: OLD, turns: 'first', meta: 'first-meta' }, { at: NEW, meta: 'later-meta' });
    await moveThreadRecord(newerKept.home, 't1');
    expect(await newerKept.active()).toEqual({ turns: null, meta: 'later-meta' });
    expect(await text(join(newerKept.to, 'transcript.old', 'turns.json'))).toBe('first');
  });

  test.each([
    ['the older unit in the record folder', { at: NEW, turns: 'b', web: UNEXPOSED }, { at: OLD, turns: 'a', web: EXPOSED }],
    ['the older unit in the thread folder', { at: OLD, turns: 'a', web: EXPOSED }, { at: NEW, turns: 'b', web: UNEXPOSED }],
    ['the older one, with no mark on the newer', { at: OLD, turns: 'a', web: EXPOSED }, { at: NEW, turns: 'b' }],
    ['a mark that cannot be read', { at: OLD, turns: 'a', web: '{' }, { at: NEW, turns: 'b', web: UNEXPOSED }],
  ] as const)('stays exposed when %s is exposed', async (_name, old, kept) => {
    const w = await world(old, kept);
    expect((await w.load())?.exposedAt).not.toBeNull();
    expect((await w.load())?.exposedAt).toBeDefined();
    expect((await w.active()).turns).toBe('b');
  });

  test('keeps the newer unit\'s own links and vouches for nothing', async () => {
    const trusted = JSON.stringify({ exposedAt: OLD.toISOString(), seenUrls: [], searches: 0, reads: [], readCount: 2, trustedThrough: 2, sandboxEscapeAllowed: true });
    const w = await world({ at: OLD, turns: 'a', web: trusted }, { at: NEW, turns: 'b', web: UNEXPOSED });
    expect(await w.load()).toEqual({ exposedAt: OLD.toISOString(), seenUrls: ['https://example.test/mine'], searches: 1 });
  });

  test('two records without a mark stay unexposed', async () => {
    const w = await world({ at: OLD, turns: 'a' }, { at: NEW, turns: 'b', web: UNEXPOSED });
    expect((await w.load())?.exposedAt).toBeNull();
  });
});

const nodeSync = async (path: string): Promise<void> => {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
};
const exdev = (): never => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); };

/** `threads` on another volume than the records: a rename out of it answers EXDEV, one within it works. */
function otherVolume(home: string, events: string[] = []): RecordFs {
  const threads = join(home, 'threads');
  const short = (path: string): string => path.slice(home.length + 1);
  return {
    rename: async (from, to) => {
      if (String(from).startsWith(threads) && !String(to).startsWith(threads)) exdev();
      events.push(`rename ${short(String(from))} ${short(String(to))}`);
      await rename(from, to);
    },
    cp,
    rm: async (path, options) => {
      events.push(`rm ${short(String(path))}`);
      await rm(path, options);
    },
    sync: async (path) => {
      events.push(`sync ${short(String(path))}`);
      await nodeSync(String(path));
    },
  };
}

async function lone(unit: Unit) {
  const home = await tmp.make('disk');
  const from = threadDirFor(home, 't1');
  await write(from, unit);
  return { home, from, to: threadRecordDir(home, 't1') };
}

describe('a move to another volume', () => {
  test('is on disk before the copy takes its place, and in the record folder before the source goes', async () => {
    const w = await lone({ at: OLD, turns: 'a' });
    const events: string[] = [];
    await moveThreadRecord(w.home, 't1', otherVolume(w.home, events));
    const staging = 'thread-records/t1/.transcript.moving';
    const at = (event: string): number => events.indexOf(event);
    expect(at(`sync ${staging}/turns.json`)).toBeGreaterThanOrEqual(0);
    expect(at(`sync ${staging}`)).toBeGreaterThan(at(`sync ${staging}/turns.json`));
    const placed = at(`rename ${staging} thread-records/t1/transcript`);
    expect(placed).toBeGreaterThan(at(`sync ${staging}`));
    const flushed = events.indexOf('sync thread-records/t1', placed);
    expect(flushed).toBeGreaterThan(placed);
    expect(at('rename threads/t1/transcript threads/t1/.transcript.moved')).toBeGreaterThan(flushed);
  });

  test('leaves no staging folder after a failed copy', async () => {
    const w = await lone({ at: OLD, turns: 'a' });
    const failing: RecordFs = {
      ...otherVolume(w.home),
      cp: async (_from, to) => { await mkdir(to, { recursive: true }); throw new Error('disk full'); },
    };
    await expect(moveThreadRecord(w.home, 't1', failing)).rejects.toThrow(REASON);
    expect(await readdir(w.to)).toEqual([]);
  });

  test('does not copy again what cannot be removed, and keeps what is left private', async () => {
    const w = await lone({ at: OLD, turns: 'a', meta: 'm' });
    const stuck: RecordFs = {
      ...otherVolume(w.home),
      rm: async (path, options) => {
        if (basename(String(path)).endsWith('.moved')) throw new Error('read-only');
        await rm(path, options);
      },
    };
    for (let call = 0; call < 3; call += 1) await moveThreadRecord(w.home, 't1', stuck);
    expect((await readdir(w.to)).sort()).toEqual(['thread.json', 'transcript']);
    expect((await readdir(w.from)).sort()).toEqual(['.thread.json.moved', '.transcript.moved']);
    const socketDir = join(w.home, '..', `${basename(w.home)}-s`);
    const paths = await runnerPrivatePaths({ homeDir: w.home, socketDir, naxHome: join(w.home, 'nax'), neighbourDefaults: { socketDir, naxHome: join(w.home, 'nax') }, workspaceRoot: join(w.home, 'workspace'), warn: () => undefined });
    for (const name of ['.thread.json.moved', '.transcript.moved']) expect(paths.some((path) => path.endsWith(`/threads/t1/${name}`))).toBe(true);
  });

  test('does not copy again when the source cannot even be renamed', async () => {
    const w = await lone({ at: OLD, turns: 'a' });
    let copies = 0;
    const held = otherVolume(w.home);
    const stuck: RecordFs = {
      ...held,
      cp: async (from, to, options) => { copies += 1; await cp(from, to, options); },
      rename: async (from, to) => {
        if (String(to).endsWith('.moved')) throw new Error('read-only');
        await held.rename(from, to);
      },
    };
    for (let call = 0; call < 3; call += 1) await expect(moveThreadRecord(w.home, 't1', stuck)).rejects.toThrow(REASON);
    expect(copies).toBe(1);
    expect(await readdir(w.to)).toEqual(['transcript']);
  });

  test('sets the newer and the older record apart across volumes too', async () => {
    const w = await world({ at: NEW, turns: 'later', meta: 'same' }, { at: OLD, turns: 'first', meta: 'same' });
    await moveThreadRecord(w.home, 't1', otherVolume(w.home));
    expect(await w.active()).toEqual({ turns: 'later', meta: 'same' });
    expect(await text(join(w.to, 'transcript.old', 'turns.json'))).toBe('first');
  });
});

describe('a threads link whose target is missing', () => {
  test('is a failed move, and a warning at start', async () => {
    const home = await tmp.make('gone');
    await symlink(join(home, 'unmounted'), join(home, 'threads'));
    await expect(moveThreadRecord(home, 't1')).rejects.toThrow(REASON);
    const log = createMemoryLogger();
    await moveThreadRecords(home, log);
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toMatchObject({ level: 'warn' });
  });
});
