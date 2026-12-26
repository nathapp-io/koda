import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { RequiresIdentityProof } from '../../auth/identity-proof/identity-proof.decorator';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { CiTargetsService } from './ci-targets.service';
import { CiSyncQueuedDto, CiTargetDto, CreateCiTargetDto, DeleteCiTargetDto } from './dto/ci-target.dto';

/**
 * The CI targets of a project's own secrets: the mirror of the GLOBAL routes, one scope down. Another
 * project's secret or a GLOBAL one answers the same 404 as a missing id.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@Controller('projects/:slug/secrets/:id')
@UseGuards(ProjectMembershipGuard, RequiresGuard)
export class ProjectCiTargetsController {
  constructor(private readonly targets: CiTargetsService) {}

  @Get('targets')
  @Requires('project.secret.read')
  @ApiOperation({ summary: 'List the CI targets of a project secret and the state of each copy (project.secret.read)' })
  @ApiResponse({ status: 200, type: [CiTargetDto] })
  @ApiResponse({ status: 403, description: 'project.secret.read is missing' })
  @ApiResponse({ status: 404, description: 'No secret of this project has that id' })
  async list(@Param('id') id: string, @CurrentProject() project: ProjectContext) {
    return JsonResponse.Ok(await this.targets.list(project.project.id, id));
  }

  @Post('targets')
  @HttpCode(HttpStatus.CREATED)
  @Requires('project.secret.update')
  @RequiresIdentityProof()
  @ApiOperation({ summary: 'Copy a project secret to a CI target and keep the copy up to date (project.secret.update)' })
  @ApiResponse({ status: 201, type: CiTargetDto })
  @ApiResponse({ status: 400, description: 'The kind, environment or name does not fit' })
  @ApiResponse({ status: 404, description: 'No secret of this project has that id, or the repo is not one it can reach (fleet.repos)' })
  @ApiResponse({
    status: 409,
    description: 'The secret is not delivered to CI (fleet.secrets.notDeliverable), the destination is taken '
      + '(fleet.secrets.targetTaken), it still holds an earlier copy that is being removed '
      + '(fleet.secrets.targetStillRemoving) or the secret has 50 targets (fleet.secrets.tooManyTargets)',
  })
  async add(
    @Param('id') id: string,
    @Body() dto: CreateCiTargetDto,
    @Principal() principal: KodaPrincipal,
    @CurrentProject() project: ProjectContext,
  ) {
    const { repoId, kind, environment, name, replaceExisting } = dto;
    const body = { repoId, kind, environment, name, protected: dto.protected, replaceExisting };
    return JsonResponse.Ok(await this.targets.add(principal.id, project.project.id, id, body));
  }

  @Delete('targets/:targetId')
  @HttpCode(HttpStatus.OK)
  @Requires('project.secret.update')
  @RequiresIdentityProof()
  @ApiOperation({ summary: 'Remove a CI target and, unless keepForgeCopy, its copy on the forge (project.secret.update)' })
  @ApiResponse({ status: 200, description: 'The target is removed, or its removal is queued' })
  @ApiResponse({ status: 404, description: 'No secret of this project has that id, or it has no such target' })
  async remove(
    @Param('id') id: string,
    @Param('targetId') targetId: string,
    @Body() dto: DeleteCiTargetDto,
    @Principal() principal: KodaPrincipal,
    @CurrentProject() project: ProjectContext,
  ) {
    await this.targets.remove(principal.id, project.project.id, id, targetId, dto.keepForgeCopy);
    return JsonResponse.Ok({ deleted: true });
  }

  @Post('sync')
  @HttpCode(HttpStatus.OK)
  @Requires('project.secret.update')
  @ApiOperation({ summary: 'Write every CI copy of a project secret again, also one that reads as synced (project.secret.update)' })
  @ApiResponse({ status: 200, type: CiSyncQueuedDto })
  @ApiResponse({ status: 403, description: 'project.secret.update is missing' })
  @ApiResponse({ status: 404, description: 'No secret of this project has that id' })
  @ApiResponse({ status: 429, description: 'One sync of a secret every 30 seconds (fleet.secrets.syncTooSoon)' })
  async sync(@Param('id') id: string, @Principal() principal: KodaPrincipal, @CurrentProject() project: ProjectContext) {
    return JsonResponse.Ok(await this.targets.sync(principal.id, project.project.id, id));
  }
}
