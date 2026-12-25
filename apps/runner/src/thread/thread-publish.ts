import { lstat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { GitIdentity, ThreadMockSet, ThreadMockSkipReason, ThreadPublishFailReason } from '@nathapp/fleet-protocol';
import { isAllowedThreadDocPath, isThreadMockPath, threadMockPath } from '@nathapp/fleet-protocol';
import { sanitizeDiagnostic } from '../diagnostics';
import type { Git } from '../executor/git';
import type { RepoMutex } from '../supervisor/repo-mutex';
import { otherThreadsMocks } from './mocks/thread-mock-owner';
import { syncThreadMocks, type SyncThreadMocksInput, type ThreadMockChanges, type ThreadMockSyncResult } from './mocks/thread-mock-sync';
import { THREAD_SPEC_MAX_BYTES } from './thread-spec-upload';
import { publishedLineFits, worstCaseThreadPr } from './thread-published-line';

export const PUBLISH_GIT_TIMEOUT_MS = 60_000;
const ZERO_SHA = '0'.repeat(40);

export interface PublishThreadDocsInput {
  readonly git: Git;
  readonly mutex: Pick<RepoMutex, 'acquire' | 'isLocked'>;
  readonly repoKey: string;
  readonly worktree: string;
  readonly feature: string;
  readonly threadId: string;
  readonly title: string;
  readonly identity: GitIdentity;
  readonly mode: 'read' | 'ask' | 'full';
  readonly reservePr?: boolean;
  /** PROJECT results name their repository; reserve its serialized bytes before committing. */
  readonly repoId?: string;
  /** mock-publish: the approved mocks to write before committing; absent, the mocks directory is not touched. */
  readonly mocks?: Pick<SyncThreadMocksInput, 'set' | 'fetch' | 'signal'>;
}
export type PublishThreadDocsResult =
  | {
    ok: true; sha: string; paths: string[]; ignored: string[]; specPresent: boolean; specSha256?: string;
    /** The digest of the set that was sent; `mockSkip` rides beside it when that set is not in the commit. */
    mockSetSha256?: string; mockSkip?: ThreadMockSkipReason;
  }
  | { ok: false; reason: ThreadPublishFailReason; detail?: string };

const detailOf = (error: unknown): string => sanitizeDiagnostic(error instanceof Error ? error.message : String(error));

/**
 * US-004: the SHA-256 of the spec the commit carries, read from the commit itself so the panel can match it to a
 * stored version. `undefined` when the blob cannot be read or is larger than the uploader would send: the
 * publication still succeeded, and a line without the hash is one the API accepts.
 *
 * R-L2: the raw bytes are collected (at most `THREAD_SPEC_MAX_BYTES` plus one probe byte, so a huge committed spec is
 * never buffered) and decoded exactly as the uploader decodes the file, so a leading BOM is kept and both sides hash
 * the same text.
 */
async function committedSpecSha256(
  git: Git, sha: string, feature: string, options: { cwd: string; timeoutMs: number },
): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  const onStdout = (chunk: Uint8Array): boolean => {
    chunks.push(Buffer.from(chunk));
    size += chunk.byteLength;
    return size <= THREAD_SPEC_MAX_BYTES;
  };
  try {
    const shown = await git.run(['show', `${sha}:.nax/features/${feature}/spec.md`], { ...options, onStdout });
    if (shown.code !== 0 || shown.stdoutStopped === true) return undefined;
    // An injected Git may still answer with buffered stdout instead of calling `onStdout`.
    if (size === 0 && shown.stdout !== '') chunks.push(Buffer.from(shown.stdout, 'utf8'));
    const bytes = Buffer.concat(chunks);
    if (bytes.byteLength > THREAD_SPEC_MAX_BYTES) return undefined;
    return createHash('sha256').update(bytes.toString('utf8'), 'utf8').digest('hex');
  } catch {
    return undefined;
  }
}

/** mock-publish: whether every file of the set is in the commit; an ignored path is written but never committed. */
async function commitHasMocks(
  git: Git, sha: string, feature: string, set: ThreadMockSet, options: { cwd: string; timeoutMs: number },
): Promise<boolean> {
  for (const ref of set.mocks) {
    const found = await git.run(['cat-file', '-e', `${sha}:${threadMockPath(feature, ref.slug)}`], options);
    if (found.code !== 0) return false;
  }
  return true;
}

interface DirtyEntry { readonly path: string; readonly untracked: boolean }
type GitOptions = { readonly cwd: string; readonly timeoutMs: number };

