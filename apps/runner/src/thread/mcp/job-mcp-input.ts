import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { ProviderOAuthKeyAnswer } from '../../credentials/provider-key-cache';
import { errorMessage } from '../../errors';
import type { Git } from '../../executor/git';
import type { ThreadProviderKeys } from '../session-factory';
import { readRepoMcp as defaultReadRepoMcp, type ReadRepoMcpInput, type RepoMcp } from './repo-mcp';
import type { ThreadMcpInput } from './session-mcp';

/**
 * thread-mcp US-015: the repository reader as a seam. The input is re-spelled as an anonymous object type for the
 * same reason `thread-job-run.ts` re-spells its other seams — an interface carries no implicit index signature, so a
 * test double typed with a plain record would be refused, while the shape is unchanged.
 */
export type RepoMcpReader = (input: { [K in keyof ReadRepoMcpInput]: ReadRepoMcpInput[K] }) => Promise<RepoMcp>;

/** What a thread job's MCP input is built from. */
export interface JobMcpInputArgs {
  /** The ASSIGN's thread block: the project's servers, the mode and the kind. */
  readonly thread: ThreadAssign;
  /** The directory the session opens on — the repository directory a REPO thread's config is read from. */
  readonly worktree: string;
  /** `row.assign.ref`: the commit the repository's MCP config and lock are read at (US-011). */
  readonly baseRef: string;
  readonly git: Git;
  /** This epoch's provider keys, or `undefined` when the runner serves none (no vault, or a socket that failed). */
  readonly providerKeys: ThreadProviderKeys | undefined;
  /** The run's halt signal; the prewarm stops on it. */
  readonly signal: AbortSignal;
  /** A warning for the job log. */
  readonly warn: (message: string) => void;
  /** `readRepoMcp`; production's own unless a host injects one. */
  readonly readRepoMcp?: RepoMcpReader;
}

/**
 * A thread kind that owns a checkout. `REPO` is what an ASSIGN without a kind carries, so an absent kind reads the
 * repository's servers exactly as it did before kinds existed.
 */
function hasCheckout(thread: ThreadAssign): boolean {
  return thread.kind === undefined || thread.kind === 'REPO';
}

/**
 * Whether anything at all would reach the session's pool: a project server, a repository server, or a repository
 * command server the lock never pinned (which is reported `dropped`, US-011/US-013). A thread with none of the three
 * gets no MCP input, so it opens exactly as it did before this feature — no pool, and no `mcp_status` line.
 */
function reportsSomething(repo: RepoMcp | undefined, thread: ThreadAssign): boolean {
  if (thread.mcp !== undefined) return true;
  if (repo === undefined) return false;
  return Object.keys(repo.servers).length > 0 || repo.unlocked.length > 0;
}

/**
 * One project server's vault key (spec §"Runner: job run"): the key of provider `mcp-<id>`, and only when this job is
 * granted that provider. No provider keys at all (a runner without a vault, or a spec's acquire/release fake), a
 * broker without a `key` lookup, or a refused grant all answer `undefined` — which drops the server with US-012's
 * warning instead of sending it unauthenticated.
 *
 * A lookup that throws is no key: one server is dropped with its warning rather than costing the session the servers
 * koda can serve, the same rule the session factory applies to a model credential.
 */
async function tokenFor(providerKeys: ThreadProviderKeys | undefined, serverId: string): Promise<string | undefined> {
  const key = providerKeys?.key;
  if (providerKeys === undefined || key === undefined) return undefined;
  const providerId = `mcp-${serverId}`;
  try {
    if (!(await providerKeys.granted(providerId))) return undefined;
    return await key.call(providerKeys, providerId);
  } catch {
    return undefined;
  }
}

/**
 * One project OAuth server's access token (US-019): koda's OAuth-only lookup for provider `mcp-<id>`, which the
 * API refreshes for the runner and the broker hands over after at most `tuning.providerOAuthKeyWaitMs`.
 *
 * Every reason koda cannot answer is `unavailable`, never a fallback to the static vault token: a job served no
 * OAuth lookup (a runner without one, or a spec's acquire/release fake), a lookup that throws, and a lookup the
 * broker gave up on all mean "no access token", which the hook reports as the connect's own failure. A job that
 * IS signed out is told apart by the lookup's own `sign_in_required` answer, which only koda can give.
 */
async function oauthTokenFor(
  providerKeys: ThreadProviderKeys | undefined,
  serverId: string,
  opts: { refused: boolean },
): Promise<ProviderOAuthKeyAnswer> {
  const lookup = providerKeys?.oauthKey;
  if (providerKeys === undefined || lookup === undefined) return { kind: 'unavailable' };
  try {
    return await lookup.call(providerKeys, `mcp-${serverId}`, { refused: opts.refused });
  } catch {
    return { kind: 'unavailable' };
  }
}

/** The repository's own servers, with every warning it collected written to the job log. */
async function readRepo(args: JobMcpInputArgs): Promise<RepoMcp | undefined> {
  const read = args.readRepoMcp ?? defaultReadRepoMcp;
  let repo: RepoMcp;
  try {
    repo = await read({ git: args.git, repoDir: args.worktree, baseRef: args.baseRef });
  } catch (error) {
    // `readRepoMcp` reports its own failures rather than throwing (US-011). A host reader that throws is the same
    // verdict — no repository servers, one warning — so a repository's config can never cost the thread its session.
    args.warn(`MCP: could not read the repository MCP config: ${errorMessage(error)}`);
    return undefined;
  }
  // Every collected warning is the person's: a config that could not be read, a block that does not parse, a server
  // skipped for a reserved id. They are forwarded even when nothing attaches, so a broken config is never silent.
  for (const message of repo.warnings) args.warn(message);
  return repo;
}

/**
 * thread-mcp US-015: the MCP input a thread job's session open carries, or `undefined` when the thread has no MCP at
 * all.
 *
 * A REPO thread reads its repository's `.nax/config.json` and `.nax/mcp-lock.json` from the worktree at the ASSIGN's
 * base ref; a PROJECT or WORKSPACE thread owns no checkout, so it carries the project's servers only. The project
 * block is `thread.mcp` exactly as the ASSIGN delivered it — this module never re-derives what the API decided.
 */
export async function buildJobMcpInput(args: JobMcpInputArgs): Promise<ThreadMcpInput | undefined> {
  const repo = hasCheckout(args.thread) ? await readRepo(args) : undefined;
  if (!reportsSomething(repo, args.thread)) return undefined;
  return {
    ...(repo === undefined ? {} : { repo }),
    ...(args.thread.mcp === undefined ? {} : { project: args.thread.mcp }),
    mode: args.thread.mode ?? 'read',
    tokens: (serverId: string) => tokenFor(args.providerKeys, serverId),
    // US-019: an OAuth project server's credential is its own lookup, never the static one above.
    oauthTokens: (serverId: string, opts: { refused: boolean }) => oauthTokenFor(args.providerKeys, serverId, opts),
    warn: args.warn,
    signal: args.signal,
  };
}
