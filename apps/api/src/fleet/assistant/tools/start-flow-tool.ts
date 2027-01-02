import { AppException, ValidationAppException } from '@nathapp/nestjs-common';
import { currentContext } from '../../../action-context/action-context';
import type { ApprovalRequestQueries } from '../../../approvals/approval-request.queries';
import { isValidCostCapUsd, parseFlowRoles, parseFlowTickets } from '../../flows/flow-input';
import { threadTicketRefs } from '../../flows/fleet-flows.service';
import type { DispatchTicket, FleetTicketsService } from '../../tickets/fleet-tickets.service';
import type { FleetFlowBundleService } from '../../flows/fleet-flow-bundle.service';
import { MOCK_UNNAMED_SENTENCE, UI_MOCK_GAP_SENTENCE, type UiMockGap } from '../../flows/flow-mock-gap';
import { flowBundleDetails } from '../../flows/fleet-flow-bundle-details';
import type { FleetReposService } from '../../repos/fleet-repos.service';
import type { FlowRepoReadiness } from '../../flows/flow-repo-readiness.service';
import type { FlowCreator } from '../../flows/fleet-flows.service';
import type { ChatThreadDetail } from '../../threads/domain/chat-thread.domain';
import type { ThreadWorktreeRecord } from '../../threads/domain/thread-worktree.domain';
import type { ThreadsService } from '../../threads/threads.service';
import { MAX_DISPATCH_TICKETS } from '../../tickets/ticket-refs';
import { cardField } from './card-text';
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
export interface StartFlowRepoInput { repo: string; costCapUsd?: number; tickets?: string[] }

/** `koda_start_flow`'s input: the repositories to start (all drafted ones when absent) and the flow roles. */
export interface StartFlowInput {
  repos?: StartFlowRepoInput[];
  /** #849: the tickets of a call that covers one repository. */
  tickets?: string[];
  roles?: { reviewer: string; supervisor: string };
}

/** One covered worktree and its cost cap, in 1/10000 USD. */
interface CoveredWorktree { worktree: ThreadWorktreeRecord; capUnits: number; tickets?: string[] }

/** #849: what the card says about the tickets of one covered worktree: the linked ones, and those only the spec names. */
interface CoveredTickets { linked: DispatchTicket[]; onlyNamed: string[] }

/**
 * Branch fix B2: the immutable bundle the approval card showed. Preview resolves the worktrees, their published
 * commits, their effective caps and the roles once; the proposal is frozen into the approval request and handed back
 * to `execute`, which refuses when the thread's coverage or any pinned commit no longer matches it.
 */
export interface StartFlowProposal {
  repos: Array<{ repoId: string; specSha: string; costCapUsd: string; tickets: string[] }>;
  roles: { reviewer: string; supervisor: string };
}

