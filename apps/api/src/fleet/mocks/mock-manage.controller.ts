import { Body, Controller, Delete, HttpCode, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { PermissionService } from '../../permissions/permission.service';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { MockDto } from './dto/mock.dto';
import { RenameMockDto, SetMockTargetsDto } from './dto/mock-manage.dto';
import { toMockActor } from './mock-actor';
import { MockManageService } from './mock-manage.service';
import { MockReadService } from './mock-read.service';
import { projectMockScope } from './mock-scope';
import type { Actor } from './mocks.service';

/**
 * Renaming, aiming, archiving, restoring and deleting a mock. Every route first applies the mock read rule of
 * `MockReadService`. `mock.manage` is ownable, so `RequiresGuard` lets an own-row holder through and the service
 * compares the creator of the mock's thread.
 */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@ApiResponse({ status: 403, description: 'Project membership or mock.manage is missing, or an own-row holder did not create the thread' })
@ApiResponse({ status: 404, description: 'mocks.notFound' })
@Controller('projects/:slug/mocks/:mockId')
export class MockManageController {
  constructor(
    private readonly reads: MockReadService,
    private readonly manage: MockManageService,
    private readonly permissions: PermissionService,
  ) {}

  @Patch()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.manage')
  @ApiOperation({ summary: 'Rename a mock; its slug does not change (mock.manage)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 400, description: 'mocks.titleInvalid, or a malformed request' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async rename(
    @Param('mockId') mockId: string,
    @Body() dto: RenameMockDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    const { actor, canAny } = await this.caller(ctx.project.id, mockId, principal);
    await this.manage.rename(actor, projectMockScope(ctx.project.id), mockId, dto.title, canAny);
    return this.current(ctx.project.id, mockId);
  }

  @Put('targets')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.manage')
  @ApiOperation({ summary: 'Set the repositories of its thread a mock is published to (mock.manage)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 400, description: 'mocks.targetInvalid, or a malformed request' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async setTargets(
    @Param('mockId') mockId: string,
    @Body() dto: SetMockTargetsDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    const { actor, canAny } = await this.caller(ctx.project.id, mockId, principal);
    await this.manage.setTargets(actor, ctx.project.id, mockId, dto.repoIds, canAny);
    return this.current(ctx.project.id, mockId);
  }

  @Post('archive')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.manage')
  @ApiOperation({ summary: 'Archive a mock; an archived one stays as it is (mock.manage)' })
  @ApiResponse({ status: 200, type: MockDto })
  async archive(@Param('mockId') mockId: string, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const { actor, canAny } = await this.caller(ctx.project.id, mockId, principal);
    await this.manage.archive(actor, projectMockScope(ctx.project.id), mockId, canAny);
    return this.current(ctx.project.id, mockId);
  }

  @Post('restore')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.manage')
  @ApiOperation({ summary: 'Restore an archived mock; an active one stays as it is (mock.manage)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 409, description: 'mocks.tooMany' })
  async restore(@Param('mockId') mockId: string, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const { actor, canAny } = await this.caller(ctx.project.id, mockId, principal);
    await this.manage.restore(actor, projectMockScope(ctx.project.id), mockId, canAny);
    return this.current(ctx.project.id, mockId);
  }

  @Delete()
  @HttpCode(204)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.manage')
  @ApiOperation({ summary: 'Delete a mock with its versions, comments and stored documents (mock.manage)' })
  @ApiResponse({ status: 204 })
  async remove(
    @Param('mockId') mockId: string,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ): Promise<void> {
    const { actor, canAny } = await this.caller(ctx.project.id, mockId, principal);
    await this.manage.remove(actor, projectMockScope(ctx.project.id), mockId, canAny);
  }

  /** Who asks, once the mock is one they may see. */
  private async caller(projectId: string, mockId: string, principal: KodaPrincipal): Promise<{ actor: Actor; canAny: boolean }> {
    await this.reads.requireVisibleMock(projectMockScope(projectId), mockId);
    // The guard has proved the key or its own-row form; an own-row holder is not `allowed` without the row.
    const { allowed } = await this.permissions.can(principal, 'mock.manage', { projectId });
    return { actor: toMockActor(principal), canAny: allowed };
  }

  private async current(projectId: string, mockId: string) {
    return JsonResponse.Ok(await this.reads.get(projectMockScope(projectId), mockId));
  }
}
