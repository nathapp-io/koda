import { Injectable } from '@nestjs/common';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { currentContext, type ActionContext } from '../../action-context/action-context';
import type { ApprovalCommand } from '../../approvals/approval-command.registry';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import type { ApprovalRequestRecord } from '../../approvals/domain/approval.domain';
import { FleetReposService } from '../repos/fleet-repos.service';
import { ThreadsService } from '../threads/threads.service';
import {
  FleetFlowBundleService,
  type FlowBundlePin,
  type StartedFlowBundle,
} from './fleet-flow-bundle.service';
import type { FlowBundleApproval, FlowCreator } from './fleet-flows.service';
import { flowBundleDetails } from './fleet-flow-bundle-details';
import { isValidCostCapUsd, parseAckNoMock, parseFlowRoles, parseFlowTickets } from './flow-input';

/** The route variant of the thread bundle write, under the `fleet.flow.start` key it asks for. */
export const THREAD_FLOW_BUNDLE_VARIANT = 'rest:fleet-thread-flow.bundle';

/** The most repositories one bundle may pin: a thread opens a handful, and each flow is its own spend. */
const MAX_BUNDLE_REPOS = 10;
const REPO_ID_MAX_LENGTH = 200;
const SPEC_SHA_RE = /^[a-f0-9]{40}$/;

/** The validated bundle body: one pin per repository, in the order the caller sent them. */
export interface NormalizedFlowBundleInput {
  repos: FlowBundlePin[];
  roles: { reviewer: string; supervisor: string };
  /** mock-flow-checks: the caller saw the missing-mock notice and started anyway. */
  ackNoMock: boolean;
}

/** The route's own input: the project and thread the route resolved, and the parsed body. */
export interface FlowBundleRouteInput {
  projectId: string;
  threadId: string;
  body: NormalizedFlowBundleInput;
}

function fail(reason: string): never {
  throw new ValidationAppException({ reason }, 'fleet.flowBundleInput');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * thread-spec-panel-flow US-007: the bundle route's body. One to ten distinct repositories, each
 * pinning the 40-hex spec commit the owner confirmed and a cost cap the flow create body accepts, and
 * the reviewer/supervisor pair every flow of the bundle runs with.
 *
 * Every reason names the offending pin (`repos.<index>.<field>`, or `repos` for the list itself), so
 * the answer the client reads names the repository to fix.
 */
export function parseFlowBundleInput(body: unknown): NormalizedFlowBundleInput {
  if (!isRecord(body)) fail('repos');
  const repos = body.repos;
  if (!Array.isArray(repos) || repos.length < 1 || repos.length > MAX_BUNDLE_REPOS) fail('repos');

  const seen = new Set<string>();
  const pins = repos.map((item, index) => {
    if (!isRecord(item)) fail(`repos.${index}`);
    const repoId = item.repoId;
    if (typeof repoId !== 'string' || repoId.length === 0 || repoId.length > REPO_ID_MAX_LENGTH || repoId.includes('\0')) {
      fail(`repos.${index}.repoId`);
    }
    // A bundle starts one flow per repository: the same repository twice would be two flows of one
    // pinned spec, so the list is refused rather than silently deduplicated.
    if (seen.has(repoId)) fail(`repos.${index}.repoId`);
    seen.add(repoId);
    if (typeof item.specSha !== 'string' || !SPEC_SHA_RE.test(item.specSha)) fail(`repos.${index}.specSha`);
    if (!isValidCostCapUsd(item.costCapUsd)) fail(`repos.${index}.costCapUsd`);
    const tickets = parseFlowTickets(item.tickets, () => fail(`repos.${index}.tickets`));
    return { repoId, specSha: item.specSha, costCapUsd: String(item.costCapUsd), ...(tickets === undefined ? {} : { tickets }) };
  });

  return { repos: pins, roles: parseFlowRoles(body.roles, fail), ackNoMock: parseAckNoMock(body.ackNoMock, fail) };
}

/**
 * The bundle's approval command.
 *
 * Shaped like `FleetFlowStartCommand` rather than built with `routeCommand`, because this route adds
 * a `details` hook: the inbox card of a pending bundle is read from `details`, and `routeCommand` has
 * no such hook.
 *
 * The gate treats a direct human call as the approval itself, so `execute` runs at once there; an
 * agent's call answers 202 and runs here only when the approval engine executes the decided request,
 * under the requester's context with the approver in `approval`.
 */
@Injectable()
export class FleetFlowBundleCommand implements ApprovalCommand<FlowBundleRouteInput, StartedFlowBundle> {
  readonly key = 'fleet.flow.start';
  readonly variant = THREAD_FLOW_BUNDLE_VARIANT;

  constructor(
    private readonly bundle: FleetFlowBundleService,
    private readonly repos: FleetReposService,
    private readonly threads: ThreadsService,
  ) {}

  parse(input: unknown): FlowBundleRouteInput {
    const { projectId, threadId } = parseRouteInput(input, ['projectId', 'threadId']);
    return { projectId, threadId, body: parseFlowBundleInput((input as Record<string, unknown>).body) };
  }

  /**
   * The bundle card: one entry per pin, by `owner/name` and the worktree's own feature, with the
   * bundle's total cap as the four-place decimal every USD column holds. A repository or a thread that
   * no longer exists answers null, so the request reads as one without a preview instead of failing;
   * any other lookup failure is rethrown rather than disguised as a missing thread (branch fix B10).
   */
  async details(request: ApprovalRequestRecord): Promise<Record<string, unknown> | null> {
    const input = this.parse(request.input);
    return flowBundleDetails(this.threads, this.repos, {
      projectId: input.projectId, threadId: input.threadId, repos: input.body.repos, roles: input.body.roles,
    }, (repoId, feature) => this.bundle.openStopTicketRef(repoId, feature));
  }

  async execute(input: FlowBundleRouteInput): Promise<StartedFlowBundle> {
    const context = currentContext();
    if (context === undefined) throw new Error('fleet flow bundle execution needs an action context');
    return this.bundle.start(
      {
        projectId: input.projectId, threadId: input.threadId,
        repos: input.body.repos, roles: input.body.roles, ackNoMock: input.body.ackNoMock,
      },
      creatorOf(context),
      approvalOf(context),
    );
  }

  /** What `ApprovalRequest.result` stores: the flows the bundle started, by id and repository. */
  toResult(result: StartedFlowBundle): unknown {
    return { flows: result.flows.map((flow) => ({ id: flow.id, repoId: flow.repoId, state: flow.state })) };
  }
}

/** The principal the flows are created by: the actor, or the assistant's principal for a threaded ask. */
function creatorOf(context: ActionContext): FlowCreator {
  const { actor, onBehalfOf } = context;
  if (actor.type === 'USER' || actor.type === 'AGENT') return { type: actor.type, id: actor.id };
  if (onBehalfOf !== undefined) return { type: onBehalfOf.type, id: onBehalfOf.id };
  throw new Error(`fleet flow bundle needs a principal actor, got ${actor.type}/${actor.id}`);
}

/**
 * The approval that released the bundle: the approver the action context carries and the request it
 * came from. A direct human call has no request id — the human's own call is the approval — and the
 * flows it starts record no `approvalRequestId`.
 */
function approvalOf(context: ActionContext): FlowBundleApproval {
  const { approverId, requestId } = context.approval;
  if (approverId === undefined || approverId.length === 0) {
    throw new Error('fleet flow bundle execution needs an approving principal');
  }
  return { approverId, requestId: requestId === undefined || requestId.length === 0 ? null : requestId };
}
