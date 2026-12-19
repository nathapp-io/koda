import { lstat, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { errorMessage } from '../errors';
import type { Git } from '../executor/git';
import type { Logger } from '../logger';
import { assertSegment } from '../paths/safe-segment';
import type { RepoMutex } from '../supervisor/repo-mutex';

export interface PruneAndGcClonesInput {
  readonly git: Pick<Git, 'run'>;
  readonly workspaceRoot: string;
  readonly mutex: Pick<RepoMutex, 'acquire' | 'isLocked'>;
  /** The clones a worktree was removed from in the pass that just ran: their stale registrations go now. */
  readonly clones: readonly string[];
  /** True when an active job holds the clone `owner/name`; the journal read is live, rechecked under the key. */
  readonly jobHoldsRepo: (repoKey: string) => boolean;
  readonly log: Pick<Logger, 'warn'>;
}

interface CloneDir {
  readonly key: string;
  readonly dir: string;
}

/**
 * The shared clones under the workspace root: `<workspaceRoot>/<owner>/<repo>` with a `.git` inside, where an
 * owner may be a GitLab group/subgroup path. Hidden directories (`.jobs`) are not owners and are skipped, as is
 * anything that does not have a valid segment name.
 */
async function findClones(workspaceRoot: string): Promise<CloneDir[]> {
  const root = resolve(workspaceRoot);
  const found: CloneDir[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      const parts = relative(root, path).split(sep);
      let valid = true;
      for (const part of parts) {
        try {
          assertSegment('clone path', part);
        } catch {
          valid = false;
          break;
        }
      }
      if (!valid) continue;
      const isClone = await lstat(join(path, '.git')).then(() => true, () => false);
      if (isClone && parts.length >= 2) found.push({ key: parts.join('/'), dir: path });
      else pending.push(path);
    }
  }
  return found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * US-008, design §6.8: after the removal phase, `git worktree prune` runs on every clone a worktree was removed
 * from, then `git gc --auto --quiet` on every shared clone under the workspace root whose key is neither held by
 * the mutex nor by an active job. A gc failure is a warning and the next clone still runs; an entry locked or
 * held by a job is skipped rather than waited for, and the job check is read again under the acquired key.
 */
export async function pruneAndGcClones(input: PruneAndGcClonesInput): Promise<void> {
  for (const clone of input.clones) {
    try {
      const result = await input.git.run(['worktree', 'prune'], { cwd: clone });
      if (result.code !== 0) input.log.warn('git worktree prune failed', { clone, exitCode: result.code });
    } catch (error) {
      input.log.warn('git worktree prune failed', { clone, error: errorMessage(error) });
    }
  }
  for (const clone of await findClones(input.workspaceRoot)) {
    if (input.mutex.isLocked(clone.key)) continue;
    if (input.jobHoldsRepo(clone.key)) continue;
    const release = await input.mutex.acquire(clone.key);
    try {
      // Read again under the key: a job assigned while the pass walked the workspace holds this clone now.
      if (input.jobHoldsRepo(clone.key)) continue;
      const result = await input.git.run(['gc', '--auto', '--quiet'], { cwd: clone.dir });
      if (result.code !== 0) input.log.warn('git gc failed', { repo: clone.key, exitCode: result.code });
    } catch (error) {
      input.log.warn('git gc failed', { repo: clone.key, error: errorMessage(error) });
    } finally {
      release();
    }
  }
}
