import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isStorableRecordText, type ThreadSpecVersionUploadResponse } from '@nathapp/fleet-protocol';
import { errorMessage } from '../errors';
import type { Logger } from '../logger';
import { featureDirFor } from '../paths/safe-segment';
import type { Sleep } from '../time';

/**
 * US-004: the spec versions a runner publishes for the thread's worktrees. A pass reads each worktree's
 * `.nax/features/<feature>/spec.md` and uploads it when its SHA-256 differs from the last hash the API acknowledged
 * for that worktree in this job. A pass never throws and never delays a turn: what it cannot send it reports with
 * `log.warn` and tries again at the next turn end.
 */

/** The most bytes of a spec the API accepts; a larger file is never read into the request. */
export const THREAD_SPEC_MAX_BYTES = 262_144;
/** The whole budget a session close spends on its pending pass and the one final pass after it. */
export const THREAD_SPEC_UPLOAD_CLOSE_MS = 5_000;
/** The spec file, inside a worktree's feature directory. */
const SPEC_FILE = 'spec.md';

/** One worktree whose spec a pass reads: its directory and feature, and (PROJECT only) the repository it belongs to. */
export interface ThreadSpecTarget {
  /** The worktree's root directory. */
  readonly dir: string;
  /** The worktree's feature, whose `.nax/features/<feature>/spec.md` is the spec. */
  readonly feature: string;
  /** The worktree's repository; absent for a REPO session's single worktree. */
  readonly repoId?: string;
}

/** One spec version the runner sends: `ServerClient.uploadThreadSpecVersion` takes exactly this. */
export interface ThreadSpecUploadCall {
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly repoId?: string;
  readonly sha256: string;
  readonly content: string;
}

/** The upload route, as the uploader calls it: production is `ServerClient.uploadThreadSpecVersion`. */
export type UploadThreadSpecVersionFn = (call: ThreadSpecUploadCall) => Promise<ThreadSpecVersionUploadResponse>;

export interface ThreadSpecUploaderOptions {
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly upload: UploadThreadSpecVersionFn;
  /**
   * The worktrees to read, called on every pass: a PROJECT session passes its live `ProjectWorktreeSet`, so a
   * worktree opened mid-session is covered without the run wiring it again.
   */
  readonly targets: () => readonly ThreadSpecTarget[];
  readonly log: Pick<Logger, 'warn'>;
  /** Milliseconds on the injected clock, which also paces the close budget. */
  readonly now: () => number;
  readonly sleep: Sleep;
  /** The whole budget `close` may spend; defaults to `THREAD_SPEC_UPLOAD_CLOSE_MS`. */
  readonly closeMs?: number;
}

/** Why a spec file could not be opened for upload (branch fix B3). */
export type SpecOpenRefusal =
  | 'refused-path'
  | 'missing'
  | 'symlink'
  | 'not-file'
  | 'too-large'
  | 'changed'
  | 'error';

/** A checked spec file whose handle is the only way its bytes are read. */
export type OpenSpecResult =
  | {
    readonly ok: true;
    readonly size: number;
    /** Reads exactly the checked size from the open handle; null when the file changed under it. */
    readonly readBounded: () => Promise<Buffer | null>;
    readonly close: () => Promise<void>;
  }
  | {
    readonly ok: false;
    readonly reason: SpecOpenRefusal;
    readonly error?: string;
    readonly bytes?: number;
  };

type PathCheck =
  | { status: 'ok' }
  | { status: 'missing' }
  | { status: 'symlink' }
  | { status: 'error'; error: string };

/**
 * Branch fix B3: opens a worktree's spec file without following a symlink anywhere on the path from the checkout
 * root, verifies the opened inode is still the checked path inside that root, and reads a bounded number of bytes
 * from the handle — never by reopening the pathname. A symlinked ancestor (`.nax`, `features` or the feature
 * directory), a symlinked file, a non-regular file, an oversized file and a file swapped after the checks are all
 * refused before any host content can become a project-visible draft.
 */
