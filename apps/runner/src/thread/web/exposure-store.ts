import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { WEB_READ_CAP, type WebExposure, type WebExposureRestore, type WebRead } from '@nathapp/nax-agent/web';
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
  load(threadId: string): Promise<WebExposureRestore | undefined>;
  /** Persist every later change of `exposure`, in change order. */
  persist(threadId: string, exposure: WebExposure): ExposurePersistence;
}

export function webExposurePathFor(homeDir: string, threadId: string): string {
  return join(threadTranscriptDir(homeDir, threadId), WEB_EXPOSURE_FILE);
}

/** The fields nax-agent 0.96.9 added: what a person vouched for. A file holds all of them or none. */
const TRUST_KEYS = ['reads', 'readCount', 'trustedThrough', 'sandboxEscapeAllowed'] as const;

type TrustHalf = Required<Pick<WebExposureRestore, (typeof TRUST_KEYS)[number]>>;

const READ_TOOLS: ReadonlySet<string> = new Set<WebRead['tool']>(['web__search', 'web__fetch']);

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** One stored read, or `undefined` when it is not one. Its `seq` must name a read event the session counted. */
function parseRead(value: unknown, readCount: number): WebRead | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { seq, tool, title, url, at } = value as Record<string, unknown>;
  if (!isCount(seq) || seq < 1 || seq > readCount) return undefined;
  if (typeof tool !== 'string' || !READ_TOOLS.has(tool)) return undefined;
  if (typeof title !== 'string' || typeof url !== 'string' || typeof at !== 'string') return undefined;
  return { seq, tool: tool as WebRead['tool'], title, url, at };
}

/**
 * The trust half of a stored snapshot: `null` when the file predates it (no trust key at all), `undefined`
 * when it is present but cannot be trusted. Present means complete, because nax-agent always writes all four.
 * The file sits beside the worktree, outside a sandboxed session's write roots. An `ask` or `full` session may run
 * unsandboxed commands and could write it, but such a session can already run anything, so the file grants it nothing new.
 * A grant that vouches past the reads the session counted is refused rather than clamped: it would mark reads
 * nobody was shown as vouched for.
 */
function parseTrust(record: Record<string, unknown>): TrustHalf | null | undefined {
  if (TRUST_KEYS.every((key) => !(key in record))) return null;
  const { reads, readCount, trustedThrough, sandboxEscapeAllowed } = record;
  if (!isCount(readCount)) return undefined;
  if (trustedThrough !== null && (!isCount(trustedThrough) || trustedThrough > readCount)) return undefined;
  if (typeof sandboxEscapeAllowed !== 'boolean') return undefined;
  // nax keeps at most WEB_READ_CAP reads, oldest first; one read event's results share a seq, so seqs never go back.
  if (!Array.isArray(reads) || reads.length > WEB_READ_CAP) return undefined;
  const parsed = reads.map((read) => parseRead(read, readCount));
  if (!parsed.every((read): read is WebRead => read !== undefined)) return undefined;
  if (parsed.some((read, index) => index > 0 && read.seq < (parsed[index - 1] as WebRead).seq)) return undefined;
  return { reads: parsed, readCount, trustedThrough, sandboxEscapeAllowed };
}

/**
 * The exposure read back from a file the runner wrote, or `undefined` when the text is not one.
 *
 * Validated here rather than trusted: the file is on disk across restarts and versions, and a snapshot that is
 * only half-shaped would reach nax-agent's exposure state. Anything doubtful is refused, and the caller answers
 * the fail-closed snapshot instead. A file written before the trust fields existed restores without them, which
 * nax-agent reads as exposed with no reads and no grant.
 */
function parseSnapshot(text: string): WebExposureRestore | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { exposedAt, seenUrls, searches } = record;
  if (exposedAt !== null && typeof exposedAt !== 'string') return undefined;
  if (!Array.isArray(seenUrls) || !seenUrls.every((url) => typeof url === 'string')) return undefined;
  if (typeof searches !== 'number' || !Number.isFinite(searches)) return undefined;
  const trust = parseTrust(record);
  if (trust === undefined) return undefined;
  const base = { exposedAt, seenUrls: [...(seenUrls as string[])], searches };
  return trust === null ? base : { ...base, ...trust };
}

/**
 * The snapshot a thread with an unreadable, unparsable or wrong-shaped file gets: exposed, as of now.
 *
 * Failing closed is the safe direction — an exposed session asks before it fetches, and an exposure wrongly
 * remembered costs a question, while one wrongly forgotten would let a fresh session fetch silently.
 */
function exposedNow(now: () => Date): WebExposureRestore {
  return { exposedAt: now().toISOString(), seenUrls: [], searches: 0 };
}

/**
 * Write one snapshot: temp file in the same directory, then rename over the file, so a reader (or a crash) sees
 * either the previous snapshot or this one, never a partial write. The directory is created first, so a change
 * that arrives before nax-agent saved the first transcript is still persisted. Never throws.
 */
async function writeSnapshot(
  path: string,
  snapshot: WebExposureRestore,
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
    async load(threadId: string): Promise<WebExposureRestore | undefined> {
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