export function startFlowTool(
  threads: ThreadsService,
  bundle: FleetFlowBundleService,
  approvals: ApprovalRequestQueries,
  repos: Pick<FleetReposService, 'findIdentity'>,
  readiness: Pick<FlowRepoReadiness, 'findUnready'>,
  tickets: Pick<FleetTicketsService, 'resolveForDispatch' | 'openTicketsNamedIn'>,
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
      const named = parseTickets(raw['tickets']);
      return {
        ...(repos === undefined ? {} : { repos }),
        ...(named === undefined ? {} : { tickets: named }),
        ...(roles === undefined ? {} : { roles }),
      };
    },
    /**
     * The card the owner approves: one line per repository — the repository, its branch, the published commit and
     * its cap — the reviewer and supervisor roles and the total. Every refusal comes first, so a request that cannot start never becomes an action
     * in the inbox. `fleet.flow.create` is the key the caller must already hold to start a flow.
     */
    async preview(ctx: ToolContext, input: StartFlowInput): Promise<{ text: string; proposal: StartFlowProposal }> {
      if (!(await ctx.can('fleet.flow.create'))) throw new ToolInputError('forbidden');
      const thread = await loadThread(threads, ctx);
      const covered = cover(thread, input.repos);
      assertAllPublished(covered);
      // Refuses an ACP thread that named no roles; the card shows the roles the flows will run with (A-M1).
      const roles = rolesOf(thread, input.roles);
      await assertNotBusy(bundle, thread.id, covered);
      await assertBranchesProtected(readiness, ctx.projectId, covered);
      const ticketsOf = await resolveTickets(threads, bundle, tickets, ctx.projectId, thread, covered, input.tickets);
      return { text: cardText(covered, roles, ticketsOf), proposal: proposalOf(covered, roles, ticketsOf) };
    },
    /**
     * The inbox card's summary: the same `flowBundle` details the REST bundle request shows, built from the pins the
     * preview froze. A request without a readable proposal has none.
     */
    async details(input: unknown): Promise<Record<string, unknown> | null> {
      const { projectId, threadId, proposal } = asRecord(input);
      if (typeof projectId !== 'string' || typeof threadId !== 'string') return null;
      let parsed: StartFlowProposal;
      try {
        parsed = parseProposal(proposal);
      } catch {
        return null;
      }
      return flowBundleDetails(threads, repos, { projectId, threadId, repos: parsed.repos, roles: parsed.roles });
    },
    /**
     * What an approve runs, inside the approval engine's execution transaction: the request it came from and its
     * approver are read off the action context, the worktrees are read again and compared with the proposal the
     * owner approved (a changed repository set or published commit is `stale`), a spec republished while the request
     * waited is refused, and the bundle is started from the frozen pins with that approval — its flows are never
     * asked for again.
     */
    async execute(ctx: ToolContext, input: StartFlowInput, proposalRaw?: unknown): Promise<string> {
      const approval = currentContext()?.approval;
      const requestId = approval?.requestId;
      const approverId = approval?.approverId;
      if (requestId === undefined || requestId.length === 0 || approverId === undefined || approverId.length === 0) {
        throw new Error('koda_start_flow execution needs an approval request and approver');
      }
      const request = await approvals.findById(requestId);
      if (!request) throw new Error(`koda_start_flow approval request ${requestId} is gone`);
      const proposal = parseProposal(proposalRaw);
      const thread = await loadThread(threads, ctx);
      const covered = cover(thread, input.repos);
      assertAllPublished(covered);
      assertFresh(covered, request.createdAt);
      assertMatchesProposal(covered, proposal);
      try {
        const started = await bundle.start(
          {
            projectId: ctx.projectId,
            threadId: thread.id,
            repos: proposal.repos.map(pin => ({ ...pin })),
            roles: proposal.roles,
            // An agent is told about a missing mock (below); it does not acknowledge it.
            ackNoMock: false,
          },
          creatorOf(ctx),
          { approverId, requestId },
        );
        const nameOf = (repoId: string): string =>
          covered.find(({ worktree }) => worktree.repoId === repoId)?.worktree.repo ?? repoId;
        const names = proposal.repos.map(pin => nameOf(pin.repoId)).join(', ');
        const notices = started.flows.flatMap(flow => noticeLines(nameOf(flow.repoId), flow.uiMockGap));
        return [`started ${started.flows.length} flows: ${names}`, ...notices].join('\n');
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
    const named = parseTickets(raw['tickets']);
    const tickets = named === undefined ? {} : { tickets: named };
    const costCapUsd = raw['costCapUsd'];
    if (costCapUsd === undefined) return { repo, ...tickets };
    if (typeof costCapUsd !== 'number' || !isValidCostCapUsd(costCapUsd)) throw new ToolInputError('costCapUsd');
    return { repo, costCapUsd, ...tickets };
  });
}

/** #849: an absent `tickets`, or up to 20 refs (`parseFlowTickets`). */
function parseTickets(value: unknown): string[] | undefined {
  return parseFlowTickets(value, () => {
    throw new ToolInputError('tickets');
  });
}

