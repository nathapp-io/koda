import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { sendMockContent, type BinaryReply } from './mock-content-reply';
import { MockReadService } from './mock-read.service';
import { projectMockScope } from './mock-scope';

/** The bytes of one mock version of a project, answered by `sendMockContent`. */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@ApiProduces('application/octet-stream')
@Controller()
export class MockContentController {
  constructor(private readonly mocks: MockReadService) {}

  @Get('projects/:slug/mocks/:mockId/versions/:version/content')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.read')
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'version', required: true, schema: { type: 'integer', minimum: 1 } })
  @ApiOperation({ summary: 'Download the document of one mock version (mock.read)' })
  @ApiResponse({
    status: 200,
    description: 'Raw bytes as an attachment; private cache and nosniff headers',
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({ status: 400, description: 'mocks.input: the version is not a positive integer' })
  @ApiResponse({ status: 403, description: 'Project membership or mock.read is missing' })
  @ApiResponse({ status: 404, description: 'mocks.notFound' })
  @ApiResponse({ status: 410, description: 'mocks.versionExpired' })
  async read(
    @Param('mockId') mockId: string,
    @Param('version') version: string,
    @CurrentProject() ctx: ProjectContext,
    @Res() reply: BinaryReply,
  ) {
    const content = await this.mocks.readContent(projectMockScope(ctx.project.id), mockId, version);
    return sendMockContent(reply, content);
  }
}
