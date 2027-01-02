import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { resolveThreadWorktree } from '../threads/domain/chat-thread.domain';
import { ThreadsService } from '../threads/threads.service';
import { FLEET_FLOW_REPOSITORY, type FleetFlowRecord, type IFleetFlowRepository } from './domain/fleet-flow.domain';
import { FleetFlowsService, openThreadTicketId, type FlowBundleApproval, type FlowCreator } from './fleet-flows.service';

/** One repository of a bundle: the confirmed spec commit and the cost cap of its flow. */
export interface FlowBundlePin {
  repoId: string;
  specSha: string;
  costCapUsd: string;
  /** #849: refs of the tickets the flow delivers; absent takes the thread's own ticket. */
  tickets?: string[];
}

/** The validated bundle the owner approved once: a thread, its repositories and the shared roles. */
export interface FlowBundleInput {
  projectId: string;
  threadId: string;
  repos: FlowBundlePin[];
  roles: { reviewer: string; supervisor: string };
  /** mock-flow-checks: recorded on each flow that starts with a missing-mock gap; never required. */
  ackNoMock: boolean;
}

export interface StartedFlowBundle {
  /** The created flows, in the order they were processed (the pins' `repoId` order). */
  flows: FleetFlowRecord[];
}

/**
 * thread-spec-panel-flow US-006: the atomic already-approved bundle of flows ("talk first, approve
 * once"). One transaction writes one flow per repository pin; the owner's single approval is the
 * bundle's, so neither a `fleet.flow.start` ask nor the thread's tick is spent.
 *
 * Every pin is refused whole-bundle: a worktree whose published sha is no longer the pin's sha
 * (`fleet.flows.bundleStale`), a repository that already carries a live flow of this thread
 * (`fleet.flows.threadBusy`) and a repository the thread has no worktree for
 * (`threads.noWorktree`). Nothing is committed when any pin is refused.
 */
@Injectable()
export class FleetFlowBundleService {
  constructor(
    @Inject(FLEET_FLOW_REPOSITORY) private readonly flows: IFleetFlowRepository,
    private readonly threadFlows: FleetFlowsService,
    private readonly threads: ThreadsService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  /** The live flow of this thread on this repository, or null. Readers outside the flows module use this. */
  findLive(threadId: string, repoId: string): Promise<FleetFlowRecord | null> {
    return this.flows.findLiveForThread(threadId, repoId);
  }

  /** The open ticket an earlier, stopped flow of the feature left: a new flow takes it along (`insertFlow`). */
  async openStopTicketRef(repoId: string, feature: string): Promise<string | null> {
    return (await this.flows.findOpenStopTicket(repoId, feature))?.ref ?? null;
  }

  async start(
    input: FlowBundleInput,
    creator: FlowCreator,
    approval: FlowBundleApproval,
  ): Promise<StartedFlowBundle> {
    // `repoId` order fixes the order the thread row is locked in, so two concurrent bundles of the
    // same thread cannot deadlock and the second one meets the first one's flows.
    const pins = [...input.repos].sort((left, right) => (left.repoId < right.repoId ? -1 : left.repoId > right.repoId ? 1 : 0));
    return this.txManager.run(async () => {
      const flows: FleetFlowRecord[] = [];
      for (const pin of pins) {
        // The thread row lock serialises the whole bundle: the second of two concurrent calls waits
        // here, and finds the first call's flows in its live checks below.
        const thread = await this.threads.lockForFlow(input.projectId, input.threadId, pin.repoId);
        if (thread.publishedSha !== pin.specSha) {
          throw new ConflictAppException({ repoId: pin.repoId }, 'fleet.flows.bundleStale');
        }
        const live = await this.flows.findLiveForThread(thread.id, pin.repoId);
        if (live) throw new ConflictAppException({ flowId: live.id }, 'fleet.flows.threadBusy');

        // `lockForFlow` already refused a repository the thread has no worktree for; this reads the
        // checkout's own feature and spec path for the flow it starts.
        const { repoId, feature, specPath, uiMockGap } = resolveThreadWorktree(thread.worktrees, pin.repoId);
        // Read here, when the flow is created: a mock may have been committed while the request was held.
        const slugs = await this.threads.committedMockSlugs(thread.id, repoId);
        flows.push(await this.threadFlows.createApproved({
          projectId: thread.projectId,
          repoId,
          threadId: thread.id,
          branch: `feat/${feature}`,
          specSha: pin.specSha,
          pinnedRunnerId: thread.runnerId,
          mocks: { gap: uiMockGap, feature, slugs },
          threadTicketId: openThreadTicketId(thread),
        }, {
          entry: 'THREAD',
          // One feature per flow, the checkout's own spec: a bundle has no shared cap and no
          // dependencies between the flows of its repositories.
          features: [{ feature, specPath, dependsOn: [], ...(pin.tickets === undefined ? {} : { tickets: pin.tickets }) }],
          roles: input.roles,
          costCapUsd: pin.costCapUsd,
          ackNoMock: input.ackNoMock,
        }, creator, approval));
      }
      return { flows };
    });
  }
}
