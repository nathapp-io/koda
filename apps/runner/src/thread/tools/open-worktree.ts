import type { ThreadOpenWorktreeResponse } from '@nathapp/fleet-protocol';
import type { RepoCredentialProvider } from '../../credentials/broker';
import { sanitizeDiagnostic } from '../../diagnostics';
import { errorMessage } from '../../errors';
import { prepareProjectWorktrees, type PrepareProjectWorktreesInput, type ProjectWorktreeSet } from '../project-worktrees';
import { cleanThreadWorktree } from '../../supervisor/assign-parser';
import { fieldOf, InvalidToolInput, refused, refuseInvalidInput } from './shared';
import type { ThreadTool, ThreadToolResult } from './types';

/** The open route, as the tool calls it: production is `ServerClient.openThreadWorktree`, fenced by the job's lease. */
export type OpenThreadWorktreeFn = (args: {
  jobId: string;
  leaseEpoch: number;
  repo: string;
  feature: string;
  baseRef?: string;
  /** US-006: aborts when the session closes or the turn is cancelled, so the request stops with it. */
  signal?: AbortSignal;
}) => Promise<ThreadOpenWorktreeResponse>;

/** US-012: the credential seams an open needs — the acquire and release of a preparation, plus the token drop. */
export type OpenWorktreeCredentials = Pick<RepoCredentialProvider, 'acquireRepo' | 'releaseRepo' | 'dropRepo'>;

/**
 * US-012: everything `koda_open_worktree` needs. US-011's preparation of one worktree, over the session's own
 * repository state, plus the route and the live worktree set the code tools read.
 * US-006: the abort signal is not part of the context — the turn's comes from each `run` call, and the session's is
 * `sessionSignal`, so one context serves every turn and the two are combined per open.
 */
export interface OpenWorktreeToolContext extends Omit<PrepareProjectWorktreesInput, 'worktrees' | 'credentials' | 'keep' | 'signal'> {
  readonly credentials: OpenWorktreeCredentials;
  /** The session's current worktree set: a new set that includes an opened worktree replaces it. */
  readonly worktrees: ProjectWorktreeSet;
  readonly openThreadWorktree: OpenThreadWorktreeFn;
  /** Aborted when the owning session closes or halts. */
  readonly sessionSignal?: AbortSignal;
}

/**
 * US-006 (R-L4): one signal that aborts when any of the given ones does — the session's or the turn's — so the API
 * call, the clone and the fetch stop together. Undefined when the caller supplied neither, so a caller with no abort
 * signals stays exactly as it was.
 */
function openSignal(signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (present.length === 0) return undefined;
  return present.length === 1 ? present[0] : AbortSignal.any(present);
}

/** A repository name the agent typed; the route refuses one it does not know, so only the shape is checked here. */
function checkRepo(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) throw new InvalidToolInput('invalid repo');
  return value;
}

function checkFeature(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 100) throw new InvalidToolInput('invalid feature');
  return value;
}

function checkBaseRef(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) throw new InvalidToolInput('invalid baseRef');
  return value;
}

