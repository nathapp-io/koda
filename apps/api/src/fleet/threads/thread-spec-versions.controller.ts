import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import type { ProjectContext } from '../../projects/project-context';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import { ThreadSpecVersionContentDto, ThreadSpecVersionDto } from './dto/thread-spec-version.dto';
import { ThreadSpecVersionsService } from './thread-spec-versions.service';

/**
 * thread-spec-panel-flow US-003: the owner's read of a worktree's stored spec drafts.
 *
 * The routes sit under the thread's own path and carry the thread read rule of `GET /projects/:slug/threads/:id` —
 * the same `ProjectMembershipGuard, RequiresGuard` pair and the same `thread.read` key — so a caller who cannot read
 * the thread is answered exactly as that route answers them. The thread is then resolved inside the project the slug
 * names, so a thread of another project is `threads.notFound` rather than a cross-project read.
 *
 * A draft's text is never in the list answer: the list is what the panel's tabs read to name a version, and the text
 * comes from the single-version read.
 */
@ApiTags('fleet threads')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@ApiParam({ name: 'id', required: true, schema: { type: 'string' }, description: 'The thread id' })
@ApiParam({ name: 'repoId', required: true, schema: { type: 'string' }, description: 'The repository of the worktree' })
@Controller('projects/:slug/threads/:id/worktrees/:repoId/spec-versions')
export class ThreadSpecVersionsController {
  constructor(private readonly versions: ThreadSpecVersionsService) {}

  @Get()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.read')
  @ApiOperation({ summary: "List a worktree's stored spec drafts, newest first (thread.read)" })
  @ApiResponse({ status: 200, type: [ThreadSpecVersionDto] })
  @ApiResponse({ status: 403, description: 'thread.read is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound when the thread is not in the project' })
  async list(@Param('id') id: string, @Param('repoId') repoId: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.versions.list(ctx.project.id, id, repoId));
  }

  @Get(':version')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.read')
  @ApiOperation({ summary: "Read one stored spec draft of a worktree, with its text (thread.read)" })
  @ApiParam({ name: 'version', required: true, schema: { type: 'integer', minimum: 1 } })
  @ApiResponse({ status: 200, type: ThreadSpecVersionContentDto })
  @ApiResponse({ status: 400, description: 'threads.input: the version is not a positive integer' })
  @ApiResponse({ status: 403, description: 'thread.read is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound, or threads.specVersionNotFound when that version is not stored' })
  async get(
    @Param('id') id: string,
    @Param('repoId') repoId: string,
    @Param('version') version: string,
    @CurrentProject() ctx: ProjectContext,
  ) {
    return JsonResponse.Ok(await this.versions.get(ctx.project.id, id, repoId, version));
  }
}
