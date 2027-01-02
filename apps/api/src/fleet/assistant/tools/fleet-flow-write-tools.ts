import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalRequestQueries } from '../../../approvals/approval-request.queries';
import { FleetFlowBundleService } from '../../flows/fleet-flow-bundle.service';
import { FlowRepoReadiness } from '../../flows/flow-repo-readiness.service';
import { FleetReposService } from '../../repos/fleet-repos.service';
import { FleetTicketsService } from '../../tickets/fleet-tickets.service';
import { ThreadsService } from '../../threads/threads.service';
import { AssistantToolRegistry } from '../assistant-tool.registry';
import { startFlowTool } from './start-flow-tool';

/**
 * thread-spec-panel-flow US-008: the flow write tool group — `koda_start_flow`, the one-approval bundle of flows
 * for the thread's drafted specs. It registers with the registry at bootstrap, like the other groups.
 *
 * It reads the thread through `ThreadsService` and the live flows and the start through `FleetFlowBundleService`,
 * which `FlowsModule` exports for readers outside the flows module: the assistant never touches flow persistence.
 * It registers no command of its own — `AssistantToolCommands` does that for every write tool.
 */
@Injectable()
export class FleetFlowWriteTools implements OnModuleInit {
  constructor(
    private readonly registry: AssistantToolRegistry,
    private readonly threads: ThreadsService,
    private readonly bundle: FleetFlowBundleService,
    private readonly approvals: ApprovalRequestQueries,
    private readonly repos: FleetReposService,
    private readonly readiness: FlowRepoReadiness,
    private readonly tickets: FleetTicketsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(startFlowTool(this.threads, this.bundle, this.approvals, this.repos, this.readiness, this.tickets));
  }
}
