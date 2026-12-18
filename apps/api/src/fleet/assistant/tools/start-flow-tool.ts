import { AppException } from '@nathapp/nestjs-common';
import { currentContext } from '../../../action-context/action-context';
import type { ApprovalRequestQueries } from '../../../approvals/approval-request.queries';
import { isValidCostCapUsd, parseFlowRoles } from '../../flows/flow-input';
import type { FleetFlowBundleService } from '../../flows/fleet-flow-bundle.service';
import type { FlowCreator } from '../../flows/fleet-flows.service';
import type { ChatThreadDetail } from '../../threads/domain/chat-thread.domain';
import type { ThreadWorktreeRecord } from '../../threads/domain/thread-worktree.domain';
import type { ThreadsService } from '../../threads/threads.service';
import { maskSecrets } from '../assistant-tool-safety';
import { KODA_START_FLOW } from '../koda-tool-descriptors';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from '../assistant-tool.types';
import { fleetWriteRefusal } from './fleet-write-refusal';
import { asRecord } from './tool-input';

/**
 * thread-spec-panel-flow US-008: `koda_start_flow` offers the one-approval flow bundle of the thread's drafted
 * specs. It is the write counterpart of the bundle route: `parse` bounds the input, `preview` refuses a thread
 * or repository that cannot start and words the card the owner approves, and `execute` — what an approve runs —
 * re-reads the worktrees, refuses a spec republished while the request waited, and starts the bundle through
 * `FleetFlowBundleService` with the approval that released it.
 *
 * It covers every worktree of the thread whose `publishedSha` or `latestSpecVersion` is set, or the named ones
 * (`owner/name`), and it starts nothing itself: the bundle service owns the flows.
 */

/** `owner/name`, the same rule the dispatch tool and the knowledge tools spell. */
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/**
 * The approval command this tool registers under. `fleet.flow.start`'s primary command is `FleetFlowStartCommand`,
 * which approves the flow a `fleet.flow.start` ask (opened by `FleetFlowsService.create`) was opened for; the tool's
 * own command runs its preview and its start, so it registers beside it as a named variant.
 */
export const START_FLOW_COMMAND_VARIANT = 'assistant:koda_start_flow';
/** The most repositories one bundle may pin (`MAX_BUNDLE_REPOS` of the bundle body). */
const MAX_REPOS = 10;
/** The default cost cap of a flow, in USD: the bundle card shows it per repository and in its total. */
export const DEFAULT_COST_CAP_USD = 10;
/** Caps are at most four decimal places (`isValidCostCapUsd`), so they are counted in 1/10000 USD. */
const CAP_UNITS_PER_USD = 10_000;
const DEFAULT_CAP_UNITS = DEFAULT_COST_CAP_USD * CAP_UNITS_PER_USD;

/** One repository the caller named, with the cap it asked for. */
export interface StartFlowRepoInput { repo: string; costCapUsd?: number }

/** `koda_start_flow`'s input: the repositories to start (all drafted ones when absent) and the flow roles. */
export interface StartFlowInput {
  repos?: StartFlowRepoInput[];
  roles?: { reviewer: string; supervisor: string };
}

/** One covered worktree and its cost cap, in 1/10000 USD. */
interface CoveredWorktree { worktree: ThreadWorktreeRecord; capUnits: number }

