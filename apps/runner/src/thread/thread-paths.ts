import { join, resolve } from 'node:path';
import { assertSegment } from '../paths/safe-segment';

/** The folder of the runner home that holds one folder of checkouts and working folders per thread. */
export const THREADS_DIR = 'threads';
/** The folder of the runner home that holds every thread's record, which no sandboxed command may read. */
export const THREAD_RECORDS_DIR = 'thread-records';
export const TRANSCRIPT_DIR = 'transcript';
export const META_FILE = 'thread.json';

export const threadsRoot = (homeDir: string): string => join(resolve(homeDir), THREADS_DIR);
export const threadRecordsRoot = (homeDir: string): string => join(resolve(homeDir), THREAD_RECORDS_DIR);

/** A name that belongs to a thread's record: its transcript, `thread.json`, or a temporary copy of that. */
export const isThreadRecordName = (name: string): boolean =>
  name === TRANSCRIPT_DIR || name === META_FILE || (name.startsWith(`${META_FILE}.`) && name.endsWith('.tmp'));

/** What is left of a record name in a thread folder once its copy is in the record folder; it is removed. */
export const movedName = (name: string): string => `.${name}.moved`;

const MOVED = /^\.(.+)\.moved(\.old(-\d+)?)?$/;

/** Such a leftover, still there because it could not be removed. It holds what the record holds. */
export const isMovedRecordName = (name: string): boolean => isThreadRecordName(MOVED.exec(name)?.[1] ?? '');

/** What a thread's commands work in. */
export function threadDirFor(homeDir: string, threadId: string): string {
  return join(threadsRoot(homeDir), assertSegment('threadId', threadId));
}

/** What the runner keeps about a thread: its transcript and `thread.json`. */
export function threadRecordDir(homeDir: string, threadId: string): string {
  return join(threadRecordsRoot(homeDir), assertSegment('threadId', threadId));
}

export function threadWorktreeDir(homeDir: string, threadId: string): string {
  return join(threadDirFor(homeDir, threadId), 'wt');
}

/** A PROJECT thread's working directory: empty scratch space under the thread directory, removed with the thread. */
export function threadScratchDir(homeDir: string, threadId: string): string {
  return join(threadDirFor(homeDir, threadId), 'scratch');
}

/**
 * US-011: a PROJECT thread's session working directory. A subdirectory of the thread directory on purpose: the
 * session's worktrees sit under it, so the agent sees them as `worktrees/<owner>/<name>`.
 */
export function threadProjectDir(homeDir: string, threadId: string): string {
  return join(threadDirFor(homeDir, threadId), 'project');
}

/** Every PROJECT worktree of a thread: the only directory a worktree of `thread.json` may sit under. */
export function threadProjectWorktreesDir(homeDir: string, threadId: string): string {
  return join(threadProjectDir(homeDir, threadId), 'worktrees');
}

/**
 * US-011: a PROJECT thread's worktree for one repository. Both segments come from an ASSIGN, so both are checked:
 * no owner or repository name can leave the thread's own worktrees directory.
 */
export function threadProjectWorktreeDir(homeDir: string, threadId: string, owner: string, name: string): string {
  return join(threadProjectWorktreesDir(homeDir, threadId), assertSegment('owner', owner), assertSegment('repo name', name));
}

export function threadTranscriptDir(homeDir: string, threadId: string): string {
  return join(threadRecordDir(homeDir, threadId), TRANSCRIPT_DIR);
}

export function threadMetaPath(homeDir: string, threadId: string): string {
  return join(threadRecordDir(homeDir, threadId), META_FILE);
}

export function skillCacheDirFor(skillsRoot: string, sourceId: string, sha: string): string {
  return join(resolve(skillsRoot), assertSegment('sourceId', sourceId), assertSegment('sha', sha));
}
