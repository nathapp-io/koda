import { resolve } from 'node:path';
import type { ThreadWorktreeAssign } from '@nathapp/fleet-protocol';
import type { RepoCredentialProvider } from '../credentials/broker';
import { sanitizeDiagnostic } from '../diagnostics';
import { errorMessage } from '../errors';
import type { Git } from '../executor/git';
import type { JobRow } from '../journal/types';
import type { Logger } from '../logger';
import { repoDirFor } from '../paths/safe-segment';
import { RepoMutex } from '../supervisor/repo-mutex';
import { threadProjectWorktreeDir } from './thread-paths';
import {
  prepareThreadWorktree, updateThreadWorktrees, withdrawThreadWorktree, worktreeRegistered,
  type PrepareThreadWorktreeInput, type ThreadMetaWorktree, type ThreadWorktreeIdentity, type ThreadWorktreeResult,
} from './thread-worktree';
import { moveThreadRecord } from './thread-records';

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
  /**
   * US-006 (R-L4): aborted when the open that asked for these worktrees is cancelled. It stops the loop like
   * `isCancelled` does, reaches the credential wait as its cancellation check, and goes on to the clone and the fetch.
   */
  readonly signal?: AbortSignal;
  /** Operator lines only: a worktree that cannot be prepared is told to the agent through `list_repos`. */
  readonly log?: Pick<Logger, 'warn'>;
  /** The one-worktree step; production's `prepareThreadWorktree`, a spec's double. */
  readonly prepareWorktree?: (input: PrepareThreadWorktreeInput) => Promise<ThreadWorktreeResult>;
}

/**
 * US-006: the caller's own check, or the open's signal — a credential wait and the loop over the worktrees both stop
 * when either says stop.
 */
function cancellationOf(input: Pick<PrepareProjectWorktreesInput, 'isCancelled' | 'signal'>): () => boolean {
  return () => input.isCancelled?.() === true || input.signal?.aborted === true;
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
  /** US-012: the feature the worktree is on (its branch is `feat/<feature>`), which bounds what `write_doc` may write. */
  readonly feature: string;
  /** US-013: the repository's clone URL, which the worktree's `origin` names — a push checks it still does. */
  readonly cloneUrl: string;
  /** US-013: the branch a published pull request of this worktree is opened against. */
  readonly baseRef: string;
  /**
   * branch fix B4: the forge the repository lives on, so a publication of this worktree opens its PR with the
   * target's own `gh` or `glab` instead of the session job's anchor repository's. Absent from an older API.
   */
  readonly provider?: 'github' | 'gitlab';
  /** The forge host the repository names, when it names one. */
  readonly host?: string;
}

/**
 * US-012: the worktrees a PROJECT session can use right now. The set is replaced wholesale, never mutated in place, so
 * a tool that read it during one call sees one consistent list and an opened worktree is visible to the next call.
 */
export class ProjectWorktreeSet {
  private current: readonly ProjectWorktreeEntry[];

  constructor(initial: readonly ProjectWorktreeEntry[] = []) {
    this.current = Object.freeze([...initial]);
  }

  entries(): readonly ProjectWorktreeEntry[] {
    return this.current;
  }

  /** The worktree of `owner/name`, as the agent names the repository. */
  find(repo: string): ProjectWorktreeEntry | undefined {
    return this.current.find((entry) => entry.repo === repo);
  }

  /** A new set holding everything this one held plus `entry`, replacing any older worktree of the same repository. */
  add(entry: ProjectWorktreeEntry): void {
    this.current = Object.freeze([...this.current.filter((other) => other.repo !== entry.repo), entry]);
  }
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
  /**
   * US-013: the repositories whose worktree preparation reported `stale` — a start on the worktree's own HEAD, which
   * the session announces so the person sees which worktree the tip did not reach.
   */
  readonly staleRepoIds: readonly string[];
}

type OneWorktree =
  | { readonly ok: true; readonly entry: ProjectWorktreeEntry; readonly stale: boolean }
  | {
    readonly ok: false;
    readonly reason: string;
    /** A registration that outlives this attempt (it predates it, or cleaning it up failed): `thread.json` keeps it. */
    readonly kept?: ThreadMetaWorktree;
    /**
     * branch fix B2: this attempt confirmed the worktree is registered nowhere (there was none, or its own leftover
     * was withdrawn), so `thread.json` drops it. Absent a credential refusal or an unusable path, which withdraw
     * nothing and must keep whatever `thread.json` already names.
     */
    readonly drop?: true;
  }

/** Whether `dir` is registered in the clone before this attempt, or null when git could not be asked. */
async function registeredBefore(
  input: PrepareProjectWorktreesInput, repoDir: string, dir: string, repoId: string,
): Promise<boolean | null> {
  try {
    return await worktreeRegistered(input.git, repoDir, dir);
  } catch (error) {
    input.log?.warn('project worktree registration check failed', { jobId: input.row.jobId, repoId, error: errorMessage(error) });
    return null;
  }
}

/**
 * US-011 (F1): what a failed attempt leaves behind. A registration this attempt made is withdrawn, so a failed
 * preparation cannot orphan a worktree in the shared clone; a registration that was already there is left alone — it
 * may hold the agent's own work — and returned, so `thread.json` still names it for the archive prune.
 */
async function leftoverRegistration(
  input: PrepareProjectWorktreesInput,
  worktree: { readonly repoId: string; readonly repoDir: string; readonly dir: string },
  registered: boolean | null,
): Promise<ThreadMetaWorktree | undefined> {
  if (registered !== false) return { repoId: worktree.repoId, repoDir: worktree.repoDir, dir: worktree.dir };
  try {
    await withdrawThreadWorktree(input.git, worktree.repoDir, worktree.dir);
    return undefined;
  } catch (error) {
    input.log?.warn('project worktree cleanup failed', {
      jobId: input.row.jobId, repoId: worktree.repoId, dir: worktree.dir, error: errorMessage(error),
    });
    return { repoId: worktree.repoId, repoDir: worktree.repoDir, dir: worktree.dir };
  }
}