export function startFlowTool(
  threads: ThreadsService,
  bundle: FleetFlowBundleService,
  approvals: ApprovalRequestQueries,
): AssistantTool<StartFlowInput> {
  return {
    descriptor: KODA_START_FLOW,
    key: 'fleet.flow.start',
    commandVariant: START_FLOW_COMMAND_VARIANT,
    kind: 'write',
    parse(input: unknown): StartFlowInput {
      const raw = asRecord(input);
      const repos = parseRepos(raw['repos']);
      const roles = parseRoles(raw['roles']);
      return {
        ...(repos === undefined ? {} : { repos }),
        ...(roles === undefined ? {} : { roles }),
      };
    },
    /**
     * The card the owner approves: one line per repository — the repository, its branch, the published commit and
     * its cap — and the total. Every refusal comes first, so a request that cannot start never becomes an action
     * in the inbox. `fleet.flow.create` is the key the caller must already hold to start a flow.
     */
    async preview(ctx: ToolContext, input: StartFlowInput): Promise<string> {
      if (!(await ctx.can('fleet.flow.create'))) throw new ToolInputError('forbidden');
      const thread = await loadThread(threads, ctx);
      const covered = cover(thread, input.repos);
      for (const { worktree } of covered) assertPublished(worktree);
      // Refuses an ACP thread that named no roles; the preview itself words no roles.
      rolesOf(thread, input.roles);
      await assertNotBusy(bundle, thread.id, covered);
      return maskSecrets(cardText(covered));
    },
    /**
     * What an approve runs, inside the approval engine's execution transaction: the request it came from and its
     * approver are read off the action context, the worktrees are read again so the pins are the published commits
     * of the moment, a spec republished while the request waited is refused, and the bundle is started with that
     * approval — its flows are never asked for again.
     */
    async execute(ctx: ToolContext, input: StartFlowInput): Promise<string> {
      const approval = currentContext()?.approval;
      const requestId = approval?.requestId;
      const approverId = approval?.approverId;
      if (requestId === undefined || requestId.length === 0 || approverId === undefined || approverId.length === 0) {
        throw new Error('koda_start_flow execution needs an approval request and approver');
      }
      const request = await approvals.findById(requestId);
      if (!request) throw new Error(`koda_start_flow approval request ${requestId} is gone`);
      const thread = await loadThread(threads, ctx);
      const covered = cover(thread, input.repos);
      for (const { worktree } of covered) assertPublished(worktree);
      assertFresh(covered, request.createdAt);
      const roles = rolesOf(thread, input.roles);
      try {
        const started = await bundle.start(
          {
            projectId: ctx.projectId,
            threadId: thread.id,
            repos: covered.map(({ worktree, capUnits }) => ({
              repoId: worktree.repoId,
              specSha: worktree.publishedSha ?? '',
              costCapUsd: usdString(capUnits),
            })),
            roles,
          },
          creatorOf(ctx),
          { approverId, requestId },
        );
        const names = covered.map(({ worktree }) => worktree.repo ?? worktree.repoId).join(', ');
        return `started ${started.flows.length} flows: ${names}`;
      } catch (error) {
        const refusal = flowRefusal(error);
        if (refusal === null) throw error;
        throw new ToolActionError(`start refused: ${refusal}`);
      }
    },
  };
}

/** The thread's detail, through the one read the tool is given. A call with no thread has nothing to cover. */
async function loadThread(threads: ThreadsService, ctx: ToolContext): Promise<ChatThreadDetail> {
  if (ctx.threadId === null) throw new ToolInputError('no_worktree');
  return threads.get(ctx.projectId, ctx.threadId);
}

/** An absent `repos`, or 1 to 10 distinct repositories of the project, each with its own optional cap. */
function parseRepos(value: unknown): StartFlowRepoInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_REPOS) throw new ToolInputError('repos');
  const seen = new Set<string>();
  return value.map((item) => {
    const raw = asRecord(item);
    const repo = raw['repo'];
    if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) throw new ToolInputError('repos');
    if (seen.has(repo)) throw new ToolInputError('repos');
    seen.add(repo);
    const costCapUsd = raw['costCapUsd'];
    if (costCapUsd === undefined) return { repo };
    if (typeof costCapUsd !== 'number' || !isValidCostCapUsd(costCapUsd)) throw new ToolInputError('costCapUsd');
    return { repo, costCapUsd };
  });
}

/** An absent `roles`, or the reviewer/supervisor pair every flow body carries (`parseFlowRoles`). */
function parseRoles(value: unknown): StartFlowInput['roles'] {
  if (value === undefined) return undefined;
  return parseFlowRoles(value, () => {
    throw new ToolInputError('roles');
  });
}

/**
 * The worktrees this call covers: the named repositories, each of which must be a worktree of the thread, or
 * without `repos` every worktree that has a published commit or a stored draft. An empty cover is refused.
 */
function cover(thread: ChatThreadDetail, repos: StartFlowRepoInput[] | undefined): CoveredWorktree[] {
  if (repos !== undefined) {
    return repos.map((entry) => ({ worktree: worktreeOf(thread, entry.repo), capUnits: capUnitsOf(entry.costCapUsd) }));
  }
  const drafted = thread.worktrees.filter((worktree) => worktree.publishedSha !== null || worktree.latestSpecVersion !== null);
  if (drafted.length === 0) throw new ToolInputError('no_worktree');
  return drafted.map((worktree) => ({ worktree, capUnits: DEFAULT_CAP_UNITS }));
}

