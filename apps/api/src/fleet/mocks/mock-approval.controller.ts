import { Body, Controller, Delete, Param, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { PermissionService } from '../../permissions/permission.service';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { MockDto } from './dto/mock.dto';
import { ApproveMockDto, MAX_VERSION, parseExpectedVersion } from './dto/mock-approval.dto';
import { toMockActor } from './mock-actor';
import { MockManageService } from './mock-manage.service';
import { MockReadService } from './mock-read.service';
import { MOCK_ROUTE_VARIANTS } from './mock-route.commands';
import { projectMockScope } from './mock-scope';
import type { Actor } from './mocks.service';

/**
 * The approval of one version of a mock. Both routes first apply the mock read rule of `MockReadService`, then refuse
 * what the change itself would refuse, so that no request is held for a change that cannot run.
 * `mock.approve` is ownable, so `RequiresGuard` lets an own-row holder through and the service compares the
 * creator of the mock's thread.
 */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@ApiResponse({ status: 403, description: 'Project membership or mock.approve is missing, or an own-row holder did not create the thread' })
@Controller('projects/:slug/mocks/:mockId/approval')
export class MockApprovalController {
  constructor(
    private readonly reads: MockReadService,
    private readonly routeGate: ApprovalRouteGate,
    private readonly manage: MockManageService,
    private readonly permissions: PermissionService,
  ) {}

  @Put()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.approve')
  @ApiOperation({ summary: 'Approve one version of a mock, replacing any earlier approval (mock.approve)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 404, description: 'mocks.notFound, or mocks.versionNotFound' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  @ApiResponse({ status: 410, description: 'mocks.versionExpired' })
  @ApprovalGated()
  async approve(
    @Param('mockId') mockId: string,
    @Body() dto: ApproveMockDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    return this.change(ctx, mockId, principal, MOCK_ROUTE_VARIANTS.approve, async (actor, canAny) => {
      await this.manage.assertCanApprove(actor, ctx.project.id, mockId, dto.version, canAny);
      return dto.version;
    });
  }

  @Delete()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.approve')
  @ApiOperation({ summary: 'Withdraw the approval of a mock (mock.approve)' })
  @ApiQuery({
    name: 'version',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: MAX_VERSION },
    description: 'The approved version the caller expects to withdraw; another one is mocks.approvalChanged',
  })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 400, description: 'mocks.input: the version is not a positive integer' })
  @ApiResponse({ status: 404, description: 'mocks.notFound' })
  @ApiResponse({ status: 409, description: 'mocks.archived, mocks.notApproved, or mocks.approvalChanged' })
  @ApprovalGated()
  async withdraw(
    @Param('mockId') mockId: string,
    @Query() query: Record<string, unknown>,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    const expected = parseExpectedVersion(query.version);
    // The expected version, else the one approved now, is frozen into a held request, which then withdraws that one
    // or nothing.
    return this.change(ctx, mockId, principal, MOCK_ROUTE_VARIANTS.withdraw, (actor, canAny) =>
      this.manage.assertCanWithdraw(actor, ctx.project.id, mockId, canAny, expected));
  }

  private async change(
    ctx: ProjectContext,
    mockId: string,
    principal: KodaPrincipal,
    variant: string,
    precheck: (actor: Actor, canAny: boolean) => Promise<number>,
  ) {
    const { id: projectId, slug } = ctx.project;
    // A hidden thread answers 404 before any request can be opened for its mock.
    await this.reads.requireVisibleMock(projectMockScope(projectId), mockId);
    // The guard has proved the key or its own-row form; an own-row holder is not `allowed` without the row.
    const { allowed } = await this.permissions.can(principal, 'mock.approve', { projectId });
    const version = await precheck(toMockActor(principal), allowed);
    const outcome = await this.routeGate.run<void>({
      key: 'mock.approve', variant, projectId, input: { slug, projectId, mockId, version },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(await this.reads.get(projectMockScope(projectId), mockId));
  }
}
