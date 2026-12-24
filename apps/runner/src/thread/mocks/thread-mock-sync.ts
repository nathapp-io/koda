import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { FindOtherMocks } from './thread-mock-owner';
import {
  isThreadMockPath, isThreadMockSlug, threadMockPath,
  type ThreadMockRef, type ThreadMockSet, type ThreadMockSkipReason,
} from '@nathapp/fleet-protocol';

export type ThreadMockSyncResult =
  | { ok: true; paths: string[] }
  | { ok: false; reason: Exclude<ThreadMockSkipReason, 'unsupported' | 'not_committed'> };

/** The worktree-relative mock paths a sync would write (new or different bytes) and remove (stale). */
export interface ThreadMockChanges {
  readonly writes: readonly string[];
  readonly removals: readonly string[];
  /** Other threads' mocks, which are put back; those in `putBack` differ from `HEAD` once they are. */
  readonly others: readonly string[];
  readonly putBack: readonly string[];
}

export interface SyncThreadMocksInput {
  readonly worktree: string;
  readonly feature: string;
  readonly set: ThreadMockSet;
  readonly fetch: (ref: ThreadMockRef) => Promise<Uint8Array>;
  readonly signal?: AbortSignal;
  /** Asked once every file is read and before the directory is touched; `false` is `too_many_paths`. */
  readonly admit?: (changes: ThreadMockChanges) => Promise<boolean>;
  /** The feature's mocks of other threads, which stay as they are committed. Absent, every file is this thread's. */
  readonly findOthers?: FindOtherMocks;
}

/** What one mock read needs: this job epoch, so the API can fence the read. */
export interface ThreadMockFetchArgs {
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly mockId: string;
  readonly version: number;
  readonly signal?: AbortSignal;
}

/** The mock transport `daemon.ts` wires over `ServerClient.getThreadMock`. */
export interface ThreadMockFetcher {
  fetch(args: ThreadMockFetchArgs): Promise<Uint8Array>;
}

/** The set of one publication with the way to read its files; a runner wired without a fetcher reports `fetch_failed`. */
export function threadMockSource(
  set: ThreadMockSet, fetcher: ThreadMockFetcher | undefined, job: { readonly jobId: string; readonly leaseEpoch: number },
  signal?: AbortSignal,
): Pick<SyncThreadMocksInput, 'set' | 'fetch' | 'signal'> {
  const aborting = signal === undefined ? {} : { signal };
  return {
    set,
    ...aborting,
    fetch: async (ref) => {
      if (fetcher === undefined) throw new Error('no mock transport');
      return fetcher.fetch({ jobId: job.jobId, leaseEpoch: job.leaseEpoch, mockId: ref.id, version: ref.version, ...aborting });
    },
  };
}

