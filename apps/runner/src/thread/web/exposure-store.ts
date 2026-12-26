import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { WebExposure, WebExposureRestore } from '@nathapp/nax-agent/web';
import { threadTranscriptDir } from '../thread-paths';
import { moveThreadRecord, recordsFailure } from '../thread-records';
import { WEB_EXPOSURE_FILE, exposedNow, parseSnapshot } from './exposure-snapshot';

export { WEB_EXPOSURE_FILE };

/** What a caller keeps to settle or end the persistence of one exposure state. */
export interface ExposurePersistence {
  /** Resolves once every queued write has settled. Never rejects: a failed write is only reported. */
  flush(): Promise<void>;
  /** Unsubscribes, then flushes. A change after this writes nothing. */
  stop(): Promise<void>;
}

export interface ThreadExposureStore {
  /** The stored exposure, `undefined` when the thread has none yet, or exposed when the file cannot be trusted. */
  load(threadId: string): Promise<WebExposureRestore | undefined>;
  /** Persist every later change of `exposure`, in change order. */
  persist(threadId: string, exposure: WebExposure): ExposurePersistence;
}

export function webExposurePathFor(homeDir: string, threadId: string): string {
  return join(threadTranscriptDir(homeDir, threadId), WEB_EXPOSURE_FILE);
}

/**
 * Write one snapshot: temp file in the same directory, then rename over the file, so a reader (or a crash) sees
 * either the previous snapshot or this one, never a partial write. The directory is created first, so a change
 * that arrives before nax-agent saved the first transcript is still persisted. Never throws.
 */
async function writeSnapshot(
  homeDir: string,
  threadId: string,
  snapshot: WebExposureRestore,
  onWarn: (message: string) => void,
): Promise<void> {
  const path = webExposurePathFor(homeDir, threadId);
  const directory = dirname(path);
  const temp = join(directory, `.${WEB_EXPOSURE_FILE}.${randomUUID()}.tmp`);
  try {
    await moveThreadRecord(homeDir, threadId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    try {
      onWarn(`web exposure write failed: ${recordsFailure(error)}`);
    } catch {
      // A reporter that throws must not leave the queue rejected: no later change would be written at all.
    }
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

/**
 * The thread's exposure, persisted beside its transcript.
 *
 * Writes are chained rather than fired off in parallel: the exposure only ever grows, and a later snapshot
 * landing before an earlier one would forget a URL or move the exposure back. A failed write is reported once
 * and the session carries on; the next change queues the latest snapshot again.
 */
export function createThreadExposureStore(
  homeDir: string,
  now: () => Date,
  onWarn: (message: string) => void,
): ThreadExposureStore {
  return {
    async load(threadId: string): Promise<WebExposureRestore | undefined> {
      let text: string;
      try {
        await moveThreadRecord(homeDir, threadId);
      } catch (error) {
        onWarn(`web exposure not read: ${recordsFailure(error)}`);
        return exposedNow(now);
      }
      try {
        text = await readFile(webExposurePathFor(homeDir, threadId), 'utf8');
      } catch (error) {
        // No file is a fresh thread; anything else (a directory, a permission denial) cannot be trusted.
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : exposedNow(now);
      }
      return parseSnapshot(text) ?? exposedNow(now);
    },

    persist(threadId: string, exposure: WebExposure): ExposurePersistence {
      let stopped = false;
      let queue: Promise<void> = Promise.resolve();
      const unsubscribe = exposure.onChange((snapshot) => {
        if (stopped) return;
        queue = queue.then(() => writeSnapshot(homeDir, threadId, snapshot, onWarn));
      });
      return {
        flush: () => queue,
        async stop(): Promise<void> {
          stopped = true;
          unsubscribe();
          await queue;
        },
      };
    },
  };
}