export async function openSpecForUpload(
  dir: string,
  feature: string,
  maxBytes: number = THREAD_SPEC_MAX_BYTES,
): Promise<OpenSpecResult> {
  try {
    // Refuses a feature that is not a plain path segment before any path is built.
    featureDirFor(dir, feature);
  } catch (error) {
    return { ok: false, reason: 'refused-path', error: errorMessage(error) };
  }
  let root: string;
  try {
    root = await realpath(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, reason: 'missing' };
    return { ok: false, reason: 'error', error: errorMessage(error) };
  }
  const segments = ['.nax', 'features', feature, SPEC_FILE];
  const checked = await checkComponents(root, segments);
  if (checked.status !== 'ok') return refusalOf(checked);
  const target = join(root, ...segments);
  let handle: FileHandle;
  try {
    // O_NOFOLLOW refuses a symlink at the final component at open time (the ancestor walk above covers the rest).
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, reason: 'missing' };
    if (code === 'ELOOP') return { ok: false, reason: 'symlink' };
    return { ok: false, reason: 'error', error: errorMessage(error) };
  }
  let keep = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: 'not-file' };
    if (stat.size > maxBytes) return { ok: false, reason: 'too-large', bytes: stat.size };
    // Re-check after the open: the path is still symlink-free and names the very file this handle holds.
    const recheck = await checkComponents(root, segments);
    if (recheck.status !== 'ok') return { ok: false, reason: 'changed' };
    const current = await lstat(target).catch(() => null);
    if (current === null || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
      return { ok: false, reason: 'changed' };
    }
    const resolved = await realpath(target).catch(() => null);
    if (resolved !== target) return { ok: false, reason: 'changed' };
    const expectedSize = stat.size;
    keep = true;
    return {
      ok: true,
      size: expectedSize,
      readBounded: () => readBounded(handle, expectedSize),
      close: () => handle.close(),
    };
  } catch (error) {
    return { ok: false, reason: 'error', error: errorMessage(error) };
  } finally {
    if (!keep) await handle.close().catch(() => undefined);
  }
}

/** Walks every component from the canonical root, reporting the first symlink or missing component. */
async function checkComponents(root: string, segments: readonly string[]): Promise<PathCheck> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) return { status: 'symlink' };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing' };
      return { status: 'error', error: errorMessage(error) };
    }
  }
  return { status: 'ok' };
}

function refusalOf(check: Exclude<PathCheck, { status: 'ok' }>): OpenSpecResult {
  if (check.status === 'error') return { ok: false, reason: 'error', error: check.error };
  return { ok: false, reason: check.status };
}