/** The clone of one worktree's repository is shared with REPO jobs of the same repository, so it takes that key. */
async function prepareOne(input: PrepareProjectWorktreesInput, worktree: ThreadWorktreeAssign): Promise<OneWorktree> {
  const { repoId, owner, name, cloneUrl, feature, baseRef, provider, host } = worktree;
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
      // US-006: the credential wait stops on the open's signal too, so a cancelled open does not hold a wanted token.
      const acquired = await input.credentials.acquireRepo(
        input.row, { repoId, cloneUrl },
        { wait: true, isCancelled: cancellationOf(input) },
      );
      if (!acquired.ok) return { ok: false, reason: `token: ${acquired.reason}` };
      credentialHelper = acquired.credentials.helper;
    } catch {
      // Never surface a credential-bearing exception: the agent hears a fixed reason, the operator the fact.
      return { ok: false, reason: 'token: acquisition failed' };
    }
    const prepare = input.prepareWorktree ?? prepareThreadWorktree;
    // Read before the attempt: only a registration this attempt makes may be withdrawn on failure.
    const registered = await registeredBefore(input, repoDir, dir, repoId);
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
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (!result.ok) {
      const kept = await leftoverRegistration(input, { repoId, repoDir, dir }, registered);
      return {
        ok: false, reason: result.reason,
        ...(kept === undefined ? { drop: true as const } : { kept }),
      };
    }
    return {
      ok: true,
      entry: {
        repo: `${owner}/${name}`, repoId, repoDir, dir, feature, cloneUrl, baseRef,
        ...(provider === undefined ? {} : { provider }),
        ...(host === undefined ? {} : { host }),
      },
      stale: result.stale === true,
    };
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
 * branch fix B2: one worktree's preparation, its failure cleanup and its `thread.json` update run one at a time per
 * (home, thread, repository). Without this, a failed attempt that found nothing registered records its repository
 * "gone" and, after a pause during credential release, deletes the entry a concurrent successful open of the same
 * repository just wrote — leaving git registering a worktree `thread.json` no longer names. Different repositories
 * of a thread still prepare in parallel, and the metadata write itself stays serialized by `updateThreadWorktrees`.
 */
const preparationLocks = new RepoMutex();

const preparationKey = (homeDir: string, threadId: string, repoId: string): string =>
  `${resolve(homeDir)}\u0000${threadId}\u0000${repoId}`;

/**
 * US-011: prepare every worktree a PROJECT session's ASSIGN carries, each with its own repository's credential, over
 * the shared clone of that repository, and record them in `thread.json`.
 *
 * A worktree that cannot be prepared does not fail the session: it is reported to the agent by `list_repos` and the
 * others stay usable. A cancelled session stops preparing the rest — the run ends CANCELLED, not with a list of
 * worktrees nothing will use.
 *
 * `thread.json` names every worktree the thread has registered: the ones this attempt prepared, any whose
 * registration outlived a failed attempt (US-011 F1), and every registration this attempt did not touch (branch fix
 * B2) — the write is a merged read-modify-write, so a credential timeout or a concurrent open never drops a
 * registration the archive prune still has to withdraw.
 */
export async function prepareProjectWorktrees(input: PrepareProjectWorktreesInput): Promise<PreparedProjectWorktrees> {
  const worktrees: ProjectWorktreeEntry[] = [];
  const unavailable: ProjectWorktreeFailure[] = [];
  const staleRepoIds: string[] = [];
  // Before anything is registered in a clone: what cannot be recorded is not prepared.
  await moveThreadRecord(input.homeDir, input.threadId);
  for (const worktree of input.worktrees) {
    if (cancellationOf(input)()) break;
    const release = await preparationLocks.acquire(preparationKey(input.homeDir, input.threadId, worktree.repoId));
    try {
      const result = await prepareOne(input, worktree);
      if (result.ok) {
        const entry = result.entry;
        worktrees.push(entry);
        if (result.stale) staleRepoIds.push(entry.repoId);
        await updateThreadWorktrees(input.homeDir, input.threadId, (current) => {
          const next = new Map(current.map((item) => [item.repoId, item]));
          next.set(entry.repoId, {
            repoId: entry.repoId, repoDir: entry.repoDir, dir: entry.dir, lastUsedAt: Date.now(),
          });
          return [...next.values()];
        });
        continue;
      }
      const kept = result.kept;
      if (kept !== undefined) {
        await updateThreadWorktrees(input.homeDir, input.threadId, (current) => {
          const next = new Map(current.map((item) => [item.repoId, item]));
          const existing = next.get(kept.repoId);
          next.set(kept.repoId, {
            ...kept,
            ...(existing?.lastUsedAt === undefined ? {} : { lastUsedAt: existing.lastUsedAt }),
          });
          return [...next.values()];
        });
      } else if (result.drop === true) {
        await updateThreadWorktrees(input.homeDir, input.threadId, (current) =>
          current.filter((item) => item.repoId !== worktree.repoId));
      }
      // The agent is told a sanitized reason; the operator keeps the full one.
      input.log?.warn('project worktree unavailable', {
        jobId: input.row.jobId, threadId: input.threadId, repo: `${worktree.owner}/${worktree.name}`, reason: result.reason,
      });
      unavailable.push({ repo: `${worktree.owner}/${worktree.name}`, repoId: worktree.repoId, reason: sanitizeDiagnostic(result.reason) });
    } finally {
      release();
    }
  }
  return { worktrees, unavailable, staleRepoIds };
}
