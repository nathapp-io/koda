import { afterEach, describe, expect, it, vi } from 'vitest';
import { Global, Module } from '@nestjs/common';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { Test, type TestingModule } from '@nestjs/testing';
import { PrismaModule, PrismaService } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { ApprovalAskService } from '../../approvals/approval-ask.service';
import { AuditLogModule } from '../../audit/audit-log.module';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { FleetReposModule } from '../repos/fleet-repos.module';
import { FleetReposService } from '../repos/fleet-repos.service';
import { ThreadsModule } from '../threads/threads.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import { ProjectAccessService } from '../../projects/project-access.service';
import { RequiresGuard } from '../../permissions/requires.guard';
import { PermissionService } from '../../permissions/permission.service';
import { ThreadsService } from '../threads/threads.service';
import { ApprovalCommandRegistry, type ApprovalCommand } from '../../approvals/approval-command.registry';
import { FleetFlowStartCommand } from './fleet-flow-start.command';
import { FleetFlowBundleCommand } from './fleet-flow-bundle.command';
import { ThreadFlowBundlesController } from './thread-flow-bundles.controller';
import { FleetFlowsService } from './fleet-flows.service';
import { FleetFlowBundleService } from './fleet-flow-bundle.service';
import { FlowsModule } from './flows.module';
import { FLEET_FLOW_REPOSITORY } from './domain/fleet-flow.domain';
import { PrismaFleetFlowRepository } from './prisma-fleet-flow.repository';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { ProjectsModule } from '../../projects/projects.module';
import { ProjectsService } from '../../projects/projects.service';
import { FleetFlowsController } from './fleet-flows.controller';
import { FLOW_STOP_VARIANT, NAX_FLOW_CREATE_VARIANT } from './flow-route.commands';
import { ProjectFlowsController } from './project-flows.controller';
import { FleetFlowOverviewService } from './fleet-flow-overview.service';
import { ProjectFlowOverviewController } from './project-flow-overview.controller';
import { FLEET_CFG } from '../../config/fleet.config';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { FleetReviewsModule } from '../reviews/fleet-reviews.module';
import { FleetReviewClaimService } from '../reviews/fleet-review-claim.service';
import { FleetFlowAdvanceService } from './fleet-flow-advance.service';
import { FleetFlowCallsService } from './fleet-flow-calls.service';
import { FleetFlowTicker } from './fleet-flow.ticker';
import { PrismaFleetFlowStepRepository } from './prisma-fleet-flow-step.repository';
import { FLEET_FLOW_STEP_REPOSITORY } from './domain/fleet-flow-step.domain';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { OutboxModule } from '../../outbox/outbox.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import { FleetTicketsModule } from '../tickets/fleet-tickets.module';
import { FleetTicketsService } from '../tickets/fleet-tickets.service';
import { FleetJobTicketEffects } from '../tickets/fleet-job-ticket.effects';
import { TicketsModule } from '../../tickets/tickets.module';
import { TicketsService } from '../../tickets/tickets.service';
import { FleetFlowStopTicketSubscriber } from './fleet-flow-stop-ticket.subscriber';
import { FleetRulingsModule } from '../rulings/fleet-rulings.module';
import { FleetPrRulingsService } from '../rulings/fleet-pr-rulings.service';

const stubPublisher = { register: vi.fn() };
@Global()
@Module({
  providers: [
    { provide: OutboxService, useValue: { record: vi.fn() } },
    { provide: FanOutPublisher, useValue: stubPublisher },
  ],
  exports: [OutboxService, FanOutPublisher],
})
class StubOutboxModule {}
@Module({ providers: [{ provide: ActorPrincipalLoader, useValue: { load: vi.fn() } }], exports: [ActorPrincipalLoader] })
class StubAuthRepositoryModule {}
@Module({ providers: [{ provide: FleetJobTicketEffects, useValue: { commentOnFlowTicket: vi.fn() } }, { provide: FleetTicketsService, useValue: {} }], exports: [FleetJobTicketEffects, FleetTicketsService] })
class StubFleetTicketsModule {}
@Module({ providers: [{ provide: TicketsService, useValue: { create: vi.fn() } }], exports: [TicketsService] })
class StubTicketsModule {}
@Module({
  providers: [{ provide: FleetPrRulingsService, useValue: { ruledItemIds: vi.fn(async () => []), createForFlow: vi.fn(), commentRefused: vi.fn() } }],
  exports: [FleetPrRulingsService],
})
class StubFleetRulingsModule {}

