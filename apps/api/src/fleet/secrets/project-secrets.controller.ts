import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { RequiresIdentityProof } from '../../auth/identity-proof/identity-proof.decorator';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { parseQuery, toPageResult } from '../../common/dto/koda-page.query';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { CreateProjectSecretDto, DeleteSecretDto, ListSecretsQuery, SECRET_STORE_503_DESCRIPTION, SecretDto, UpdateSecretDto } from './dto/secret.dto';
import { SecretsService } from './secrets.service';

/**
 * A project's own secrets, PROJECT and REPO scoped: the mirror of the GLOBAL routes, one scope down.
 * Another project's secret or a GLOBAL one answers the same 404 as a missing id.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@Controller('projects/:slug/secrets')
@UseGuards(ProjectMembershipGuard, RequiresGuard)
export class ProjectSecretsController {
  constructor(private readonly secrets: SecretsService) {}

  @Get()
  @Requires('project.secret.read')
  @ApiOperation({ summary: "List the project's secrets as metadata only (project.secret.read)" })
  @ApiResponse({ status: 200, description: 'Page of SecretDto; never carries a value' })
  @ApiResponse({ status: 403, description: 'project.secret.read is missing in this project' })
  async list(@Query() rawQuery: ListSecretsQuery, @CurrentProject() project: ProjectContext) {
    const { current, size } = parseQuery(ListSecretsQuery, rawQuery);
    return JsonResponse.Ok(toPageResult(await this.secrets.listProject(project.project.id, { current, size })));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Requires('project.secret.create')
  @ApiResponse({ status: 503, description: SECRET_STORE_503_DESCRIPTION })
  @RequiresIdentityProof()
  @ApiOperation({ summary: 'Create a PROJECT secret, or a REPO secret when repoId is set (project.secret.create)' })
  @ApiResponse({ status: 201, type: SecretDto })
  @ApiResponse({ status: 400, description: 'Invalid name, level, value, deliveries or mask hosts' })
  @ApiResponse({ status: 404, description: 'The repo is not one of this project (fleet.repos)' })
  @ApiResponse({ status: 409, description: 'A secret with this name already exists at this scope (fleet.secrets.duplicate)' })
  async create(
    @Body() dto: CreateProjectSecretDto,
    @Principal() principal: KodaPrincipal,
    @CurrentProject() project: ProjectContext,
  ) {
    const { name, level, value, deliveries, maskHosts, repoId } = dto;
    const body = { name, level, value, deliveries, maskHosts, repoId };
    return JsonResponse.Ok(await this.secrets.createForProject(principal.id, project.project.id, body));
  }

  @Patch(':id')
  @Requires('project.secret.update')
  @ApiResponse({ status: 503, description: SECRET_STORE_503_DESCRIPTION })
  @RequiresIdentityProof()
  @ApiOperation({ summary: 'Rotate or update a project secret; the level cannot change (project.secret.update)' })
  @ApiResponse({ status: 200, type: SecretDto })
  @ApiResponse({ status: 400, description: 'Invalid or empty patch' })
  @ApiResponse({ status: 404, description: 'No secret of this project has that id, or the repo is not one of it' })
  @ApiResponse({ status: 409, description: 'Duplicate name at the target scope, or changed during the update' })
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateSecretDto,
    @Principal() principal: KodaPrincipal,
    @CurrentProject() project: ProjectContext,
  ) {
    const { value, deliveries, maskHosts, disabled, repoId } = dto;
    const patch = { value, deliveries, maskHosts, disabled, repoId };
    return JsonResponse.Ok(await this.secrets.updateForProject(principal.id, project.project.id, id, patch));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @Requires('project.secret.delete')
  @RequiresIdentityProof()
  @ApiOperation({ summary: 'Delete a project secret; the proof of identity goes in a JSON body (project.secret.delete)' })
  @ApiResponse({ status: 200, description: 'Secret deleted' })
  @ApiResponse({ status: 404, description: 'No secret of this project has that id' })
  async remove(
    @Param('id') id: string,
    @Body() dto: DeleteSecretDto,
    @Principal() principal: KodaPrincipal,
    @CurrentProject() project: ProjectContext,
  ) {
    await this.secrets.removeForProject(principal.id, project.project.id, id, dto.keepForgeCopies);
    return JsonResponse.Ok({ deleted: true });
  }
}
