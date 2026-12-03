import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import type { Readable } from 'node:stream';
import type { KodaPrincipal } from '../../../auth/principal/koda-principal.types';
import { Requires } from '../../../permissions/requires.decorator';
import { RequiresGuard } from '../../../permissions/requires.guard';
import { CurrentProject } from '../../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../../projects/project-membership.guard';
import type { ProjectContext } from '../../../projects/project-context';
import { ThreadImagesService } from './thread-images.service';

type BinaryReply = {
  type(contentType: string): BinaryReply;
  header(name: string, value: string): BinaryReply;
  send(body: Readable): unknown;
};

/** Raw image responses intentionally bypass the JSON response envelope. */
@ApiTags('fleet threads')
@ApiBearerAuth()
@ApiProduces('image/png', 'image/jpeg', 'image/gif', 'image/webp')
@Controller()
export class ThreadImageReadController {
  constructor(private readonly images: ThreadImagesService) {}

  @Get('projects/:slug/threads/:id/images/:imageId')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.read')
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiOperation({ summary: 'Read an image attached to a project chat thread (thread.read)' })
  @ApiResponse({
    status: 200,
    description: 'Raw image bytes; private cache and nosniff headers',
    content: Object.fromEntries(['image/png', 'image/jpeg', 'image/gif', 'image/webp'].map((mime) => [mime, { schema: { type: 'string', format: 'binary' } }])),
  })
  @ApiResponse({ status: 403, description: 'Project membership or thread.read is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound or threads.imageNotFound' })
  @ApiResponse({ status: 410, description: 'threads.imageExpired' })
  async readProjectImage(
    @Param('id') threadId: string,
    @Param('imageId') imageId: string,
    @CurrentProject() project: ProjectContext,
    @Principal() principal: KodaPrincipal,
    @Res() reply: BinaryReply,
  ) {
    const result = await this.images.readForThread({ kind: 'project', projectId: project.project.id }, principal, threadId, imageId);
    return reply
      .type(result.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', 'inline')
      .header('Cache-Control', 'private, max-age=86400')
      .send(result.body);
  }

  @Get('threads/:id/images/:imageId')
  @UseGuards(RequiresGuard)
  @Requires('thread.workspace.read')
  @ApiOperation({ summary: 'Read an image attached to one of the caller’s workspace chat threads (thread.workspace.read)' })
  @ApiResponse({
    status: 200,
    description: 'Raw image bytes; private cache and nosniff headers',
    content: Object.fromEntries(['image/png', 'image/jpeg', 'image/gif', 'image/webp'].map((mime) => [mime, { schema: { type: 'string', format: 'binary' } }])),
  })
  @ApiResponse({ status: 403, description: 'thread.workspace.read is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound or threads.imageNotFound' })
  @ApiResponse({ status: 410, description: 'threads.imageExpired' })
  async readWorkspaceImage(
    @Param('id') threadId: string,
    @Param('imageId') imageId: string,
    @Principal() principal: KodaPrincipal,
    @Res() reply: BinaryReply,
  ) {
    const result = await this.images.readForThread({ kind: 'workspace', userId: principal.id }, principal, threadId, imageId);
    return reply
      .type(result.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', 'inline')
      .header('Cache-Control', 'private, max-age=86400')
      .send(result.body);
  }
}
