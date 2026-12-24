import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { MockDto, MockListDto } from './dto/mock.dto';
import { MOCK_LIST_LIMIT, MOCK_LIST_MAX_PAGE, parseMockListQuery } from './mock-list-query';
import { MockReadService } from './mock-read.service';
import { projectMockScope } from './mock-scope';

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
    return JsonResponse.Ok(await this.mocks.listForThread(projectMockScope(ctx.project.id), threadId));
  }

  @Get('mocks')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.read')
  @ApiOperation({ summary: "List the project's mocks, most recently updated first (mock.read)" })
  @ApiQuery({ name: 'status', required: false, enum: ['active', 'archived', 'all'], description: 'Default active' })
  @ApiQuery({ name: 'approved', required: false, enum: ['true', 'false'] })
  @ApiQuery({ name: 'openComments', required: false, enum: ['true'], description: 'Only mocks with an open comment' })
  @ApiQuery({ name: 'ticketId', required: false, schema: { type: 'string', minLength: 1, maxLength: 64 } })
  @ApiQuery({ name: 'page', required: false, schema: { type: 'integer', minimum: 1, maximum: MOCK_LIST_MAX_PAGE, default: 1 } })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', minimum: 1, maximum: MOCK_LIST_LIMIT, default: MOCK_LIST_LIMIT } })
  @ApiResponse({ status: 200, type: MockListDto })
  @ApiResponse({ status: 400, description: 'mocks.input' })
  @ApiResponse({ status: 403, description: 'Project membership or mock.read is missing' })
  async listForProject(@Query() query: Record<string, unknown>, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.mocks.listForProject(ctx.project.id, parseMockListQuery(query)));
  }

  @Get('mocks/:mockId')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.read')
  @ApiOperation({ summary: 'Read one mock with its versions (mock.read)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 403, description: 'Project membership or mock.read is missing' })
  @ApiResponse({ status: 404, description: 'mocks.notFound' })
  async get(@Param('mockId') mockId: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.mocks.get(projectMockScope(ctx.project.id), mockId));
  }
}
