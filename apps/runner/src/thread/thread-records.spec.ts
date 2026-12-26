import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFileTranscriptStore } from '@nathapp/nax-agent';
import { makeTempDirs } from '../../test/helpers/tmp';
import { createMemoryLogger } from '../logger';
import { measureDiskUsage } from './runner-disk-usage';
import { threadDirFor, threadMetaPath, threadRecordDir, threadTranscriptDir } from './thread-paths';
import { moveThreadRecords } from './thread-records';
import { pruneArchivedThreads, readThreadMeta } from './thread-worktree';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const DOC = { savedAt: '2026-01-10T00:00:00.000Z', messages: [] };
const META = JSON.stringify({ worktrees: [] });

/** A thread as an older layout left it: its record inside the thread folder. */
async function oldThread(home: string, threadId: string): Promise<string> {
  const dir = threadDirFor(home, threadId);
  await mkdir(join(dir, 'wt'), { recursive: true });
  await writeFile(join(dir, 'thread.json'), META);
  await createFileTranscriptStore(join(dir, 'transcript')).save(threadId, DOC);
  return dir;
}

async function run(home: string) {
  const log = createMemoryLogger();
  await moveThreadRecords(home, log);
  return log;
}

describe('thread record paths', () => {
  test('the record lives outside the thread folder', () => {
    expect(threadRecordDir('/home/r', 't1')).toBe(join('/home/r', 'thread-records', 't1'));
    expect(threadMetaPath('/home/r', 't1')).toBe(join('/home/r', 'thread-records', 't1', 'thread.json'));
    expect(threadTranscriptDir('/home/r', 't1')).toBe(join('/home/r', 'thread-records', 't1', 'transcript'));
    expect(() => threadRecordDir('/home/r', '..')).toThrow();
  });
});

describe('moveThreadRecords', () => {
  test('moves the transcript and thread.json, leaves the working folders, and makes private folders', async () => {
    const home = await tmp.make('move');
    const dir = await oldThread(home, 't1');
    const log = await run(home);
    expect(await readdir(dir)).toEqual(['wt']);
    expect((await readdir(threadRecordDir(home, 't1'))).sort()).toEqual(['thread.json', 'transcript']);
    expect(await readThreadMeta(home, 't1')).toEqual({ worktrees: [] });
    for (const folder of [join(home, 'thread-records'), threadRecordDir(home, 't1')]) expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect(log.lines).toEqual([]);
  });

  test('a resumed thread finds its transcript after the move', async () => {
    const home = await tmp.make('move-resume');
    await oldThread(home, 't1');
    await run(home);
    expect(await createFileTranscriptStore(threadTranscriptDir(home, 't1')).load('t1')).toEqual(DOC);
  });

  test('makes the record root on a home without threads, and does nothing when run again', async () => {
    const home = await tmp.make('move-fresh');
    await run(home);
    expect((await stat(join(home, 'thread-records'))).isDirectory()).toBe(true);
    await oldThread(home, 't1');
    await run(home);
    await run(home);
    expect((await readdir(threadRecordDir(home, 't1'))).sort()).toEqual(['thread.json', 'transcript']);
  });

  test('finishes a move that stopped in the middle', async () => {
    const home = await tmp.make('move-half');
    const dir = await oldThread(home, 't1');
    await mkdir(threadRecordDir(home, 't1'), { recursive: true });
    await writeFile(threadMetaPath(home, 't1'), META);
    await run(home);
    expect(await readdir(dir)).toEqual(['wt']);
    expect((await readdir(threadRecordDir(home, 't1'))).sort()).toEqual(['thread.json', 'thread.json.old', 'transcript']);
  });

  test('keeps what the record folder holds and sets the old one beside it', async () => {
    const home = await tmp.make('move-target');
    const dir = await oldThread(home, 't1');
    await mkdir(threadRecordDir(home, 't1'), { recursive: true });
    await writeFile(threadMetaPath(home, 't1'), '{"kept":true}');
    await writeFile(`${threadMetaPath(home, 't1')}.old`, 'earlier');
    await run(home);
    expect(await readThreadMeta(home, 't1')).toEqual({ kept: true });
    expect(await readFile(`${threadMetaPath(home, 't1')}.old`, 'utf8')).toBe('earlier');
    expect(await readFile(`${threadMetaPath(home, 't1')}.old-1`, 'utf8')).toBe(META);
    expect(await readdir(dir)).toEqual(['wt']);
  });

  test('moves a leftover temporary copy of thread.json too', async () => {
    const home = await tmp.make('move-temp');
    await mkdir(threadDirFor(home, 't1'), { recursive: true });
    await writeFile(join(threadDirFor(home, 't1'), 'thread.json.1.x.tmp'), META);
    await run(home);
    expect(await readdir(threadDirFor(home, 't1'))).toEqual([]);
  });

  test('one thread that cannot be moved gives one warning and the others move', async () => {
    const home = await tmp.make('move-fail');
    const stuck = await oldThread(home, 'stuck');
    await oldThread(home, 't1');
    await mkdir(join(home, 'thread-records'));
    await writeFile(threadRecordDir(home, 'stuck'), 'a file where the folder goes');
    const log = await run(home);
    expect(existsSync(join(stuck, 'thread.json'))).toBe(true);
    expect(existsSync(threadMetaPath(home, 't1'))).toBe(true);
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toMatchObject({ level: 'warn', fields: { threadId: 'stuck' } });
  });

  test('leaves folders that are not thread ids alone', async () => {
    const home = await tmp.make('move-foreign');
    const dir = join(home, 'threads', 'not a thread');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'thread.json'), META);
    await run(home);
    expect(existsSync(join(dir, 'thread.json'))).toBe(true);
    expect(await readdir(join(home, 'thread-records'))).toEqual([]);
  });
});

describe('a thread folder and its record folder together', () => {
  const prune = (home: string, threadId: string) => pruneArchivedThreads({
    homeDir: home, workspaceRoot: join(home, 'workspace'), threadIds: [threadId], activeThreadIds: [], log: createMemoryLogger(),
  });

  test('removing a thread leaves neither folder', async () => {
    const home = await tmp.make('remove');
    await oldThread(home, 't1');
    await run(home);
    await prune(home, 't1');
    expect(existsSync(threadDirFor(home, 't1'))).toBe(false);
    expect(existsSync(threadRecordDir(home, 't1'))).toBe(false);
  });

  test('the disk usage of threads counts both', async () => {
    const home = await tmp.make('measure');
    await mkdir(threadDirFor(home, 't1'), { recursive: true });
    await mkdir(threadRecordDir(home, 't1'), { recursive: true });
    await writeFile(join(threadDirFor(home, 't1'), 'a'), 'x'.repeat(10));
    await writeFile(threadMetaPath(home, 't1'), 'x'.repeat(100));
    expect((await measureDiskUsage(home, join(home, 'workspace'))).threadsBytes).toBe(110);
  });
});
