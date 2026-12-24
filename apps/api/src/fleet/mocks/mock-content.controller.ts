import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Readable } from 'node:stream';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { MockReadService } from './mock-read.service';
import { projectMockScope } from './mock-scope';

type BinaryReply = {
  type(contentType: string): BinaryReply;
  header(name: string, value: string): BinaryReply;
  send(body: Readable): unknown;
};

/**
 * The bytes of one mock version, bypassing the JSON envelope. They are HTML written by a model, so they are only
 * ever a download: never `text/html`, never inline.
 */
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
    return reply
      .type('application/octet-stream')
      .header('Content-Length', String(content.bytes))
      .header('Content-Disposition', `attachment; filename="${content.fileName}"`)
      .header('X-Content-Type-Options', 'nosniff')
      // A stored version never changes.
      .header('Cache-Control', 'private, max-age=86400')
      .send(content.body);
  }
}
