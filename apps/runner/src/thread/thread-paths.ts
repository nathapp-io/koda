import { join, resolve } from 'node:path';
import { assertSegment } from '../paths/safe-segment';

export function threadDirFor(homeDir: string, threadId: string): string {
  return join(resolve(homeDir), 'threads', assertSegment('threadId', threadId));
}

export function threadWorktreeDir(homeDir: string, threadId: string): string {
  return join(threadDirFor(homeDir, threadId), 'wt');
}

/** A PROJECT thread's working directory: empty scratch space under the thread directory, removed with the thread. */
export function threadScratchDir(homeDir: string, threadId: string): string {
  return join(threadDirFor(homeDir, threadId), 'scratch');
}

/**
 * US-011: a PROJECT thread's session working directory. A subdirectory of the thread directory on purpose:
 * `thread.json` and `transcript/` stay outside what an `ask` or `full` agent can write, and the session's worktrees
 * sit under it, so the agent sees them as `worktrees/<owner>/<name>`.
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
  return join(threadDirFor(homeDir, threadId), 'transcript');
}

export function threadMetaPath(homeDir: string, threadId: string): string {
  return join(threadDirFor(homeDir, threadId), 'thread.json');
}

export function skillCacheDirFor(skillsRoot: string, sourceId: string, sha: string): string {
  return join(resolve(skillsRoot), assertSegment('sourceId', sourceId), assertSegment('sha', sha));
}
