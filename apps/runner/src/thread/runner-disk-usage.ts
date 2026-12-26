import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunnerDiskUsage } from '@nathapp/fleet-protocol';
import { systemNow, type Now } from '../time';
import { threadRecordsRoot, threadsRoot } from './thread-paths';

/** Lets the daemon's timers and sync run between directories of a large walk. */
const yieldToEventLoop = (): Promise<void> => new Promise<void>((resolve) => { setImmediate(resolve); });

/**
 * US-008: the sizes of the regular files under `root`, without following symbolic links. An entry or directory
 * the walk cannot read is skipped, so one unreadable thread directory never fails the measurement — the total is
 * simply the files this runner could see.
 */
async function directoryBytes(root: string, signal?: AbortSignal): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    await yieldToEventLoop();
    // #702 R-M1: a stopping runner abandons the walk; a partial total is never reported.
    signal?.throwIfAborted();
    const dir = pending.pop() as string;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      let info: Stats;
      try {
        info = await lstat(path);
      } catch {
        continue;
      }
      // A symlink's own size is not the target's, and its target is never walked.
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) pending.push(path);
      else if (info.isFile()) total += info.size;
    }
  }
  return total;
}

/**
 * US-008: one measurement of the trees a runner's housekeeping owns: the thread folders with their record folders, and
 * the shared clones under `workspaceRoot`. Reported to the server with the pending removals so the web can show the disk
 * this runner holds; the walk is asynchronous and skips anything it cannot read rather than failing.
 */
export async function measureDiskUsage(
  homeDir: string, workspaceRoot: string, now: Now = systemNow, signal?: AbortSignal,
): Promise<RunnerDiskUsage> {
  const threadsBytes = (await directoryBytes(threadsRoot(homeDir), signal)) + (await directoryBytes(threadRecordsRoot(homeDir), signal));
  const workspaceBytes = await directoryBytes(workspaceRoot, signal);
  return { threadsBytes, workspaceBytes, measuredAt: now().toISOString() };
}