async function dirtyEntries(git: Git, options: GitOptions): Promise<DirtyEntry[]> {
  const status = await git.ok(['status', '--porcelain', '-z', '--untracked-files=all'], options);
  const entries = status.split('\0');
  const dirty: DirtyEntry[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    dirty.push({ path: entry.slice(3), untracked: entry.startsWith('??') });
    if (entry[0] === 'R' || entry[1] === 'R' || entry[0] === 'C' || entry[1] === 'C') index += 1;
  }
  return dirty;
}

/** Which mode-independent paths a publication stages: the allowed docs, and the mocks once their sync succeeded. */
function isPublishable(path: string, feature: string, withMocks: boolean): boolean {
  return isAllowedThreadDocPath(path, feature) || (withMocks && isThreadMockPath(path, feature));
}

/** The dirty paths split into what the publication stages and what it only reports, both sorted. */
async function sortDirty(
  input: PublishThreadDocsInput, dirty: readonly string[], withMocks: boolean,
): Promise<{ paths: string[]; ignored: string[] }> {
  const paths: string[] = [];
  const ignored: string[] = [];
  for (const path of dirty) {
    let regular = false;
    const publishable = isPublishable(path, input.feature, withMocks);
    if (input.mode !== 'read' || publishable) {
      // #693: a tracked doc that delete_doc removed is staged as a removal. Only allowlisted doc and mock paths: a
      // deleted code file stays in `ignored`, as before delete_doc existed.
      try {
        regular = (await lstat(join(input.worktree, path))).isFile();
      } catch (error) {
        regular = isMissing(error) && publishable;
      }
    }
    (regular ? paths : ignored).push(path);
  }
  return { paths: paths.sort(), ignored: ignored.sort() };
}

function lineFits(input: PublishThreadDocsInput, paths: readonly string[], ignored: readonly string[]): boolean {
  return publishedLineFits(paths, ignored, input.reservePr ? worstCaseThreadPr() : undefined, input.repoId, input.mocks !== undefined);
}

/**
 * mock-publish: whether the line still fits once the sync has made its changes, asked before the sync writes. An
 * untracked file it removes leaves the status; every other changed path joins it.
 */
async function mockChangesFit(input: PublishThreadDocsInput, changes: ThreadMockChanges, options: GitOptions): Promise<boolean> {
  const dirty = await dirtyEntries(input.git, options);
  const removed = new Set(changes.removals);
  const vanishing = new Set(dirty.filter((entry) => entry.untracked && removed.has(entry.path)).map((entry) => entry.path));
  // Another thread's mock is put back first, so a change to it is not in the publish unless `HEAD` has the change.
  const others = new Set(changes.others);
  const union = new Set([
    ...dirty.map((entry) => entry.path).filter((path) => !others.has(path)), ...changes.writes, ...changes.removals, ...changes.putBack,
  ]);
  const { paths, ignored } = await sortDirty(input, [...union].filter((path) => !vanishing.has(path)), true);
  return lineFits(input, paths, ignored);
}

/**
 * mock-publish: the paths of one publication. After a sync that did not succeed, nothing under the mocks directory is
 * staged in any mode: it may be half written or behind a symlink. Those files are listed as ignored while the line
 * has room for them, and left off it otherwise, so they never fail a publication that fits without them.
 */
async function publicationPaths(
  input: PublishThreadDocsInput, synced: ThreadMockSyncResult | undefined, options: GitOptions,
): Promise<{ paths: string[]; ignored: string[] }> {
  const dirty = (await dirtyEntries(input.git, options)).map((entry) => entry.path);
  if (synced === undefined || synced.ok) return sortDirty(input, dirty, synced?.ok === true);
  const directory = threadMockPath(input.feature, 'x').split('/').slice(0, -1).join('/');
  const isMockEntry = (path: string): boolean => path === directory || path.startsWith(`${directory}/`);
  const { paths, ignored } = await sortDirty(input, dirty.filter((path) => !isMockEntry(path)), false);
  const all = [...ignored, ...dirty.filter(isMockEntry)].sort();
  return { paths, ignored: lineFits(input, paths, all) ? all : ignored };
}

