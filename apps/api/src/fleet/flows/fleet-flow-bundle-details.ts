import { NotFoundAppException } from '@nathapp/nestjs-common';
import { Prisma } from '../../generated/prisma/client';
import type { FleetReposService } from '../repos/fleet-repos.service';
import type { ThreadsService } from '../threads/threads.service';
import { MAX_DISPATCH_TICKETS } from '../tickets/ticket-refs';
import { threadTicketRefs } from './fleet-flows.service';
import type { FlowBundlePin } from './fleet-flow-bundle.service';

/** What a bundle card needs from a request: the thread it starts flows in and the pins it froze. */
export interface FlowBundleDetailsInput {
  projectId: string;
  threadId: string;
  repos: FlowBundlePin[];
  /** The reviewer and supervisor every flow of the bundle runs with; the approver sees them (A-M1). */
  roles: { reviewer: string; supervisor: string };
}

/**
 * The bundle card shared by every approval variant that starts a thread's flow bundle: one entry per pin, by
 * `owner/name` and the worktree's own feature, with the bundle's total cap as the four-place decimal every USD
 * column holds, and the roles every flow of the bundle runs with. A repository or a thread that no longer exists answers null, so the request reads as one without
 * a preview instead of failing; any other lookup failure is rethrown rather than disguised as a missing thread.
 */
export async function flowBundleDetails(
  threads: Pick<ThreadsService, 'get'>,
  repos: Pick<FleetReposService, 'findIdentity'>,
  input: FlowBundleDetailsInput,
  /** For pins the caller worded: the ticket an earlier, stopped flow left, which the flow takes along. */
  stopTicketRef: (repoId: string, feature: string) => Promise<string | null> = async () => null,
): Promise<Record<string, unknown> | null> {
  let thread: Awaited<ReturnType<ThreadsService['get']>>;
  try {
    thread = await threads.get(input.projectId, input.threadId);
  } catch (error) {
    if (error instanceof NotFoundAppException) return null;
    throw error;
  }

  const identities = await Promise.all(input.repos.map((pin) => repos.findIdentity(pin.repoId)));
  const entries: Array<Record<string, unknown>> = [];
  for (const [index, pin] of input.repos.entries()) {
    const identity = identities[index];
    const worktree = thread.worktrees.find((candidate) => candidate.repoId === pin.repoId);
    if (!identity || !worktree) return null;
    const named = pin.tickets ?? threadTicketRefs(thread);
    const left = named.length < MAX_DISPATCH_TICKETS ? await stopTicketRef(pin.repoId, worktree.feature) : null;
    entries.push({
      repo: `${identity.owner}/${identity.name}`,
      feature: worktree.feature,
      specSha: pin.specSha,
      costCapUsd: pin.costCapUsd,
      tickets: left === null || named.includes(left) ? named : [...named, left],
    });
  }

  const totalCostCapUsd = input.repos
    .reduce((sum, pin) => sum.add(pin.costCapUsd), new Prisma.Decimal(0))
    .toFixed(4);
  return { kind: 'flowBundle', threadId: input.threadId, totalCostCapUsd, repos: entries, roles: { ...input.roles } };
}