/** Reads exactly `expectedSize` bytes from the handle and refuses any growth (the file changed under the checks). */
async function readBounded(handle: FileHandle, expectedSize: number): Promise<Buffer | null> {
  const buffer = Buffer.allocUnsafe(expectedSize);
  let offset = 0;
  while (offset < expectedSize) {
    const { bytesRead } = await handle.read(buffer, offset, expectedSize - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset !== expectedSize) return null;
  const probe = Buffer.allocUnsafe(1);
  const { bytesRead } = await handle.read(probe, 0, 1, offset);
  return bytesRead > 0 ? null : buffer;
}

/**
 * US-004: one job's spec uploader. Passes are serialized: a pass waits for the one before it, so no two passes of the
 * same job ever read and upload at once. The acknowledged hashes live in memory for this job alone.
 */
export class ThreadSpecUploader {
  /** The last SHA-256 the API acknowledged, per worktree: its `repoId`, or `''` for a REPO session's one worktree. */
  private readonly acknowledged = new Map<string, string>();
  /** The tail of this job's pass chain: every pass is started after the one before it has settled. */
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: ThreadSpecUploaderOptions) {}

  /**
   * One pass, serialized behind this job's previous pass. The promise settles when this pass is done; a turn never
   * awaits it, and it never rejects.
   */
  pass(): Promise<void> {
    return this.enqueue(false);
  }

  /**
   * Before the session closes: await the pending pass and run one final pass inside `THREAD_SPEC_UPLOAD_CLOSE_MS`.
   * The final pass ignores the acknowledged hashes — the spec the last turn wrote may be acknowledged by the pass this
   * close just awaited, and US-004 AC-14 still asks for that one additional upload. It never overlaps the pending
   * pass: it is queued behind it. A hung pass spends the budget and the close goes on without it.
   */
  async close(): Promise<void> {
    const deadlineMs = this.options.now() + (this.options.closeMs ?? THREAD_SPEC_UPLOAD_CLOSE_MS);
    if (!(await this.within(this.tail, deadlineMs))) return;
    await this.within(this.enqueue(true), deadlineMs);
  }

  /**
   * Queues one pass behind the one before it. The promise settles when this pass is done and never rejects: a pass
   * has no caller to report to, and a failed one must not break the chain the next turn's pass queues on.
   */
  private enqueue(force: boolean): Promise<void> {
    const run = this.tail.then(() => this.runPass(force)).catch((error: unknown) => {
      this.options.log.warn('thread spec upload pass failed', { jobId: this.options.jobId, error: errorMessage(error) });
    });
    this.tail = run;
    return run;
  }

  /**
   * Waits for `pass` for what is left of the close budget. False when the budget was already spent or ran out first;
   * the caller then goes on without it. Nothing here rejects: `pass` never does, and the timer cannot.
   */
  private async within(pass: Promise<void>, deadlineMs: number): Promise<boolean> {
    const remaining = deadlineMs - this.options.now();
    if (remaining <= 0) return false;
    const abort = new AbortController();
    const expired = this.options.sleep(remaining, abort.signal).then(() => false);
    try {
      return await Promise.race([pass.then(() => true), expired]);
    } finally {
      abort.abort();
    }
  }

  /** Reads every worktree's spec and uploads what changed. Never throws: a pass has no caller to report to. */
  private async runPass(force: boolean): Promise<void> {
    let targets: readonly ThreadSpecTarget[];
    try {
      targets = [...this.options.targets()];
    } catch (error) {
      this.options.log.warn('thread spec upload could not list its worktrees', { jobId: this.options.jobId, error: errorMessage(error) });
      return;
    }
    for (const target of targets) {
      try {
        await this.uploadTarget(target, force);
      } catch (error) {
        this.options.log.warn('thread spec upload failed', {
          jobId: this.options.jobId, feature: target.feature, error: errorMessage(error),
          ...(target.repoId === undefined ? {} : { repoId: target.repoId }),
        });
      }
    }
  }

  /** One worktree: read its spec, and upload it unless the API already acknowledged this exact hash. */
  private async uploadTarget(target: ThreadSpecTarget, force: boolean): Promise<void> {
    const fields = {
      jobId: this.options.jobId, feature: target.feature,
      ...(target.repoId === undefined ? {} : { repoId: target.repoId }),
    };
    let opened: OpenSpecResult;
    try {
      opened = await openSpecForUpload(target.dir, target.feature);
    } catch (error) {
      this.options.log.warn('thread spec could not be read', { ...fields, error: errorMessage(error) });
      return;
    }
    if (!opened.ok) {
      this.logRefusal(opened, fields);
      return;
    }
    let bytes: Buffer;
    try {
      const read = await opened.readBounded();
      if (read === null) {
        this.options.log.warn('thread spec changed while it was read', fields);
        return;
      }
      bytes = read;
    } catch (error) {
      this.options.log.warn('thread spec could not be read', { ...fields, error: errorMessage(error) });
      return;
    } finally {
      await opened.close().catch(() => undefined);
    }
    // The API validates `sha256` against the content it receives, so hash the text that is sent, not the raw file.
    const content = bytes.toString('utf8');
    if (!isStorableRecordText(content)) {
      this.options.log.warn('thread spec is not storable text', fields);
      return;
    }
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    const key = target.repoId ?? '';
    if (!force && this.acknowledged.get(key) === sha256) return;
    try {
      const answer = await this.options.upload({
        jobId: this.options.jobId, leaseEpoch: this.options.leaseEpoch, sha256, content,
        ...(target.repoId === undefined ? {} : { repoId: target.repoId }),
      });
      if (answer.ok) {
        this.acknowledged.set(key, sha256);
        return;
      }
      this.options.log.warn('thread spec upload refused', { ...fields, reason: answer.reason, sha256 });
    } catch (error) {
      this.options.log.warn('thread spec upload failed', { ...fields, error: errorMessage(error) });
    }
  }

  /** One warning per refusal reason, worded for the operator reading the runner log. */
  private logRefusal(opened: Extract<OpenSpecResult, { ok: false }>, fields: Record<string, unknown>): void {
    switch (opened.reason) {
      case 'refused-path':
        this.options.log.warn('thread spec path refused', { ...fields, ...(opened.error === undefined ? {} : { error: opened.error }) });
        return;
      case 'missing':
        this.options.log.warn('thread spec is missing', fields);
        return;
      case 'symlink':
        this.options.log.warn('thread spec path contains a symlink', fields);
        return;
      case 'not-file':
        this.options.log.warn('thread spec is not a regular file', fields);
        return;
      case 'too-large':
        this.options.log.warn('thread spec is too large to upload', { ...fields, bytes: opened.bytes ?? 0 });
        return;
      case 'changed':
        this.options.log.warn('thread spec changed while it was read', fields);
        return;
      case 'error':
        this.options.log.warn('thread spec could not be read', { ...fields, ...(opened.error === undefined ? {} : { error: opened.error }) });
        return;
    }
  }
}