async function open(ctx: OpenWorktreeToolContext, input: unknown, turnSignal?: AbortSignal): Promise<ThreadToolResult> {
  if (ctx.sessionSignal?.aborted === true || turnSignal?.aborted === true) return refused('open cancelled');
  // US-006: one signal for everything this open does, built once so the route, the clone and the fetch stop together.
  const signal = openSignal([ctx.sessionSignal, turnSignal]);
  const repo = checkRepo(fieldOf(input, 'repo'));
  const feature = checkFeature(fieldOf(input, 'feature'));
  const rawBaseRef = fieldOf(input, 'baseRef');
  const baseRef = rawBaseRef === undefined ? undefined : checkBaseRef(rawBaseRef);

  let answer: ThreadOpenWorktreeResponse;
  try {
    answer = await ctx.openThreadWorktree({
      jobId: ctx.row.jobId, leaseEpoch: ctx.row.leaseEpoch, repo, feature,
      ...(baseRef === undefined ? {} : { baseRef }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    // A lease fence or a transport failure: the agent hears why, and the row the API may have written is left alone.
    return refused(sanitizeDiagnostic(`open worktree failed: ${errorMessage(error)}`));
  }
  // The turn ended while the route was answering: the row the API may have written is kept for the next session.
  if (signal?.aborted === true) return refused('open cancelled');
  // A domain refusal (`feature_taken`, `worktree_exists`, `repo_unknown`, …) is the route's answer, not a failure to retry.
  if (!answer.ok) return refused(sanitizeDiagnostic(`open worktree refused: ${answer.reason}`));

  const target = cleanThreadWorktree(answer.worktree, ctx.allowLocalCloneUrls ?? false);
  if (target === null || `${target.owner}/${target.name}` !== repo) {
    return refused('open worktree refused: invalid worktree');
  }
  const name = `${target.owner}/${target.name}`;
  // #692: the result names the one file koda reads as this feature's spec.
  const opened = `Opened ${name} on feat/${target.feature} at worktrees/${target.owner}/${target.name}. Its spec, if one is wanted, is .nax/features/${target.feature}/spec.md (write_doc with repo ${name}).`;
  // Already prepared in this session: nothing to prepare, and no second registration in the shared clone.
  if (ctx.worktrees.find(name) !== undefined) return { content: opened };

  // A token minted before the repository had a worktree is read-only, so this repository's cached token goes first.
  try {
    await ctx.credentials.dropRepo(ctx.row, target.repoId);
  } catch (error) {
    ctx.log?.warn('open worktree token drop failed', {
      jobId: ctx.row.jobId, repoId: target.repoId, error: errorMessage(error),
    });
  }
  // branch fix B2: `prepareProjectWorktrees` merges into `thread.json` under the per-thread write lock, so the
  // session's earlier worktrees (and a concurrent open's) stay listed without this call reading a stale snapshot.
  const prepared = await prepareProjectWorktrees({
    git: ctx.git,
    mutex: ctx.mutex,
    credentials: ctx.credentials,
    row: ctx.row,
    homeDir: ctx.homeDir,
    workspaceRoot: ctx.workspaceRoot,
    threadId: ctx.threadId,
    identity: ctx.identity,
    worktrees: [target],
    ...(ctx.allowLocalCloneUrls === undefined ? {} : { allowLocalCloneUrls: ctx.allowLocalCloneUrls }),
    ...(ctx.isCancelled === undefined ? {} : { isCancelled: ctx.isCancelled }),
    ...(signal === undefined ? {} : { signal }),
    ...(ctx.log === undefined ? {} : { log: ctx.log }),
    ...(ctx.prepareWorktree === undefined ? {} : { prepareWorktree: ctx.prepareWorktree }),
  });
  const entry = prepared.worktrees[0];
  if (entry === undefined) {
    // A preparation that failed leaves the API row: the next session of the thread prepares it again.
    return refused(sanitizeDiagnostic(`open worktree failed: ${prepared.unavailable[0]?.reason ?? 'worktree unavailable'}`));
  }
  ctx.worktrees.add(entry);
  return { content: opened };
}

/**
 * US-012: opens one more checkout of a project repository for this PROJECT session — the API records the worktree and
 * the runner prepares it on its feature branch — then hands it to `read_file`, `list_files`, `search_repo` and
 * `write_doc`. A refusal or a failed preparation is an error result naming the reason; the session goes on.
 */
export function openWorktreeTool(ctx: OpenWorktreeToolContext): ThreadTool {
  return {
    name: 'koda_open_worktree',
    description: 'Open a checkout of one project repository on a feature branch so list_files, search_repo, read_file and write_doc can read and write its live files. The repository must be one of the project\'s, named owner/name as list_repos shows it.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository as owner/name, from list_repos.' },
        feature: { type: 'string', description: 'Feature the checkout is for: its branch is feat/<feature> and its .nax/features/<feature>/ directory is writable. The feature spec is .nax/features/<feature>/spec.md.' },
        baseRef: { type: 'string', description: 'Branch or ref to start from; default the repository default branch.' },
      },
      required: ['repo', 'feature'],
      additionalProperties: false,
    },
    approval: 'never',
    // US-006: the turn's abort signal reaches the open; a caller that passes no context is unchanged.
    run: (input, context) => refuseInvalidInput(() => open(ctx, input, context?.signal)),
  };
}
