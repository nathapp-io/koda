import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { MockDto } from './dto/mock.dto';
import { MockReadService } from './mock-read.service';

/** A project's thread mocks. The bytes of a version come from `MockContentController` only. */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@Controller('projects/:slug')
export class MocksController {
  constructor(private readonly mocks: MockReadService) {}

  @Get('threads/:threadId/mocks')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.read')
  @ApiOperation({ summary: "List a thread's mocks with their versions, most recently updated first (mock.read)" })
  @ApiResponse({ status: 200, type: [MockDto] })
  @ApiResponse({ status: 403, description: 'Project membership or mock.read is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound' })
  async list(@Param('threadId') threadId: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.mocks.listForThread(ctx.project.id, threadId));
  }

  @Get('mocks/:mockId')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.read')
  @ApiOperation({ summary: 'Read one mock with its versions (mock.read)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 403, description: 'Project membership or mock.read is missing' })
  @ApiResponse({ status: 404, description: 'mocks.notFound' })
  async get(@Param('mockId') mockId: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.mocks.get(ctx.project.id, mockId));
  }
}
