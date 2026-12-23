import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isThreadMockPath, isThreadMockSlug, threadMockPath,
  type ThreadMockRef, type ThreadMockSet, type ThreadMockSkipReason,
} from '@nathapp/fleet-protocol';

export type ThreadMockSyncResult =
  | { ok: true; paths: string[] }
  | { ok: false; reason: Exclude<ThreadMockSkipReason, 'unsupported' | 'not_committed'> };

export interface SyncThreadMocksInput {
  readonly worktree: string;
  readonly feature: string;
  readonly set: ThreadMockSet;
  readonly fetch: (ref: ThreadMockRef) => Promise<Uint8Array>;
  readonly signal?: AbortSignal;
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
): Pick<SyncThreadMocksInput, 'set' | 'fetch'> {
  return {
    set,
    fetch: async (ref) => {
      if (fetcher === undefined) throw new Error('no mock transport');
      return fetcher.fetch({ jobId: job.jobId, leaseEpoch: job.leaseEpoch, mockId: ref.id, version: ref.version });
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

/** Writes every file under a temporary name first, so a full disk fails before any mock is replaced. */
async function writeAll(directory: string, files: ReadonlyArray<{ name: string; bytes: Uint8Array }>): Promise<void> {
  const staged = files.map((file) => ({ ...file, temp: join(directory, `.${file.name}.${randomUUID()}.tmp`) }));
  try {
    for (const file of staged) await writeFile(file.temp, file.bytes, { flag: 'wx' });
    for (const file of staged) await rename(file.temp, join(directory, file.name));
  } finally {
    await Promise.all(staged.map((file) => rm(file.temp, { force: true })));
  }
}

/** Removes the regular `<slug>.html` files the set does not name; every other entry stays. */
async function removeStale(directory: string, keep: ReadonlySet<string>): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const { name } = entry;
    if (!entry.isFile() || keep.has(name) || !name.endsWith('.html') || !isThreadMockSlug(name.slice(0, -'.html'.length))) continue;
    await rm(join(directory, name), { force: true });
  }
}

/**
 * mock-publish: makes `.nax/features/<feature>/mocks` hold exactly the set. Every file is read and checked against
 * its recorded length and sha256 before the worktree is touched, so `ok: false` means nothing changed. A filesystem
 * error while writing is thrown.
 */
export async function syncThreadMocks(input: SyncThreadMocksInput): Promise<ThreadMockSyncResult> {
  const { worktree, feature, set } = input;
  const paths = set.mocks.map((ref) => threadMockPath(feature, ref.slug));
  const probe = threadMockPath(feature, 'x');
  if (!isThreadMockPath(probe, feature) || !set.mocks.every((ref) => isThreadMockSlug(ref.slug))) return { ok: false, reason: 'unsafe_path' };
  const segments = probe.split('/').slice(0, -1);
  if (!await isSafeTarget(worktree, segments, paths)) return { ok: false, reason: 'unsafe_path' };

  const files: Array<{ name: string; bytes: Uint8Array }> = [];
  for (const ref of set.mocks) {
    if (input.signal?.aborted === true) return { ok: false, reason: 'fetch_failed' };
    let bytes: Uint8Array;
    try {
      bytes = await input.fetch(ref);
    } catch {
      return { ok: false, reason: 'fetch_failed' };
    }
    if (bytes.byteLength !== ref.bytes || createHash('sha256').update(bytes).digest('hex') !== ref.sha256) {
      return { ok: false, reason: 'checksum_mismatch' };
    }
    files.push({ name: `${ref.slug}.html`, bytes });
  }

  // The reads take time: the chain is checked again right before it is written through.
  if (!await isSafeTarget(worktree, segments, paths)) return { ok: false, reason: 'unsafe_path' };
  const directory = join(worktree, ...segments);
  if (files.length === 0 && await lstatOrNull(directory) === null) return { ok: true, paths };
  await mkdir(directory, { recursive: true });
  await writeAll(directory, files);
  await removeStale(directory, new Set(files.map((file) => file.name)));
  return { ok: true, paths };
}
