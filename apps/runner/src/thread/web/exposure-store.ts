import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { WebExposure, WebExposureSnapshot } from '@nathapp/nax-agent/web';
import { errorMessage } from '../../errors';
import { threadTranscriptDir } from '../thread-paths';

/** The file a thread's exposure lives in, beside the thread's transcript (so it goes with the thread). */
export const WEB_EXPOSURE_FILE = 'web-exposure.json';

/** What a caller keeps to settle or end the persistence of one exposure state. */
export interface ExposurePersistence {
  /** Resolves once every queued write has settled. Never rejects: a failed write is only reported. */
  flush(): Promise<void>;
  /** Unsubscribes, then flushes. A change after this writes nothing. */
  stop(): Promise<void>;
}

export interface ThreadExposureStore {
  /** The stored exposure, `undefined` when the thread has none yet, or exposed when the file cannot be trusted. */
  load(threadId: string): Promise<WebExposureSnapshot | undefined>;
  /** Persist every later change of `exposure`, in change order. */
  persist(threadId: string, exposure: WebExposure): ExposurePersistence;
}

export function webExposurePathFor(homeDir: string, threadId: string): string {
  return join(threadTranscriptDir(homeDir, threadId), WEB_EXPOSURE_FILE);
}

/**
 * The exposure read back from a file the runner wrote, or `undefined` when the text is not one.
 *
 * Validated here rather than trusted: the file is on disk across restarts and versions, and a snapshot that is
 * only half-shaped would reach nax-agent's exposure state. Anything doubtful is refused, and the caller answers
 * the fail-closed snapshot instead.
 */
function parseSnapshot(text: string): WebExposureSnapshot | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { exposedAt, seenUrls, searches } = value as Record<string, unknown>;
  if (exposedAt !== null && typeof exposedAt !== 'string') return undefined;
  if (!Array.isArray(seenUrls) || !seenUrls.every((url) => typeof url === 'string')) return undefined;
  if (typeof searches !== 'number' || !Number.isFinite(searches)) return undefined;
  return { exposedAt, seenUrls: [...(seenUrls as string[])], searches };
}

/**
 * The snapshot a thread with an unreadable, unparsable or wrong-shaped file gets: exposed, as of now.
 *
 * Failing closed is the safe direction — an exposed session asks before it fetches, and an exposure wrongly
 * remembered costs a question, while one wrongly forgotten would let a fresh session fetch silently.
 */
function exposedNow(now: () => Date): WebExposureSnapshot {
  return { exposedAt: now().toISOString(), seenUrls: [], searches: 0 };
}

/**
 * Write one snapshot: temp file in the same directory, then rename over the file, so a reader (or a crash) sees
 * either the previous snapshot or this one, never a partial write. The directory is created first, so a change
 * that arrives before nax-agent saved the first transcript is still persisted. Never throws.
 */
async function writeSnapshot(
  path: string,
  snapshot: WebExposureSnapshot,
  onWarn: (message: string) => void,
): Promise<void> {
  const directory = dirname(path);
  const temp = join(directory, `.${WEB_EXPOSURE_FILE}.${randomUUID()}.tmp`);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    try {
      onWarn(`web exposure write failed: ${errorMessage(error)}`);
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
    async load(threadId: string): Promise<WebExposureSnapshot | undefined> {
      let text: string;
      try {
        text = await readFile(webExposurePathFor(homeDir, threadId), 'utf8');
      } catch (error) {
        // No file is a fresh thread; anything else (a directory, a permission denial) cannot be trusted.
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : exposedNow(now);
      }
      return parseSnapshot(text) ?? exposedNow(now);
    },

    persist(threadId: string, exposure: WebExposure): ExposurePersistence {
      const path = webExposurePathFor(homeDir, threadId);
      let stopped = false;
      let queue: Promise<void> = Promise.resolve();
      const unsubscribe = exposure.onChange((snapshot) => {
        if (stopped) return;
        queue = queue.then(() => writeSnapshot(path, snapshot, onWarn));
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