/**
 * #849: the tickets of each covered worktree, in cover order. What the call names wins over the thread's own ticket;
 * one list for several repositories is refused, because nobody said which flow delivers which ticket. The flow also
 * takes the open ticket of an earlier, stopped flow of the feature, so the card names that one too.
 */
async function resolveTickets(
  threads: Pick<ThreadsService, 'publishedSpecContent'>,
  bundle: Pick<FleetFlowBundleService, 'openStopTicketRef'>,
  tickets: Pick<FleetTicketsService, 'resolveForDispatch' | 'openTicketsNamedIn'>,
  projectId: string, thread: ChatThreadDetail, covered: CoveredWorktree[], shared: string[] | undefined,
): Promise<CoveredTickets[]> {
  if (shared !== undefined && covered.length !== 1) throw new ToolInputError('tickets', 'name the tickets of each repository in repos');
  return Promise.all(covered.map(async (entry) => {
    const wanted = entry.tickets ?? shared ?? threadTicketRefs(thread);
    const left = wanted.length < MAX_DISPATCH_TICKETS ? await bundle.openStopTicketRef(entry.worktree.repoId, entry.worktree.feature) : null;
    const linked = await openTickets(tickets, projectId, left === null || wanted.includes(left) ? wanted : [...wanted, left]);
    const spec = await threads.publishedSpecContent(thread.id, entry.worktree.repoId);
    const named = spec === null ? [] : await tickets.openTicketsNamedIn(projectId, spec);
    return { linked, onlyNamed: named.filter((ref) => !linked.some((ticket) => ticket.ref === ref)) };
  }));
}

/** The named tickets, or a refusal that names the first one that is closed, unknown or of another project. */
async function openTickets(
  tickets: Pick<FleetTicketsService, 'resolveForDispatch'>, projectId: string, refs: string[],
): Promise<DispatchTicket[]> {
  try {
    return await tickets.resolveForDispatch(projectId, refs);
  } catch (error) {
    if (!(error instanceof ValidationAppException)) throw error;
    const reason = (error.args as Record<string, unknown> | undefined)?.['reason'];
    throw new ToolInputError('tickets', typeof reason === 'string' ? reason : undefined);
  }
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
    return repos.map((entry) => ({ worktree: worktreeOf(thread, entry.repo), capUnits: capUnitsOf(entry.costCapUsd), tickets: entry.tickets }));
  }
  const live = liveWorktrees(thread);
  const drafted = live.filter((worktree) => worktree.publishedSha !== null || worktree.latestSpecVersion !== null);
  if (drafted.length === 0) throw emptyCover(live);
  return drafted.map((worktree) => ({ worktree, capUnits: DEFAULT_CAP_UNITS }));
}

/**
 * worktree-cleanup US-004: the thread's live worktrees. A removed row is history the detail still lists, never a
 * checkout a flow can be started on.
 */
function liveWorktrees(thread: ChatThreadDetail): ThreadWorktreeRecord[] {
  return thread.worktrees.filter((worktree) => worktree.removedAt === null);
}

/**
 * Why nothing is covered: a thread with live worktrees but no draft or published spec is `unpublished`, naming
 * every one of them (a spec drafted this turn is not uploaded until the turn ends), a thread with none is
 * `no_worktree`.
 */
function emptyCover(live: readonly ThreadWorktreeRecord[]): ToolInputError {
  if (live.length === 0) return new ToolInputError('no_worktree');
  return new ToolInputError('unpublished', live.map((worktree) => worktree.repo ?? worktree.repoId).join(', '));
}

function worktreeOf(thread: ChatThreadDetail, repo: string): ThreadWorktreeRecord {
  const worktree = liveWorktrees(thread).find((candidate) => candidate.repo === repo);
  if (!worktree) throw new ToolInputError('no_worktree');
  return worktree;
}

/**
 * A covered worktree must be a published spec with nothing drafted on top of it: untouched paths, a published
 * commit, a published flag, and — when the runner reports one — the newest draft hashed as the published spec.
 */
