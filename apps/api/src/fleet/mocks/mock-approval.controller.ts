import { Body, Controller, Delete, Param, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { MockDto } from './dto/mock.dto';
import { ApproveMockDto } from './dto/mock-approval.dto';
import { MockReadService } from './mock-read.service';
import { MOCK_ROUTE_VARIANTS } from './mock-route.commands';

/**
 * The approval of one version of a mock. Both routes first apply the mock read rule of `MockReadService`.
 * `mock.approve` is ownable, so `RequiresGuard` lets an own-row holder through and the service compares the
 * creator of the mock's thread.
 */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@ApiResponse({ status: 403, description: 'Project membership or mock.approve is missing, or an own-row holder did not create the thread' })
@Controller('projects/:slug/mocks/:mockId/approval')
export class MockApprovalController {
  constructor(private readonly reads: MockReadService, private readonly routeGate: ApprovalRouteGate) {}

  @Put()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.approve')
  @ApiOperation({ summary: 'Approve one version of a mock, replacing any earlier approval (mock.approve)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 404, description: 'mocks.notFound, or mocks.versionNotFound' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  @ApiResponse({ status: 410, description: 'mocks.versionExpired' })
  @ApprovalGated()
  async approve(@Param('mockId') mockId: string, @Body() dto: ApproveMockDto, @CurrentProject() ctx: ProjectContext) {
    return this.change(ctx, mockId, MOCK_ROUTE_VARIANTS.approve, { version: dto.version });
  }

  @Delete()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.approve')
  @ApiOperation({ summary: 'Withdraw the approval of a mock (mock.approve)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 404, description: 'mocks.notFound' })
  @ApiResponse({ status: 409, description: 'mocks.archived, or mocks.notApproved' })
  @ApprovalGated()
  async withdraw(@Param('mockId') mockId: string, @CurrentProject() ctx: ProjectContext) {
    return this.change(ctx, mockId, MOCK_ROUTE_VARIANTS.withdraw, {});
  }

  private async change(ctx: ProjectContext, mockId: string, variant: string, body: { version?: number }) {
    const { id: projectId, slug } = ctx.project;
    // A hidden thread answers 404 before any request can be opened for its mock.
    await this.reads.requireVisibleMock(projectId, mockId);
    const outcome = await this.routeGate.run<void>({
      key: 'mock.approve', variant, projectId, input: { slug, projectId, mockId, ...body },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(await this.reads.get(projectId, mockId));
  }
}
