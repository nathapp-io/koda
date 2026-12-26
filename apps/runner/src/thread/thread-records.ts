import { mkdir, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { errorMessage } from '../errors';
import type { Logger } from '../logger';
import { assertSegment } from '../paths/safe-segment';
import { RepoMutex } from '../supervisor/repo-mutex';
import {
  META_FILE, TRANSCRIPT_DIR, isThreadRecordName, threadDirFor, threadRecordDir, threadRecordsRoot, threadsRoot,
} from './thread-paths';
import { NODE_FS, moveName, statOrNull, type RecordFs } from './thread-record-fs';
import { UNIT_NAMES, carryExposure, inConflict, lastWritten } from './thread-record-units';

export type { RecordFs };

/** Why a thread whose record is still where an older layout kept it, and cannot be moved, does not run. */
export const THREAD_RECORDS_REASON = 'thread records could not be moved';

export class ThreadRecordsError extends Error {
  constructor(cause: unknown) {
    super(THREAD_RECORDS_REASON, { cause });
    this.name = 'ThreadRecordsError';
  }
}

/** A record is read and written where it is named: a link there, or at a folder of it, would send that elsewhere. */
async function refuseLinks(paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    if ((await statOrNull(path))?.isSymbolicLink()) throw new Error(`a link is in the way: ${path}`);
  }
}

/** A linked `threads` folder whose volume is away holds records that cannot be seen. */
async function refuseMissingTarget(threads: string): Promise<void> {
  if ((await statOrNull(threads))?.isSymbolicLink()) await stat(threads);
}

/** The record names a thread folder holds. */
async function recordNames(dir: string): Promise<string[]> {
  const found = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  return found.filter(isThreadRecordName);
}

/** The names `other` lacks go first, so a run cut short still finds both records and decides the same way. */
async function unitNamesBy(dir: string, other: string): Promise<string[]> {
  const held = await Promise.all(UNIT_NAMES.map(async (name) => ({
    name, here: (await statOrNull(join(dir, name))) !== null, there: (await statOrNull(join(other, name))) !== null,
  })));
  return held.filter((entry) => entry.here).sort((a, b) => Number(a.there) - Number(b.there)).map((entry) => entry.name);
}

/**
 * Sets the older of two records aside, after the newer one carries the older one's web-reading mark. The one in the
 * record folder stays when both were written at the same time.
 */
async function setOlderAside(fs: RecordFs, from: string, to: string): Promise<void> {
  if ((await lastWritten(from)) > (await lastWritten(to))) {
    await carryExposure(fs, from, to);
    for (const name of await unitNamesBy(to, from)) await moveName(fs, join(to, name), join(to, name), true);
    return;
  }
  await carryExposure(fs, to, from);
  for (const name of await unitNamesBy(from, to)) await moveName(fs, join(from, name), join(to, name), true);
}

async function moveRecord(homeDir: string, threadId: string, fs: RecordFs): Promise<void> {
  const from = threadDirFor(homeDir, threadId);
  const to = threadRecordDir(homeDir, threadId);
  await refuseLinks([
    threadRecordsRoot(homeDir), to,
    ...[to, from].flatMap((dir) => [join(dir, TRANSCRIPT_DIR), join(dir, META_FILE)]),
  ]);
  await refuseMissingTarget(threadsRoot(homeDir));
  if ((await recordNames(from)).length === 0) return;
  await mkdir(to, { recursive: true, mode: 0o700 });
  if (await inConflict(from, to)) await setOlderAside(fs, from, to);
  for (const name of await recordNames(from)) await moveName(fs, join(from, name), join(to, name));
}

/** One move of a thread's record at a time, per home and thread. */
const moves = new RepoMutex();

/**
 * Moves the transcript and `thread.json` an older layout kept inside a thread folder to that thread's record folder.
 * Called before anything reads or writes the record; with nothing to move it only looks. Of two records the newer is
 * the thread's and the other is set beside it. Throws `ThreadRecordsError` when the record cannot be moved.
 */
export async function moveThreadRecord(homeDir: string, threadId: string, fs: RecordFs = NODE_FS): Promise<void> {
  const release = await moves.acquire(`${resolve(homeDir)}\u0000${assertSegment('threadId', threadId)}`);
  try {
    await moveRecord(homeDir, threadId, fs);
  } catch (error) {
    throw new ThreadRecordsError(error);
  } finally {
    release();
  }
}

/** The failure behind a `ThreadRecordsError`, for the runner's own log. */
export const recordsFailure = (error: unknown): string =>
  errorMessage(error instanceof ThreadRecordsError ? error.cause : error);

const isThreadId = (name: string): boolean => {
  try {
    assertSegment('threadId', name);
    return true;
  } catch {
    return false;
  }
};

/**
 * `moveThreadRecord` for every thread folder, at daemon start. A thread that cannot be moved is warned about and left
 * as it is; its next use tries again.
 */
export async function moveThreadRecords(homeDir: string, log: Pick<Logger, 'warn'>): Promise<void> {
  await mkdir(threadRecordsRoot(homeDir), { recursive: true, mode: 0o700 });
  await refuseMissingTarget(threadsRoot(homeDir)).catch((error: unknown) => {
    log.warn('thread records not moved: the threads folder is a link to nothing', { error: errorMessage(error) });
  });
  const entries = await readdir(threadsRoot(homeDir), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') log.warn('thread records not moved: the threads folder cannot be read', { error: errorMessage(error) });
    return [];
  });
  for (const entry of entries) {
    if (!entry.isDirectory() || !isThreadId(entry.name)) continue;
    try {
      await moveThreadRecord(homeDir, entry.name);
    } catch (error) {
      log.warn('thread record not moved; the thread does not run until it is', { threadId: entry.name, error: recordsFailure(error) });
    }
  }
}