function worktreeOf(thread: ChatThreadDetail, repo: string): ThreadWorktreeRecord {
  const worktree = thread.worktrees.find((candidate) => candidate.repo === repo);
  if (!worktree) throw new ToolInputError('no_worktree');
  return worktree;
}

/**
 * A covered worktree must be a published spec with nothing drafted on top of it: untouched paths, a published
 * commit, a published flag, and — when the runner reports one — the newest draft hashed as the published spec.
 */
function assertPublished(worktree: ThreadWorktreeRecord): void {
  const unpublished = worktree.writtenPaths.length > 0
    || worktree.publishedSha === null
    || !worktree.specPublished
    || worktree.latestSpecSha256 !== worktree.publishedSpecSha256;
  if (unpublished) throw new ToolInputError('unpublished', worktree.repo ?? worktree.repoId);
}

/**
 * The roles every flow of the bundle runs with: what the caller named, or on a native thread the thread's own
 * model for both. A thread on another backend has no model to inherit, so it must name its roles.
 */
function rolesOf(thread: ChatThreadDetail, roles: StartFlowInput['roles']): { reviewer: string; supervisor: string } {
  if (roles !== undefined) return roles;
  if (thread.backend.kind !== 'native') throw new ToolInputError('roles');
  const model = thread.backend.model ?? '';
  return { reviewer: model, supervisor: model };
}

/** One live flow per thread and repository: a repository that already has one is refused. */
async function assertNotBusy(bundle: FleetFlowBundleService, threadId: string, covered: CoveredWorktree[]): Promise<void> {
  const live = await Promise.all(covered.map(({ worktree }) => bundle.findLive(threadId, worktree.repoId)));
  const busy = live.findIndex((flow) => flow !== null);
  if (busy < 0) return;
  const worktree = covered[busy]?.worktree;
  throw new ToolInputError('busy', worktree?.repo ?? worktree?.repoId);
}

/** The card: one line per repository and the total of the caps. */
function cardText(covered: CoveredWorktree[]): string {
  const lines = covered.map(({ worktree, capUnits }) =>
    `${worktree.repo ?? worktree.repoId} feat/${worktree.feature} @ ${(worktree.publishedSha ?? '').slice(0, 12)} ` +
    `cap $${usdString(capUnits)}`);
  const total = covered.reduce((sum, entry) => sum + entry.capUnits, 0);
  lines.push(`total $${usdString(total)}`);
  return lines.join('\n');
}

/**
 * A spec the owner published after the request was opened is refused: the card the owner approved showed the
 * commit read then, and a newer publish is a different spec to approve.
 */
function assertFresh(covered: CoveredWorktree[], createdAt: Date): void {
  for (const { worktree } of covered) {
    const lastWrite = worktree.lastWrite;
    if (lastWrite?.kind !== 'published') continue;
    if (new Date(lastWrite.at).getTime() > createdAt.getTime()) {
      throw new ToolInputError('stale', worktree.repo ?? worktree.repoId);
    }
  }
}

/** The cap a repository was asked for, or the default, in 1/10000 USD. */
function capUnitsOf(costCapUsd: number | undefined): number {
  return costCapUsd === undefined ? DEFAULT_CAP_UNITS : Math.round(costCapUsd * CAP_UNITS_PER_USD);
}

/** A cap in USD as the card and the bundle body spell it: `10`, `4`, `4.25` — no trailing zeros. */
function usdString(units: number): string {
  const whole = Math.trunc(units / CAP_UNITS_PER_USD);
  const fraction = units - whole * CAP_UNITS_PER_USD;
  if (fraction === 0) return String(whole);
  return `${whole}.${String(fraction).padStart(4, '0').replace(/0+$/, '')}`;
}

/** The principal the flows are created by, as the thread's requester. */
function creatorOf(ctx: ToolContext): FlowCreator {
  return { type: ctx.actor.actorType === 'agent' ? 'AGENT' : 'USER', id: ctx.actor.id };
}

/** What the bundle service refuses at execution — a repository that filled up while the request waited. */
function flowRefusal(error: unknown): string | null {
  if (!(error instanceof AppException)) return null;
  switch (error.prefix) {
    case 'fleet.flows.threadBusy': return 'a flow is already live on one of these repositories';
    case 'fleet.flows.bundleStale': return 'the published spec is no longer the one the card showed';
    case 'threads.noWorktree': return 'no_worktree';
    default: return fleetWriteRefusal(error);
  }
}