function isUnpublished(worktree: ThreadWorktreeRecord): boolean {
  return worktree.writtenPaths.length > 0
    || worktree.publishedSha === null
    || !worktree.specPublished
    || (worktree.latestSpecSha256 !== null && worktree.latestSpecSha256 !== worktree.publishedSpecSha256);
}

/** Refuses once, naming every covered repository that is not published, in cover order. */
function assertAllPublished(covered: CoveredWorktree[]): void {
  const names = covered
    .filter(({ worktree }) => isUnpublished(worktree))
    .map(({ worktree }) => worktree.repo ?? worktree.repoId);
  if (names.length > 0) throw new ToolInputError('unpublished', names.join(', '));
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

/** flow-setup-check: refuses once, naming every covered repository whose FIX step would be refused, and what helps. */
async function assertBranchesProtected(
  readiness: Pick<FlowRepoReadiness, 'findUnready'>, projectId: string, covered: CoveredWorktree[],
): Promise<void> {
  const unready = await readiness.findUnready(projectId, covered.map(({ worktree }) => worktree.repoId));
  if (unready.length === 0) return;
  // What helps comes first: a long list of names is cut, the advice is not.
  throw new ToolInputError('branch_unprotected',
    `protect the default branch, or allow fixes on an unprotected branch in the repository settings: ${unready.join(', ')}`);
}

/** The missing-mock notice of one repository, as a line; none without a gap. */
function noticeLines(name: string, gap: UiMockGap | null): string[] {
  return gap ? [`${name}: ${UI_MOCK_GAP_SENTENCE[gap]}`] : [];
}

/** #765: the notice of one repository whose published spec does not name a committed mock; none when it names all. */
function unnamedMockLines(name: string, paths: readonly string[]): string[] {
  return paths.length > 0 ? [`${name}: ${MOCK_UNNAMED_SENTENCE.slice(0, -1)}: ${paths.join(', ')}`] : [];
}

/**
 * The card: one line per repository, the reviewer and supervisor roles, the total of the caps, and a notice for each
 * repository that starts without a mock it may need or with a committed mock its spec does not name.
 * Secrets are masked line by line, and a title by itself: a masked value may run to the end of its text, so masking the
 * whole card would let one title hide the roles and the total.
 */
function cardText(covered: CoveredWorktree[], roles: { reviewer: string; supervisor: string }, ticketsOf: CoveredTickets[]): string {
  const lines = covered.flatMap(({ worktree, capUnits }, index) => [
    cardField(`${worktree.repo ?? worktree.repoId} feat/${worktree.feature} @ ${(worktree.publishedSha ?? '').slice(0, 12)} ` +
      `cap $${usdString(capUnits)}`),
    ticketsLine(ticketsOf[index].linked),
  ]);
  const total = covered.reduce((sum, entry) => sum + entry.capUnits, 0);
  lines.push(`roles reviewer ${cardField(roles.reviewer)} supervisor ${cardField(roles.supervisor)}`);
  lines.push(`total $${usdString(total)}`);
  const notices: string[] = [];
  notices.push(...covered.flatMap(({ worktree }) => noticeLines(worktree.repo ?? worktree.repoId, worktree.uiMockGap)));
  notices.push(...covered.flatMap(({ worktree }) => unnamedMockLines(worktree.repo ?? worktree.repoId, worktree.mockRefsUnnamed)));
  // #849: a notice, never a gate: a spec may name a ticket for context only.
  notices.push(...covered.flatMap(({ worktree }, index) => ticketsOf[index].onlyNamed.length === 0 ? []
    : [`${worktree.repo ?? worktree.repoId}: the spec names ${ticketsOf[index].onlyNamed.join(', ')}, which this flow will not move`]));
  return [...lines, ...notices.map(cardField)].join('\n');
}

function ticketsLine(linked: DispatchTicket[]): string {
  return linked.length === 0 ? '  no tickets' : `  tickets ${linked.map(({ ref, title }) => `${ref} ${quotedTitle(title)}`).join(', ')}`;
}

/** How much of a ticket title the card shows. */
const CARD_TITLE_MAX_CHARS = 120;

/**
 * Anyone who can write a ticket words its title, and the owner approves what the card says. The title is masked before
 * the cut, so half a secret cannot pass, and it cannot close its own quotes.
 */
function quotedTitle(title: string): string {
  return JSON.stringify([...cardField(title)].slice(0, CARD_TITLE_MAX_CHARS).join(''));
}

/** The immutable pins and roles the card showed, frozen into the approval request. */
function proposalOf(
  covered: CoveredWorktree[], roles: { reviewer: string; supervisor: string }, ticketsOf: CoveredTickets[],
): StartFlowProposal {
  return {
    repos: covered.map(({ worktree, capUnits }, index) => ({
      repoId: worktree.repoId,
      specSha: worktree.publishedSha ?? '',
      costCapUsd: usdString(capUnits),
      tickets: ticketsOf[index].linked.map(({ ref }) => ref),
    })),
    roles,
  };
}

const PROPOSAL_SHA = /^[a-f0-9]{40}$/;

/**
 * The proposal the approval request stored. It is server-written and frozen; a request without one (or with a value
 * this tool never produced) cannot be executed safely, so it fails rather than falling back to a fresh resolution.
 */
function parseProposal(value: unknown): StartFlowProposal {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('koda_start_flow execution needs its frozen proposal');
  }
  const raw = value as Record<string, unknown>;
  const repos = raw['repos'];
  if (!Array.isArray(repos) || repos.length === 0 || repos.length > MAX_REPOS) {
    throw new Error('koda_start_flow proposal has no repositories');
  }
  const pins = repos.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('koda_start_flow proposal pin is malformed');
    }
    const pin = item as Record<string, unknown>;
    const { repoId, specSha, costCapUsd } = pin;
    if (
      typeof repoId !== 'string' || repoId.length === 0
      || typeof specSha !== 'string' || !PROPOSAL_SHA.test(specSha)
      || typeof costCapUsd !== 'string' || !isValidCostCapUsd(costCapUsd)
    ) {
      throw new Error('koda_start_flow proposal pin is malformed');
    }
    // #849: a request opened before flows had tickets showed none on its card, so it starts with none.
    const tickets = parseFlowTickets(pin['tickets'] ?? [], () => {
      throw new Error('koda_start_flow proposal pin is malformed');
    }) ?? [];
    return { repoId, specSha, costCapUsd, tickets };
  });
  const roles = parseFlowRoles(raw['roles'], () => {
    throw new Error('koda_start_flow proposal roles are malformed');
  });
  return { repos: pins, roles };
}