@Module({
  providers: [
    ApprovalCommandRegistry,
    { provide: ApprovalAskService, useValue: { open: vi.fn(), close: vi.fn() } },
    { provide: ApprovalRouteGate, useValue: { run: vi.fn() } },
  ],
  exports: [ApprovalCommandRegistry, ApprovalAskService, ApprovalRouteGate],
})
class StubApprovalEngineModule {}
@Module({ providers: [{ provide: AuditRecorder, useValue: { record: vi.fn() } }], exports: [AuditRecorder] })
class StubAuditLogModule {}
@Module({ providers: [{ provide: FleetActivityService, useValue: { record: vi.fn() } }], exports: [FleetActivityService] })
class StubFleetActivityModule {}
@Module({
  providers: [{ provide: FleetReposService, useValue: { findByIdentity: vi.fn(), lockById: vi.fn() } }],
  exports: [FleetReposService],
})
class StubFleetReposModule {}
@Module({
  providers: [{ provide: ThreadsService, useValue: { lockForFlow: vi.fn(), consumePreApproval: vi.fn() } }],
  exports: [ThreadsService],
})
class StubThreadsModule {}
@Module({
  providers: [
    { provide: GitHubAppClient, useValue: {} },
    { provide: GitLabRepoCredentials, useValue: {} },
    { provide: GitLabAccessChecker, useValue: {} },
  ],
  exports: [GitHubAppClient, GitLabRepoCredentials, GitLabAccessChecker],
})
class StubGitBrokerModule {}
@Module({ providers: [{ provide: ProjectsService, useValue: {} }], exports: [ProjectsService] })
class StubProjectsModule {}
@Module({ providers: [{ provide: FleetJobsService, useValue: { dispatch: vi.fn() } }], exports: [FleetJobsService] })
class StubFleetJobsModule {}
@Module({ providers: [{ provide: FleetReviewClaimService, useValue: {} }], exports: [FleetReviewClaimService] })
class StubFleetReviewsModule {}
const stubTxManager = { run: vi.fn((fn: () => Promise<unknown>) => fn()), getClient: vi.fn(), isInTransaction: vi.fn(() => false) };
@Module({
  providers: [
    { provide: ProjectAccessService, useValue: {} },
    { provide: ProjectMembershipGuard, useValue: {} },
    { provide: PermissionService, useValue: {} },
    { provide: FLEET_CFG, useValue: testFleetConfig() },
  ],
  exports: [ProjectAccessService, ProjectMembershipGuard, PermissionService, FLEET_CFG],
})
class StubProjectAccessModule {}
@Module({
  providers: [
    { provide: TRANSACTION_MANAGER, useValue: stubTxManager },
    { provide: PrismaService, useValue: { client: {} } },
  ],
  exports: [TRANSACTION_MANAGER, PrismaService],
})
class StubPrismaModule {}