async function lstatOrNull(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Whether every component of the mocks directory that exists is a real directory, and every target that exists is a
 * regular file. A symlink is neither, so nothing is ever written or removed through one.
 */
async function isSafeTarget(worktree: string, segments: readonly string[], targets: readonly string[]): Promise<boolean> {
  let path = worktree;
  for (const segment of segments) {
    path = join(path, segment);
    const info = await lstatOrNull(path);
    if (info === null) return true;
    if (!info.isDirectory()) return false;
  }
  for (const target of targets) {
    const info = await lstatOrNull(join(worktree, target));
    if (info !== null && !info.isFile()) return false;
  }
  return true;
}

/** The check right before writing through the chain: as `isSafeTarget`, and the directory still inside the worktree. */
async function isStillSafe(worktree: string, segments: readonly string[], targets: readonly string[]): Promise<boolean> {
  if (!await isSafeTarget(worktree, segments, targets)) return false;
  const directory = join(worktree, ...segments);
  if (await lstatOrNull(directory) === null) return true;
  const [root, inside] = await Promise.all([realpath(worktree), realpath(directory)]);
  return inside.startsWith(`${root}${sep}`);
}

const TEMP_NAME = /^\.(.+)\.html\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

const tempNameOf = (name: string): string => `.${name}.${randomUUID()}.tmp`;

/** The regular files of the directory; a directory that does not exist has none. */
async function regularFiles(directory: string): Promise<string[]> {
  if (await lstatOrNull(directory) === null) return [];
  return (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
}

/** Best effort: a temporary file an interrupted sync left behind. One that cannot be removed stays. */
async function removeLeftovers(directory: string): Promise<void> {
  for (const name of await regularFiles(directory)) {
    if (!isThreadMockSlug(TEMP_NAME.exec(name)?.[1])) continue;
    await rm(join(directory, name), { force: true }).catch(() => undefined);
  }
}

interface MockFile { readonly name: string; readonly path: string; readonly bytes: Uint8Array }
interface MockPlan { readonly writes: readonly MockFile[]; readonly removals: readonly { name: string; path: string }[] }

/**
 * The files whose bytes differ from the set, and the regular `<slug>.html` files that neither the set nor `others`,
 * the paths of other threads, name.
 */
async function planChanges(
  worktree: string, segments: readonly string[], files: readonly MockFile[], others: readonly string[],
): Promise<MockPlan> {
  const existing = new Set(await regularFiles(join(worktree, ...segments)));
  const writes: MockFile[] = [];
  for (const file of files) {
    // A file that cannot be read counts as different: writing it then says whether the directory works.
    const current = existing.has(file.name) ? await readFile(join(worktree, file.path)).catch(() => null) : null;
    if (current === null || !current.equals(file.bytes)) writes.push(file);
  }
  const keep = new Set([...files.map((file) => file.name), ...others.map((path) => path.slice(path.lastIndexOf('/') + 1))]);
  const removals = [...existing]
    .filter((name) => !keep.has(name) && name.endsWith('.html') && isThreadMockSlug(name.slice(0, -'.html'.length)))
    .sort()
    .map((name) => ({ name, path: [...segments, name].join('/') }));
  return { writes, removals };
}

/**
 * Writes every changed file under a temporary name first, so a full disk fails before any mock is replaced, then
 * renames them and removes the stale ones. Answers false when the directory chain stopped being safe on the way.
 */
async function applyPlan(worktree: string, segments: readonly string[], targets: readonly string[], plan: MockPlan): Promise<boolean> {
  if (plan.writes.length === 0 && plan.removals.length === 0) return true;
  if (!await isStillSafe(worktree, segments, targets)) return false;
  const directory = join(worktree, ...segments);
  await mkdir(directory, { recursive: true });
  const staged = plan.writes.map((file) => ({ ...file, temp: join(directory, tempNameOf(file.name)) }));
  try {
    for (const file of staged) await writeFile(file.temp, file.bytes, { flag: 'wx' });
    if (!await isStillSafe(worktree, segments, targets)) return false;
    for (const file of staged) await rename(file.temp, join(directory, file.name));
    if (!await isStillSafe(worktree, segments, targets)) return false;
    for (const stale of plan.removals) await rm(join(directory, stale.name), { force: true });
    return true;
  } finally {
    await Promise.all(staged.map((file) => rm(file.temp, { force: true }).catch(() => undefined)));
  }
}

const refused = (reason: Extract<ThreadMockSyncResult, { ok: false }>['reason']): ThreadMockSyncResult => ({ ok: false, reason });

/** A filesystem error in one step of the sync is its `write_failed` answer, never a failed publish. */
async function writeFailedOnError<T>(step: () => Promise<T>): Promise<{ value: T } | null> {
  try {
    return { value: await step() };
  } catch {
    return null;
  }
}

/**
 * mock-publish: makes this thread's part of `.nax/features/<feature>/mocks` exactly the set: a file of its own that the
 * set does not name goes, and one another thread committed stays as committed. Every file is read and checked against
 * its recorded length and sha256, and `admit` is asked, before the worktree is touched, so `ok: false` means the
 * mocks did not change (only this writer's leftover temporary files may be gone, and other threads' mocks be back as
 * they were). The one exception: a filesystem
 * error, or a directory chain that stops being safe, after the first rename can leave the set partly written; the
 * publication then keeps the directory out of its commit.
 */
export async function syncThreadMocks(input: SyncThreadMocksInput): Promise<ThreadMockSyncResult> {
  const { worktree, feature, set } = input;
  const paths = set.mocks.map((ref) => threadMockPath(feature, ref.slug));
  const probe = threadMockPath(feature, 'x');
  if (!isThreadMockPath(probe, feature) || !set.mocks.every((ref) => isThreadMockSlug(ref.slug))) return refused('unsafe_path');
  const segments = probe.split('/').slice(0, -1);

  const checked = await writeFailedOnError(async () => {
    if (!await isSafeTarget(worktree, segments, [])) return false;
    await removeLeftovers(join(worktree, ...segments));
    return isSafeTarget(worktree, segments, paths);
  });
  if (checked === null) return refused('write_failed');
  if (!checked.value) return refused('unsafe_path');

  const files: MockFile[] = [];
  for (const ref of set.mocks) {
    if (input.signal?.aborted === true) return refused('fetch_failed');
    let bytes: Uint8Array;
    try {
      bytes = await input.fetch(ref);
    } catch {
      return refused('fetch_failed');
    }
    if (bytes.byteLength !== ref.bytes || createHash('sha256').update(bytes).digest('hex') !== ref.sha256) return refused('checksum_mismatch');
    files.push({ name: `${ref.slug}.html`, path: threadMockPath(feature, ref.slug), bytes });
  }

  // The reads take time: the chain is checked again before anything in it is read or written.
  const planned = await writeFailedOnError(async () => {
    if (!await isStillSafe(worktree, segments, paths)) return null;
    const others = await input.findOthers?.(new Set(paths), input.signal);
    return { ...await planChanges(worktree, segments, files, others?.paths ?? []), others };
  });
  if (planned === null) return refused('write_failed');
  const plan = planned.value;
  if (plan === null) return refused('unsafe_path');

  const changes = {
    writes: plan.writes.map((file) => file.path), removals: plan.removals.map((file) => file.path),
    others: plan.others?.paths ?? [], putBack: plan.others?.changed ?? [],
  };
  if (input.admit !== undefined && !await input.admit(changes)) return refused('too_many_paths');

  const applied = await writeFailedOnError(async () => {
    await plan.others?.restore();
    return applyPlan(worktree, segments, paths, plan);
  });
  if (applied === null) return refused('write_failed');
  return applied.value ? { ok: true, paths } : refused('unsafe_path');
}
