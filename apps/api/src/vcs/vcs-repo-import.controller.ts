import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../approvals/route/approval-route-gate';
import { Requires } from '../permissions/requires.decorator';
import { RequiresGuard } from '../permissions/requires.guard';
import { CurrentProject } from '../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../projects/project-membership.guard';
import { ProjectContext } from '../projects/project-context';
import { RepoImportDto, RepoImportSettingsDto } from './dto/repo-import.dto';
import { SyncResultDto } from './dto/sync-result.dto';
import { VCS_ROUTE_VARIANTS } from './vcs-route.commands';
import { VcsRepoImportService } from './vcs-repo-import.service';

/**
 * US-006: the issue-import records of a project's repositories.
 *
 * Every route is scoped to the project in `:slug`, and every `/:repoId` route refuses a repo of another
 * project (404) before the approval gate runs — so a refused call opens no request.
 */
@ApiTags('vcs')
@ApiBearerAuth()
@Controller('/projects/:slug/vcs/repo-imports')
@UseGuards(ProjectMembershipGuard, RequiresGuard)
export class VcsRepoImportController {
  constructor(
    private readonly repoImports: VcsRepoImportService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  /**
   * GET /projects/:slug/vcs/repo-imports
   * One entry per repo-bound record of the project, ordered by creation.
   */
  @Get()
  @Requires('vcs.connection.read')
  @ApiOperation({ summary: 'List the project\'s per-repository issue imports' })
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 200, description: 'The repo-bound records', type: [RepoImportDto] })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden - project access and vcs.connection.read required' })
  async list(@CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.repoImports.list(ctx.project.id));
  }

  /**
   * POST /projects/:slug/vcs/repo-imports/:repoId
   * Create the issue import of one of the project's repositories.
   */
  @Post('/:repoId')
  @Requires('vcs.connection.create')
  @ApprovalGated()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create the issue import of one of the project\'s repositories' })
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'repoId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 201, description: 'The created repo-bound record', type: RepoImportDto })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden - project access and vcs.connection.create required' })
  @ApiResponse({ status: 404, description: 'Project or repository not found' })
  @ApiResponse({ status: 409, description: 'The repository already has an import record' })
  async create(
    @Param('repoId') repoId: string,
    @Body() dto: RepoImportSettingsDto,
    @CurrentProject() ctx: ProjectContext,
  ) {
    // The preflight runs before the gate: a refused call opens no approval request, and an approved one
    // re-checks the same two conditions when it executes (`VcsRepoImportService.create`).
    await this.repoImports.requireRepo(ctx.project.id, repoId);
    await this.repoImports.assertNoRecord(repoId);

    const outcome = await this.routeGate.run<RepoImportDto>({
      key: 'vcs.connection.create',
      variant: VCS_ROUTE_VARIANTS.repoImportCreate,
      projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, repoId, settings: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * PATCH /projects/:slug/vcs/repo-imports/:repoId
   * Change the settings of one of the project's repositories' imports.
   */
  @Patch('/:repoId')
  @Requires('vcs.connection.update')
  @ApprovalGated()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update one of the project\'s per-repository issue imports' })
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'repoId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 200, description: 'The updated repo-bound record', type: RepoImportDto })
  @ApiResponse({ status: 400, description: 'Invalid settings' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden - project access and vcs.connection.update required' })
  @ApiResponse({ status: 404, description: 'Project, repository or import record not found' })
  async update(
    @Param('repoId') repoId: string,
    @Body() dto: RepoImportSettingsDto,
    @CurrentProject() ctx: ProjectContext,
  ) {
    // The preflight runs before the gate, so a refused call opens no approval request; the command
    // re-checks the same record when it executes (a record deleted and recreated in between answers 404).
    await this.repoImports.requireRepo(ctx.project.id, repoId);
    const record = await this.repoImports.requireRecord(ctx.project.id, repoId);

    const outcome = await this.routeGate.run<RepoImportDto>({
      key: 'vcs.connection.update',
      variant: VCS_ROUTE_VARIANTS.repoImportUpdate,
      projectId: ctx.project.id,
      input: {
        slug: ctx.project.slug, projectId: ctx.project.id, repoId, connectionId: record.id, settings: dto,
      },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * DELETE /projects/:slug/vcs/repo-imports/:repoId
   * Delete the issue import of one of the project's repositories; the project's legacy record stays.
   */
  @Delete('/:repoId')
  @Requires('vcs.connection.delete')
  @ApprovalGated()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete one of the project\'s per-repository issue imports' })
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'repoId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 204, description: 'The record was deleted' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden - project access and vcs.connection.delete required' })
  @ApiResponse({ status: 404, description: 'Project, repository or import record not found' })
  async remove(@Param('repoId') repoId: string, @CurrentProject() ctx: ProjectContext): Promise<void> {
    await this.repoImports.requireRepo(ctx.project.id, repoId);
    const record = await this.repoImports.requireRecord(ctx.project.id, repoId);

    const outcome = await this.routeGate.run<null>({
      key: 'vcs.connection.delete',
      variant: VCS_ROUTE_VARIANTS.repoImportDelete,
      projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, repoId, connectionId: record.id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return undefined;
  }

  /**
   * POST /projects/:slug/vcs/repo-imports/:repoId/sync
   * Import this repository's issues now.
   */
  @Post('/:repoId/sync')
  @Requires('vcs.sync.all')
  @ApprovalGated()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Import the issues of one of the project\'s repositories now' })
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'repoId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 200, description: 'The import summary', type: SyncResultDto })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden - project access and vcs.sync.all required' })
  @ApiResponse({ status: 404, description: 'Project, repository or import record not found' })
  async sync(@Param('repoId') repoId: string, @CurrentProject() ctx: ProjectContext) {
    // The preflight runs before the gate, so a refused call opens no approval request; the command
    // re-reads the pinned record when it executes (a record deleted or replaced in between answers 404).
    await this.repoImports.requireRepo(ctx.project.id, repoId);
    const record = await this.repoImports.requireRecord(ctx.project.id, repoId);

    const outcome = await this.routeGate.run<SyncResultDto>({
      key: 'vcs.sync.all',
      variant: VCS_ROUTE_VARIANTS.repoImportSync,
      projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, repoId, connectionId: record.id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }
}