describe('FlowsModule', () => {
  let testingModule: TestingModule | undefined;
  afterEach(async () => {
    await testingModule?.close();
    testingModule = undefined;
  });

  it('registers the primary flow-start command without replacing other commands', () => {
    const registry = new ApprovalCommandRegistry();
    const budget = { key: 'fleet.budget.override', parse: vi.fn(), execute: vi.fn() } as unknown as ApprovalCommand;
    const shell = { key: 'fleet.job.shell.escalate', parse: vi.fn(), execute: vi.fn() } as unknown as ApprovalCommand;
    registry.register(budget);
    registry.register(shell);
    const start = { key: 'fleet.flow.start' } as FleetFlowStartCommand;
    const module = new FlowsModule(registry, start);

    module.onModuleInit();

    expect(registry.get('fleet.flow.start')).toBe(start);
    expect(registry.get('fleet.budget.override')).toBe(budget);
    expect(registry.get('fleet.job.shell.escalate')).toBe(shell);
  });

  it('compiles the real module without a database and registers the command through its repository token', async () => {
    stubPublisher.register.mockClear();
    testingModule = await Test.createTestingModule({ imports: [StubOutboxModule, FlowsModule] })
      .overrideModule(OutboxModule).useModule(StubOutboxModule)
      .overrideModule(AuthRepositoryModule).useModule(StubAuthRepositoryModule)
      .overrideModule(FleetTicketsModule).useModule(StubFleetTicketsModule)
      .overrideModule(TicketsModule).useModule(StubTicketsModule)
      .overrideModule(FleetRulingsModule).useModule(StubFleetRulingsModule)
      .overrideModule(ApprovalEngineModule).useModule(StubApprovalEngineModule)
      .overrideModule(AuditLogModule).useModule(StubAuditLogModule)
      .overrideModule(FleetActivityModule).useModule(StubFleetActivityModule)
      .overrideModule(FleetReposModule).useModule(StubFleetReposModule)
      .overrideModule(ThreadsModule).useModule(StubThreadsModule)
      .overrideModule(GitBrokerModule).useModule(StubGitBrokerModule)
      .overrideModule(ProjectsModule).useModule(StubProjectsModule)
      .overrideModule(ProjectAccessModule).useModule(StubProjectAccessModule)
      .overrideModule(FleetJobsModule).useModule(StubFleetJobsModule)
      .overrideModule(FleetReviewsModule).useModule(StubFleetReviewsModule)
      .overrideProvider(ProjectMembershipGuard).useValue({})
      .overrideProvider(ProjectAccessService).useValue({})
      .overrideProvider(RequiresGuard).useValue({})
      .overrideModule(PrismaModule).useModule(StubPrismaModule)
      .overrideProvider(PrismaFleetFlowRepository)
      .useValue({ lockById: vi.fn(), findById: vi.fn(), approve: vi.fn(), stop: vi.fn() })
      .compile();
    await testingModule.init();
    expect(testingModule.get(ApprovalCommandRegistry, { strict: false }).get('fleet.flow.start'))
      .toBeInstanceOf(FleetFlowStartCommand);
    expect(testingModule.get(FLEET_FLOW_REPOSITORY, { strict: false }))
      .toBe(testingModule.get(PrismaFleetFlowRepository, { strict: false }));
    // The create service is wired with the thread and repo services another module exports, not with
    // their repositories: a flows service that read either repository would break the layering.
    expect(testingModule.get(FleetFlowsService, { strict: false })).toBeInstanceOf(FleetFlowsService);
    expect(testingModule.get(FleetFlowBundleService, { strict: false })).toBeInstanceOf(FleetFlowBundleService);
    expect(testingModule.get(FleetFlowsController, { strict: false })).toBeInstanceOf(FleetFlowsController);
    // US-007: the bundle route's own command is wired beside the primary start command, under its variant.
    expect(testingModule.get(ThreadFlowBundlesController)).toBeInstanceOf(ThreadFlowBundlesController);
    expect(testingModule.get(FleetFlowBundleCommand, { strict: false })).toBeInstanceOf(FleetFlowBundleCommand);
    expect(testingModule.get(ApprovalCommandRegistry).get('fleet.flow.start', 'rest:fleet-thread-flow.bundle'))
      .toBeInstanceOf(FleetFlowBundleCommand);
    expect(testingModule.get(ApprovalCommandRegistry).get('fleet.flow.create', NAX_FLOW_CREATE_VARIANT)).toBeDefined();
    expect(testingModule.get(ProjectFlowsController)).toBeInstanceOf(ProjectFlowsController);
    expect(testingModule.get(FleetFlowOverviewService)).toBeInstanceOf(FleetFlowOverviewService);
    expect(testingModule.get(ProjectFlowOverviewController)).toBeInstanceOf(ProjectFlowOverviewController);
    expect(testingModule.get(ApprovalCommandRegistry).get('fleet.flow.stop', FLOW_STOP_VARIANT)).toBeDefined();
    expect(testingModule.get(FleetFlowTicker)).toBeInstanceOf(FleetFlowTicker);
    expect(testingModule.get(FleetFlowAdvanceService)).toBeInstanceOf(FleetFlowAdvanceService);
    expect(testingModule.get(FleetFlowCallsService)).toBeInstanceOf(FleetFlowCallsService);
    expect(testingModule.get(FleetFlowStopTicketSubscriber)).toBeInstanceOf(FleetFlowStopTicketSubscriber);
    expect(stubPublisher.register).toHaveBeenCalledWith('fleet_flow_stopped', expect.any(Function));
    expect(testingModule.get(PrismaFleetFlowStepRepository)).toBeInstanceOf(PrismaFleetFlowStepRepository);
    expect(testingModule.get(FLEET_FLOW_STEP_REPOSITORY)).toBe(testingModule.get(PrismaFleetFlowStepRepository));
  });
});