/**
 * Branch fix B2: execution starts exactly the bundle the owner approved. A repository set, published commit or
 * effective cap that differs from the proposal is `stale` — the card the owner approved is not what would run.
 */
function assertMatchesProposal(covered: CoveredWorktree[], proposal: StartFlowProposal): void {
  const currentByRepo = new Map(covered.map(entry => [entry.worktree.repoId, entry]));
  for (const pin of proposal.repos) {
    const current = currentByRepo.get(pin.repoId);
    if (!current) throw new ToolInputError('stale', pin.repoId);
    const name = current.worktree.repo ?? pin.repoId;
    if ((current.worktree.publishedSha ?? '') !== pin.specSha) throw new ToolInputError('stale', name);
    if (usdString(current.capUnits) !== pin.costCapUsd) throw new ToolInputError('stale', name);
  }
  const proposed = new Set(proposal.repos.map(pin => pin.repoId));
  for (const entry of covered) {
    if (!proposed.has(entry.worktree.repoId)) {
      throw new ToolInputError('stale', entry.worktree.repo ?? entry.worktree.repoId);
    }
  }
  if (covered.length !== proposal.repos.length) {
    throw new ToolInputError('stale', covered.map(({ worktree }) => worktree.repo ?? worktree.repoId).join(', '));
  }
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
