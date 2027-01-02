import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { OutboxCoreModule } from '../../outbox/outbox-core.module';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { mcpConfig } from '../../config/mcp.config';
import { CommentsModule } from '../../comments/comments.module';
import { MemoryModule } from '../../memory/memory.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { ProjectsModule } from '../../projects/projects.module';
import { TicketLinksModule } from '../../ticket-links/ticket-links.module';
import { TicketsModule } from '../../tickets/tickets.module';
import { LiveModule } from '../../live/live.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { FleetRulingsModule } from '../rulings/fleet-rulings.module';
import { PrRulingTools } from './tools/pr-ruling-tools';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { FleetTicketsModule } from '../tickets/fleet-tickets.module';
import { FlowsModule } from '../flows/flows.module';
import { FleetReposModule } from '../repos/fleet-repos.module';
import { ThreadsModule } from '../threads/threads.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { RepoFilesModule } from '../repo-config/repo-files.module';
import { LogsModule } from '../logs/logs.module';
import { MocksModule } from '../mocks/mocks.module';
import { RunnersModule } from '../runners/runners.module';
import { SyncModule } from '../sync/sync.module';
import { ASSISTANT_ACTION_REQUEST_REPOSITORY } from './requests/assistant-action-request.domain';
import { AssistantActionOutcomeSubscriber } from './requests/assistant-action-outcome.subscriber';
import { PrismaAssistantActionRequestRepository } from './requests/prisma-assistant-action-request.repository';
import { THREAD_OUTCOME_REPOSITORY } from './outcomes/thread-outcome.domain';
import { PrismaThreadOutcomeRepository } from './outcomes/prisma-thread-outcome.repository';
import { ThreadOutcomeSubscriber } from './outcomes/thread-outcome.subscriber';
import { ASSISTANT_TOOL_CALL_REPOSITORY, PROJECT_COUNTS_READER } from './assistant-tool-call.domain';
import { AssistantToolExecutor } from './assistant-tool.executor';
import { AssistantToolRegistry } from './assistant-tool.registry';
import { AssistantToolCommands } from './commands/assistant-tool-commands';
import { PrismaAssistantToolCallRepository } from './prisma-assistant-tool-call.repository';
import { McpController } from './mcp/mcp.controller';
import { RunnerToolController } from './runner-tool.controller';
import { RunnerToolService } from './runner-tool.service';
import { ActionTools } from './tools/action-tools';
import { FleetTools } from './tools/fleet-tools';
import { FleetWriteTools } from './tools/fleet-write-tools';
import { FleetFlowWriteTools } from './tools/fleet-flow-write-tools';
import { KnowledgeTools } from './tools/knowledge-tools';
import { MemoryWriteTools } from './tools/memory-write-tools';
import { MockCommentTools } from './tools/mock-comment-tools';
import { MockTools } from './tools/mock-tools';
import { TicketTools } from './tools/ticket-tools';
import { TicketWriteTools } from './tools/ticket-write-tools';
import { WorkspaceTools } from './tools/workspace-tools';

/** Fleet S5b: the API-owned koda tools a THREAD session calls through the runner. Tool groups join as providers. */
@Module({
  imports: [
    ApprovalEngineModule,
    OutboxCoreModule,
    ProjectAccessModule, TicketsModule, CommentsModule, TicketLinksModule,
    // US-004: the services the fleet read tools call (each module exports its service only). The approval read tool
    // goes through `ApprovalRequestQueries`, which `ApprovalEngineModule` exports.
    FleetRulingsModule, FleetJobsModule, AnalyticsModule, RunnersModule, LogsModule,
    // US-005: the runner tool route fences through the sync module's FenceService (1b-D8).
    SyncModule,
    // US-004: the memory read tool's service. No cycle: nothing reachable from MemoryModule imports a fleet module.
    MemoryModule,
    // US-006: the documentation tools read the project's knowledge index and its indexed chunks (1c-c-D13).
    KnowledgeModule,
    RepoFilesModule,
    // US-003: `koda_my_projects` reaches its projects through ProjectsService (already in this graph via
    // MemoryModule); the import is what makes the service injectable here.
    ProjectsModule,
    LiveModule,
    // S5b US-007: the MCP route reads MCP_ENABLED through its own namespaced config (3-D19).
    ConfigModule.forFeature(mcpConfig),
    // thread-spec-panel-flow US-008: `koda_start_flow` reads the thread and its worktrees and starts the bundle
    // through the flows module's exported service. Neither module imports this one, so no cycle is added.
    ThreadsModule,
    FlowsModule,
    // #849: the start tool checks the tickets a flow is started with.
    FleetTicketsModule,
    // The flow bundle card names each pinned repository as `owner/name` through the repos service.
    FleetReposModule,
    // mocks-core: the mock tools publish, edit and read through MocksService; the comment tools use MockCommentsService.
    MocksModule,
  ],
  controllers: [RunnerToolController, McpController],
  providers: [
    AssistantToolRegistry,
    AssistantActionOutcomeSubscriber,
    PrismaAssistantActionRequestRepository,
    { provide: ASSISTANT_ACTION_REQUEST_REPOSITORY, useExisting: PrismaAssistantActionRequestRepository },
    // thread-pipeline-awareness US-005: the thread's outcome ledger and the subscriber that reads the event off the
    // outbox. Both are module-internal, like the action-request pair above.
    ThreadOutcomeSubscriber,
    PrismaThreadOutcomeRepository,
    { provide: THREAD_OUTCOME_REPOSITORY, useExisting: PrismaThreadOutcomeRepository },
    PrismaAssistantToolCallRepository,
    { provide: ASSISTANT_TOOL_CALL_REPOSITORY, useExisting: PrismaAssistantToolCallRepository },
    // 1d2-D7: the same repository answers the workspace tool's counts through its own interface.
    { provide: PROJECT_COUNTS_READER, useExisting: PrismaAssistantToolCallRepository },
    AssistantToolExecutor,
    RunnerToolService,
    TicketTools,
    FleetTools,
    KnowledgeTools,
    WorkspaceTools,
    // S5b 2a US-003: the pilot write tool and the scoped action read. It registers on init, like the other groups.
    ActionTools,
    // S5b 2b1 US-003: the ticket write group. `koda_create_tickets` registers on init (2b1-D8).
    TicketWriteTools,
    // S5b 2b2 US-003: the fleet write group. `koda_dispatch_job` registers on init (2b2-D8) and dispatches through
    // FleetJobsModule's service; KnowledgeModule resolves the repository the input names.
    FleetWriteTools,
    // thread-spec-panel-flow US-008: the flow write group. `koda_start_flow` registers on init and starts through
    // FlowsModule's `FleetFlowBundleService`; ThreadsModule answers the thread it covers.
    FleetFlowWriteTools,
    PrRulingTools,
    // S5b 2b1 US-006: the memory write group. `koda_add_memory` registers on init (2b1-D8) and upserts through
    // the repository MemoryModule already exports.
    MemoryWriteTools,
    // mocks-core: the mock tools. They write at once, with no approval, and register on init.
    MockTools,
    MockCommentTools,
    AssistantToolCommands,
  ],
  exports: [AssistantToolRegistry, AssistantToolExecutor],
})
export class AssistantModule {}
