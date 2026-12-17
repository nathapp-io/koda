import type { ThreadWorktreeAssign } from '@nathapp/fleet-protocol';
import type { RepoCredentialProvider } from '../credentials/broker';
import { sanitizeDiagnostic } from '../diagnostics';
import { errorMessage } from '../errors';
import type { Git } from '../executor/git';
import type { JobRow } from '../journal/types';
import type { Logger } from '../logger';
import { repoDirFor } from '../paths/safe-segment';
import type { RepoMutex } from '../supervisor/repo-mutex';
import { threadProjectWorktreeDir } from './thread-paths';
import {
  prepareThreadWorktree, writeThreadMeta,
  type PrepareThreadWorktreeInput, type ThreadWorktreeIdentity, type ThreadWorktreeResult,
} from './thread-worktree';

/** What a PROJECT session needs from the repository credentials: one per worktree, released when it is prepared. */
export type ProjectWorktreeCredentials = Pick<RepoCredentialProvider, 'acquireRepo' | 'releaseRepo'>;

export interface PrepareProjectWorktreesInput {
  readonly git: Git;
  readonly mutex: Pick<RepoMutex, 'acquire'>;
  readonly credentials: ProjectWorktreeCredentials;
  readonly row: JobRow;
  readonly homeDir: string;
  readonly workspaceRoot: string;
  readonly threadId: string;
  readonly identity: ThreadWorktreeIdentity;
  /** `thread.worktrees` of the ASSIGN, already validated by the assign parser. */
  readonly worktrees: readonly ThreadWorktreeAssign[];
  readonly allowLocalCloneUrls?: boolean;
  readonly isCancelled?: () => boolean;
  /** Operator lines only: a worktree that cannot be prepared is told to the agent through `list_repos`. */
  readonly log?: Pick<Logger, 'warn'>;
  /** The one-worktree step; production's `prepareThreadWorktree`, a spec's double. */
  readonly prepareWorktree?: (input: PrepareThreadWorktreeInput) => Promise<ThreadWorktreeResult>;
}

/** One worktree this session can use. */
export interface ProjectWorktreeEntry {
  /** `owner/name`, as the agent names the repository. */
  readonly repo: string;
  readonly repoId: string;
  /** The shared clone of the repository the worktree is registered in. */
  readonly repoDir: string;
  /** `threads/<id>/project/worktrees/<owner>/<name>`. */
  readonly dir: string;
}

/** One worktree this session could not prepare: `list_repos` reports it, and the rest stay usable. */
export interface ProjectWorktreeFailure {
  /** `owner/name`, as the agent names the repository. */
  readonly repo: string;
  readonly repoId: string;
  /** Sanitized, because this text is told to the agent; the full reason goes to the operator log. */
  readonly reason: string;
}

export interface PreparedProjectWorktrees {
  readonly worktrees: readonly ProjectWorktreeEntry[];
  readonly unavailable: readonly ProjectWorktreeFailure[];
}

type OneWorktree = { readonly ok: true; readonly entry: ProjectWorktreeEntry } | { readonly ok: false; readonly reason: string };

/** The clone of one worktree's repository is shared with REPO jobs of the same repository, so it takes that key. */
async function prepareOne(input: PrepareProjectWorktreesInput, worktree: ThreadWorktreeAssign): Promise<OneWorktree> {
  const { repoId, owner, name, cloneUrl, feature, baseRef } = worktree;
  let repoDir: string;
  let dir: string;
  try {
    repoDir = repoDirFor(input.workspaceRoot, owner, name);
    dir = threadProjectWorktreeDir(input.homeDir, input.threadId, owner, name);
  } catch (error) {
    return { ok: false, reason: `invalid worktree: ${errorMessage(error)}` };
  }
  try {
    let credentialHelper: string | null = null;
    try {
      const acquired = await input.credentials.acquireRepo(
        input.row, { repoId, cloneUrl },
        { wait: true, ...(input.isCancelled === undefined ? {} : { isCancelled: input.isCancelled }) },
      );
      if (!acquired.ok) return { ok: false, reason: `token: ${acquired.reason}` };
      credentialHelper = acquired.credentials.helper;
    } catch {
      // Never surface a credential-bearing exception: the agent hears a fixed reason, the operator the fact.
      return { ok: false, reason: 'token: acquisition failed' };
    }
    const prepare = input.prepareWorktree ?? prepareThreadWorktree;
    const result = await prepare({
      git: input.git,
      mutex: input.mutex,
      // The clone is per repository, so the mutex key is too — a REPO job of the same repository shares it.
      repoKey: `${owner}/${name}`,
      repoDir,
      cloneUrl,
      identity: input.identity,
      credentialHelper,
      homeDir: input.homeDir,
      threadId: input.threadId,
      baseRef,
      feature,
      dir,
      ...(input.allowLocalCloneUrls === undefined ? {} : { allowLocalCloneUrls: input.allowLocalCloneUrls }),
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    return { ok: true, entry: { repo: `${owner}/${name}`, repoId, repoDir, dir } };
  } finally {
    // A refused acquisition can still own a wanted token and its socket, so the release is unconditional.
    try {
      await input.credentials.releaseRepo(input.row, repoId);
    } catch (error) {
      input.log?.warn('project worktree credential release failed', { jobId: input.row.jobId, repoId, error: errorMessage(error) });
    }
  }
}

/**
 * US-011: prepare every worktree a PROJECT session's ASSIGN carries, each with its own repository's credential, over
 * the shared clone of that repository, and record them in `thread.json`.
 *
 * A worktree that cannot be prepared does not fail the session: it is reported to the agent by `list_repos` and the
 * others stay usable. A cancelled session stops preparing the rest — the run ends CANCELLED, not with a list of
 * worktrees nothing will use.
 */
export async function prepareProjectWorktrees(input: PrepareProjectWorktreesInput): Promise<PreparedProjectWorktrees> {
  const worktrees: ProjectWorktreeEntry[] = [];
  const unavailable: ProjectWorktreeFailure[] = [];
  for (const worktree of input.worktrees) {
    if (input.isCancelled?.() === true) break;
    const result = await prepareOne(input, worktree);
    if (result.ok) {
      worktrees.push(result.entry);
      continue;
    }
    // The agent is told a sanitized reason; the operator keeps the full one.
    input.log?.warn('project worktree unavailable', {
      jobId: input.row.jobId, threadId: input.threadId, repo: `${worktree.owner}/${worktree.name}`, reason: result.reason,
    });
    unavailable.push({ repo: `${worktree.owner}/${worktree.name}`, repoId: worktree.repoId, reason: sanitizeDiagnostic(result.reason) });
  }
  await writeThreadMeta(input.homeDir, input.threadId, {
    worktrees: worktrees.map(({ repoId, repoDir, dir }) => ({ repoId, repoDir, dir })),
  });
  return { worktrees, unavailable };
}
