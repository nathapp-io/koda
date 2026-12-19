import { constants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  isStorableRecordText,
  type ThreadSpecRefusalReportResponse,
  type ThreadSpecRefusedReason,
  type ThreadSpecVersionUploadResponse,
} from '@nathapp/fleet-protocol';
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
/**
 * The API stores a refusal's byte count in a 32-bit signed `Int` column and refuses a report carrying a larger
 * number, so the runner omits the count above this bound and the panel shows its size-less notice (branch fix B3).
 */
export const THREAD_SPEC_REFUSAL_MAX_BYTES = 2_147_483_647;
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

/** The refusal-report route, without its transport AbortSignal. */
export type ReportThreadSpecRefusalFn = (call: {
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly repoId?: string;
  readonly reason: ThreadSpecRefusedReason;
  readonly bytes?: number;
}) => Promise<ThreadSpecRefusalReportResponse>;

export interface ThreadSpecUploaderOptions {
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly upload: UploadThreadSpecVersionFn;
  /** Optional endpoint for reporting file refusals; absent on older host wiring. */
  readonly report?: ReportThreadSpecRefusalFn;
  /**
   * The worktrees to read, called on every pass: a PROJECT session passes its live `ProjectWorktreeSet`, so a
   * worktree opened mid-session is covered without the run wiring it again.
   */
  readonly targets: () => readonly ThreadSpecTarget[];
  readonly log: Pick<Logger, 'warn' | 'debug'>;
  /** Milliseconds on the injected clock, which also paces the close budget. */
  readonly now: () => number;
  readonly sleep: Sleep;
  /** The whole budget `close` may spend; defaults to `THREAD_SPEC_UPLOAD_CLOSE_MS`. */
  readonly closeMs?: number;
  /** The host's symlink-safe open capabilities; defaults to the running host. */
  readonly host?: SpecOpenHost;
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

/** Why a spec read was refused, with operator-facing detail when the failure was not a refusal of the path. */
export type SpecReadRefusal = {
  readonly ok: false;
  readonly reason: SpecOpenRefusal;
  readonly error?: string;
  readonly bytes?: number;
};

/** A checked spec file whose handle is the only way its bytes are read. */
export type OpenSpecResult =
  | {
    readonly ok: true;
    readonly size: number;
    /** Reads exactly the checked size from the open handle; null when the file changed under it. */
    readonly readBounded: () => Promise<Buffer | null>;
    readonly close: () => Promise<void>;
  }
  | SpecReadRefusal;

/**
 * Branch fix B3: the checkout a spec is read from, opened once as a directory descriptor. Every component below it
 * is opened relative to its parent descriptor (or, where the kernel cannot do that, through one path the kernel
 * refuses to resolve through a symlink), so a pathname re-checked before an open can never be the thing that
 * decides which file the read lands on.
 */
export interface SpecRootAnchor {
  /** The canonical path the descriptor was opened from — `realpath` of the worktree directory. */
  readonly path: string;
  /** The open directory descriptor. */
  readonly handle: FileHandle;
  /** Closes the descriptor. */
  readonly close: () => Promise<void>;
}

export type AnchorSpecRootResult =
  | { readonly ok: true; readonly root: SpecRootAnchor }
  | SpecReadRefusal;

type PathCheck =
  | { status: 'ok' }
  | { status: 'missing' }
  | { status: 'symlink' }
  | { status: 'error'; error: string };

export type HandleOpen = { readonly ok: true; readonly handle: FileHandle } | SpecReadRefusal;

/**
 * Branch fix B3 (D-3): the symlink-safe open the running host can actually offer. Linux descends through
 * `/proc/self/fd`, so each component is opened relative to its parent's descriptor; Darwin refuses a symlink
 * anywhere on the path inside the open itself (`O_NOFOLLOW_ANY`). A host that offers neither is refused rather than
 * falling back to a pathname open, whose after-the-fact component and inode checks cannot confine the read. The
 * seam lets a test exercise both refusal branches without a second machine.
 */
export interface SpecOpenHost {
  /** True when the kernel refuses a symlink in *any* component of a path atomically (Darwin's `O_NOFOLLOW_ANY`). */
  readonly atomicPathOpen: boolean;
  /**
   * Opens `dirs` from the anchored root and `file` below the last one through a chain of descriptors, or refuses.
   * Null when this host has no descriptor traversal at all; the read is then refused.
   */
  readonly descriptorTraversal: ((root: SpecRootAnchor, dirs: readonly string[], file: string) => Promise<HandleOpen>) | null;
}

/**
 * XNU's `O_NOFOLLOW_ANY` (bsd/sys/fcntl.h): `open(2)` refuses a symlink in *any* component of the path, atomically,
 * rather than only at the final one. Node does not export the flag, but the value reaches `open(2)` unchanged.
 */
const O_NOFOLLOW_ANY = 0x20000000;

/**
 * A hostile or broken symlink anywhere on the spec's path is refused by the open itself, not by a later check.
 * Darwin's flag covers the final component too and is rejected as EINVAL when combined with `O_NOFOLLOW`.
 *
 * Branch fix B11: `O_NONBLOCK` rides on the final open as well, so a FIFO standing at the spec path cannot park the
 * open indefinitely and stall this job's serialized upload passes; the handle is then refused by the regular-file
 * check in `openSpecInRoot`. A regular file ignores the flag.
 */
function specOpenFlags(): number {
  const base = constants.O_RDONLY | constants.O_NONBLOCK;
  return process.platform === 'darwin' ? base | O_NOFOLLOW_ANY : base | constants.O_NOFOLLOW;
}

let procFdProbe: Promise<boolean> | null = null;

/** Whether this host opens a path relative to an open descriptor (Linux `/proc/self/fd`), probed once. */
function hasProcFd(): Promise<boolean> {
  if (process.platform !== 'linux') return Promise.resolve(false);
  procFdProbe ??= access('/proc/self/fd', constants.R_OK | constants.X_OK).then(() => true, () => false);
  return procFdProbe;
}

/** The running host: Darwin's atomic any-component refusal, else the `/proc/self/fd` descriptor chain where it exists. */
const DEFAULT_HOST: SpecOpenHost = {
  atomicPathOpen: process.platform === 'darwin',
  descriptorTraversal: async (root, dirs, file) => (
    (await hasProcFd())
      ? openFromDescriptorChain(root, dirs, file)
      : { ok: false, reason: 'error', error: 'no symlink-safe open on this host: /proc/self/fd is unavailable' }
  ),
};

/**
 * Opens the checkout root as a directory descriptor. The canonical path is opened `O_DIRECTORY | O_NOFOLLOW`, so a
 * symlink standing in for the worktree directory after the `realpath` is refused instead of followed; the
 * descriptor that comes back is the anchor every component of the spec path is opened from.
 */
export async function anchorSpecRoot(dir: string): Promise<AnchorSpecRootResult> {
  let canonical: string;
  try {
    canonical = await realpath(dir);
  } catch (error) {
    return refusal(error);
  }
  try {
    const handle = await open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    return { ok: true, root: { path: canonical, handle, close: () => handle.close() } };
  } catch (error) {
    return refusal(error);
  }
}

/**
 * Opens a worktree's spec inside an anchored checkout root, refusing a symlink anywhere on the way, then reads a
 * bounded number of bytes from the handle — never by reopening the pathname. A symlinked ancestor (`.nax`,
 * `features` or the feature directory), a symlinked file, a non-regular file and an oversized file are all refused
 * before any host content can become a project-visible draft.
 */
export async function openSpecInRoot(
  root: SpecRootAnchor,
  feature: string,
  maxBytes: number = THREAD_SPEC_MAX_BYTES,
  host: SpecOpenHost = DEFAULT_HOST,
): Promise<OpenSpecResult> {
  try {
    // Refuses a feature that is not a plain path segment before any path is built.
    featureDirFor(root.path, feature);
  } catch (error) {
    return { ok: false, reason: 'refused-path', error: errorMessage(error) };
  }
  const opened = await openSpecHandle(root, ['.nax', 'features', feature], SPEC_FILE, host);
  if (!opened.ok) return opened;
  const handle = opened.handle;
  let keep = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: 'not-file' };
    if (stat.size > maxBytes) return { ok: false, reason: 'too-large', bytes: stat.size };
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

/**
 * Branch fix B3: opens a worktree's spec file without following a symlink anywhere on the path from the checkout
 * root, and reads a bounded number of bytes from the handle. The root is anchored once, so the descent below it
 * never re-resolves a pathname the way the earlier per-component checks did.
 */
export async function openSpecForUpload(
  dir: string,
  feature: string,
  maxBytes: number = THREAD_SPEC_MAX_BYTES,
  host: SpecOpenHost = DEFAULT_HOST,
): Promise<OpenSpecResult> {
  const anchored = await anchorSpecRoot(dir);
  if (!anchored.ok) return anchored;
  try {
    return await openSpecInRoot(anchored.root, feature, maxBytes, host);
  } finally {
    await anchored.root.close().catch(() => undefined);
  }
}

/**
 * Branch fix B3 (D-3): the one choice of how the spec is opened. A host with the kernel's atomic any-component
 * refusal (Darwin) opens one path; every other host must descend through descriptors. A traversal refusal is final:
 * a pathname open's component and inode re-checks are not a confinement guarantee, so it is never selected as a
 * fallback, and a host with no descriptor traversal at all refuses the read out of hand.
 */
async function openSpecHandle(
  root: SpecRootAnchor,
  dirs: readonly string[],
  file: string,
  host: SpecOpenHost,
): Promise<HandleOpen> {
  if (host.atomicPathOpen) return openFromPath(root, dirs, file);
  if (host.descriptorTraversal === null) {
    return { ok: false, reason: 'error', error: 'no symlink-safe open on this host' };
  }
  return host.descriptorTraversal(root, dirs, file);
}

/**
 * Opens each component relative to its parent's descriptor — `/proc/self/fd/<fd>/<name>` is openat(2) semantics, so
 * the lookup runs inside the very directory the previous open returned and an ancestor replaced by a symlink
 * afterwards cannot redirect it. `O_NOFOLLOW` refuses a symlink at each component itself.
 */
async function openFromDescriptorChain(root: SpecRootAnchor, dirs: readonly string[], file: string): Promise<HandleOpen> {
  const opened: FileHandle[] = [];
  try {
    let parent = root.handle;
    for (const segment of dirs) {
      const child = await openBelow(parent, segment, constants.O_DIRECTORY);
      if (!child.ok) return child;
      opened.push(child.handle);
      parent = child.handle;
    }
    // Awaited so the file handle exists before the directory descriptors are closed below. Branch fix B11:
    // `O_NONBLOCK` on the file itself, so a FIFO on the spec path answers at once and is refused as not a file.
    return await openBelow(parent, file, constants.O_NONBLOCK);
  } finally {
    for (const handle of opened) await handle.close().catch(() => undefined);
  }
}

/**
 * Opens one component below an open directory descriptor (`extra` is `O_DIRECTORY` for a directory component). The
 * open itself refuses a symlink; but a host does not always name that refusal `ELOOP` — `O_NOFOLLOW` combined with
 * `O_DIRECTORY` is reported as `ENOTDIR` by some kernels — so a refused component is classified by asking the same
 * parent descriptor what stands there. The refusal stands either way: the `lstat` only decides which refusal the
 * operator reads, so a symlinked ancestor warns "symlink" wherever the host runs.
 */
async function openBelow(parent: FileHandle, name: string, extra: number): Promise<HandleOpen> {
  const path = `${procFdPath(parent)}/${name}`;
  try {
    return { ok: true, handle: await open(path, constants.O_RDONLY | extra | constants.O_NOFOLLOW) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') return refusal(error);
    const info = await lstat(path).catch(() => null);
    if (info !== null && info.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    return { ok: false, reason: code === 'ELOOP' ? 'symlink' : 'missing' };
  }
}

/** `/proc/self/fd/<fd>` names the open directory itself, so a child below it is looked up inside that inode. */
function procFdPath(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

/**
 * Opens the spec through one canonical path. On Darwin the kernel refuses a symlink in any component
 * (`O_NOFOLLOW_ANY`); elsewhere the components are walked with `lstat` and the opened file's identity is compared
 * with the checked path, which leaves a small window a concurrent replacement can win — that is why the descriptor
 * chain above is preferred wherever the host offers it.
 */
async function openFromPath(root: SpecRootAnchor, dirs: readonly string[], file: string): Promise<HandleOpen> {
  const segments = [...dirs, file];
  const target = join(root.path, ...segments);
  let handle: FileHandle;
  try {
    handle = await open(target, specOpenFlags());
  } catch (error) {
    return refusal(error);
  }
  let keep = false;
  try {
    const recheck = await verifyCheckedPath(root.path, segments, target, handle);
    if (recheck !== null) return recheck;
    keep = true;
    return { ok: true, handle };
  } catch (error) {
    return refusal(error);
  } finally {
    if (!keep) await handle.close().catch(() => undefined);
  }
}

/** Belt and braces for a path-based open: the path is still symlink-free and still names the file this handle holds. */
async function verifyCheckedPath(rootPath: string, segments: readonly string[], target: string, handle: FileHandle): Promise<SpecReadRefusal | null> {
  const walked = await checkComponents(rootPath, segments);
  if (walked.status === 'symlink') return { ok: false, reason: 'symlink' };
  if (walked.status === 'missing') return { ok: false, reason: 'missing' };
  if (walked.status === 'error') return { ok: false, reason: 'error', error: walked.error };
  const stat = await handle.stat();
  const current = await lstat(target).catch(() => null);
  if (current === null || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
    return { ok: false, reason: 'changed' };
  }
  return null;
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

/** Maps a filesystem failure onto the refusal an operator reads: a missing path, a symlink, or the error itself. */
function refusal(error: unknown): SpecReadRefusal {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, reason: 'missing' };
  if (code === 'ELOOP') return { ok: false, reason: 'symlink' };
  return { ok: false, reason: 'error', error: errorMessage(error) };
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
  /** Last refusal answered successfully by the API, one slot per worktree. */
  private readonly reported = new Map<string, { reason: ThreadSpecRefusedReason; bytes?: number }>();
  /** R-L1: the refusals already warned about, so a spec that stays too large or unstorable warns once, not every turn. */
  private readonly warned = new Set<string>();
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
      opened = await openSpecForUpload(target.dir, target.feature, THREAD_SPEC_MAX_BYTES, this.options.host);
    } catch (error) {
      this.options.log.warn('thread spec could not be read', { ...fields, error: errorMessage(error) });
      return;
    }
    if (!opened.ok) {
      this.logRefusal(opened, fields, target);
      if (opened.reason === 'too-large') await this.reportRefusal(target, 'too_large', opened.bytes);
      else if (opened.reason === 'symlink' || opened.reason === 'not-file' || opened.reason === 'refused-path') {
        await this.reportRefusal(target, 'unreadable');
      }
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
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    if (!isStorableRecordText(content)) {
      this.warnOnce(target, `not-storable:${sha256}`, 'thread spec is not storable text', fields);
      await this.reportRefusal(target, 'not_text', bytes.byteLength);
      return;
    }
    const key = target.repoId ?? '';
    if (!force && this.acknowledged.get(key) === sha256) return;
    try {
      const answer = await this.options.upload({
        jobId: this.options.jobId, leaseEpoch: this.options.leaseEpoch, sha256, content,
        ...(target.repoId === undefined ? {} : { repoId: target.repoId }),
      });
      this.reported.delete(key);
      if (answer.ok) {
        this.acknowledged.set(key, sha256);
        return;
      }
      // Branch fix B2: the refused upload is the API's newest verdict on this worktree, so a spec later restored to
      // a previously acknowledged hash must be uploaded again — its accepted upload clears the stored refusal.
      this.acknowledged.delete(key);
      this.options.log.warn('thread spec upload refused', { ...fields, reason: answer.reason, sha256 });
    } catch (error) {
      this.options.log.warn('thread spec upload failed', { ...fields, error: errorMessage(error) });
    }
  }

  /** Reports a distinct refusal until the API acknowledges it; failures never interrupt this pass chain. */
  private async reportRefusal(target: ThreadSpecTarget, reason: ThreadSpecRefusedReason, bytes?: number): Promise<void> {
    const report = this.options.report;
    if (report === undefined) return;
    const key = target.repoId ?? '';
    // Branch fix B3: a count the API's `Int` column cannot hold would make the whole report a 400 and hide the
    // refusal for good. Omit it instead, so the API records the refusal and the panel shows the size-less notice.
    const reportedBytes = bytes !== undefined && Number.isInteger(bytes) && bytes >= 0 && bytes <= THREAD_SPEC_REFUSAL_MAX_BYTES
      ? bytes
      : undefined;
    const previous = this.reported.get(key);
    if (previous?.reason === reason && previous.bytes === reportedBytes) return;
    try {
      const answer = await report({
        jobId: this.options.jobId,
        leaseEpoch: this.options.leaseEpoch,
        ...(target.repoId === undefined ? {} : { repoId: target.repoId }),
        reason,
        ...(reportedBytes === undefined ? {} : { bytes: reportedBytes }),
      });
      if (!answer.ok) return;
      this.reported.set(key, { reason, ...(reportedBytes === undefined ? {} : { bytes: reportedBytes }) });
      this.acknowledged.delete(key);
    } catch (error) {
      // #702 R-L4: name the cause, as the upload path's warning does.
      this.options.log.warn('thread spec refusal report failed', {
        jobId: this.options.jobId,
        feature: target.feature,
        ...(target.repoId === undefined ? {} : { repoId: target.repoId }),
        error: errorMessage(error),
      });
    }
  }

  /** R-L1: warns once per (worktree, reason and size or hash) for this job; a changed spec warns again. */
  private warnOnce(target: ThreadSpecTarget, reason: string, message: string, fields: Record<string, unknown>): void {
    const key = `${target.repoId ?? ''}:${reason}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.options.log.warn(message, fields);
  }

  /** One warning per refusal reason, worded for the operator reading the runner log. */
  private logRefusal(opened: Extract<OpenSpecResult, { ok: false }>, fields: Record<string, unknown>, target: ThreadSpecTarget): void {
    switch (opened.reason) {
      case 'refused-path':
        this.options.log.warn('thread spec path refused', { ...fields, ...(opened.error === undefined ? {} : { error: opened.error }) });
        return;
      case 'missing':
        // R-L1: a worktree with no spec yet is the ordinary state, not a problem to warn about every turn.
        this.options.log.debug('thread spec is missing', fields);
        return;
      case 'symlink':
        this.options.log.warn('thread spec path contains a symlink', fields);
        return;
      case 'not-file':
        this.options.log.warn('thread spec is not a regular file', fields);
        return;
      case 'too-large':
        this.warnOnce(target, `too-large:${opened.bytes ?? 0}`, 'thread spec is too large to upload', { ...fields, bytes: opened.bytes ?? 0 });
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