export async function publishThreadDocs(input: PublishThreadDocsInput): Promise<PublishThreadDocsResult> {
  const { git, worktree } = input;
  const options = { cwd: worktree, timeoutMs: PUBLISH_GIT_TIMEOUT_MS } as const;
  try {
    await lstat(join(worktree, '.git'));
    const [topLevel, worktreeReal] = await Promise.all([
      git.ok(['rev-parse', '--show-toplevel'], options),
      realpath(worktree),
    ]);
    if (resolve(topLevel.trim()) !== worktreeReal) return { ok: false, reason: 'no_worktree' };
  } catch {
    return { ok: false, reason: 'no_worktree' };
  }

  if (input.mutex.isLocked(input.repoKey)) return { ok: false, reason: 'repo_busy' };
  const release = await input.mutex.acquire(input.repoKey);
  try {
    // Under the publish's mutex and before `git status`, so what the sync wrote and removed is what gets staged.
    const synced = input.mocks === undefined ? undefined : await syncThreadMocks({
      ...input.mocks, worktree, feature: input.feature, admit: (changes) => mockChangesFit(input, changes, options),
      findOthers: otherThreadsMocks(git, options, input.feature, input.threadId),
    });
    const { paths, ignored } = await publicationPaths(input, synced, options);

    const head = (await git.ok(['rev-parse', 'HEAD'], options)).trim();
    const ref = `refs/heads/feat/${input.feature}`;
    const existing = await git.run(['show-ref', '--verify', '--quiet', ref], options);
    let current: string | null;
    if (existing.code === 0) current = (await git.ok(['rev-parse', ref], options)).trim();
    else if (existing.code === 1) current = null;
    else throw new Error(existing.stderr || `git show-ref failed (exit ${existing.code})`);
    if (current !== null && current !== head) return { ok: false, reason: 'branch_moved' };
    // `published` is a single protocol line: refuse an unreportable result before changing HEAD or its feature ref.
    if (!lineFits(input, paths, ignored)) {
      return { ok: false, reason: 'git_error', detail: 'publication result exceeds thread stream line limit' };
    }

    let sha = head;
    if (paths.length === 0) {
      if (current === null) {
        const updated = await git.run(['update-ref', ref, head, ZERO_SHA], options);
        if (updated.code !== 0) throw new Error(updated.stderr || `git update-ref failed (exit ${updated.code})`);
      }
    } else {
      const literalPaths = paths.map((path) => `:(literal)${path}`);
      await git.ok(['add', '--', ...literalPaths], options);
      const { name, email } = input.identity;
      const title = input.title.replace(/[\r\n]/g, ' ').slice(0, 200);
      const hasCodePath = paths.some((path) => !isPublishable(path, input.feature, synced?.ok === true));
      const message = hasCodePath
        ? `feat(${input.feature}): changes from koda thread "${title}"\n\nKoda-Thread: ${input.threadId}`
        : `docs(${input.feature}): spec from koda thread "${title}"\n\nKoda-Thread: ${input.threadId}`;
      await git.ok(['-c', `user.name=${name}`, '-c', `user.email=${email}`, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', message, '--', ...literalPaths], {
        ...options,
        env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
      });
      const newSha = (await git.ok(['rev-parse', 'HEAD'], options)).trim();
      const updated = await git.run(['update-ref', ref, newSha, current ?? ZERO_SHA], options);
      if (updated.code !== 0) {
        const reset = await git.run(['reset', '--soft', head], options);
        if (reset.code !== 0) throw new Error(reset.stderr || `git reset failed (exit ${reset.code})`);
        return { ok: false, reason: 'branch_moved' };
      }
      sha = newSha;
    }

    let mocks: { mockSetSha256?: string; mockSkip?: ThreadMockSkipReason } = {};
    if (input.mocks !== undefined && synced !== undefined) {
      const { set } = input.mocks;
      const skip = !synced.ok ? synced.reason : await commitHasMocks(git, sha, input.feature, set, options) ? undefined : 'not_committed';
      mocks = { mockSetSha256: set.sha256, ...(skip === undefined ? {} : { mockSkip: skip }) };
    }

    const spec = await git.run(['cat-file', '-e', `${sha}:.nax/features/${input.feature}/spec.md`], options);
    if (spec.code !== 0) return { ok: true, sha, paths, ignored, specPresent: false, ...mocks };
    const specSha256 = await committedSpecSha256(git, sha, input.feature, options);
    return { ok: true, sha, paths, ignored, specPresent: true, ...(specSha256 === undefined ? {} : { specSha256 }), ...mocks };
  } catch (error) {
    return { ok: false, reason: 'git_error', detail: detailOf(error) };
  } finally {
    release();
  }
}

/** #693: the path no longer exists in the worktree (ENOENT), so `git add` would stage its removal. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}
