import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Put, UseGuards } from '@nestjs/common';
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
import { SECRET_STORE_503_DESCRIPTION } from '../secrets/dto/secret.dto';
import { CiTokensService } from './ci-tokens.service';
import { CiTokenDto, DeleteCiTokenDto, SaveCiTokenDto } from './dto/ci-token.dto';

const REPO_404 = 'The repo is not one of this project (fleet.repos)';

/** The token koda writes a GitLab repo's CI variables with. No route answers the token. */
@ApiTags('fleet')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@Controller('projects/:slug/fleet/repos/:repoId/ci-token')
@UseGuards(ProjectMembershipGuard, RequiresGuard)
export class ProjectCiTokenController {
  constructor(private readonly tokens: CiTokensService) {}

  @Get()
  @Requires('project.secret.read')
  @ApiOperation({ summary: "What is known of a repo's GitLab sync token (project.secret.read)" })
  @ApiResponse({ status: 200, type: CiTokenDto })
  @ApiResponse({ status: 403, description: 'project.secret.read is missing in this project' })
  @ApiResponse({ status: 404, description: REPO_404 })
  async status(@Param('repoId') repoId: string, @CurrentProject() project: ProjectContext) {
    return JsonResponse.Ok(await this.tokens.status(project.project.id, repoId));
  }

  @Put()
  @Requires('project.secret.update')
  @ApiResponse({ status: 503, description: SECRET_STORE_503_DESCRIPTION })
  @RequiresIdentityProof()
  @ApiOperation({ summary: "Save a repo's GitLab sync token once GitLab accepts it (project.secret.update)" })
  @ApiResponse({ status: 200, type: CiTokenDto })
  @ApiResponse({ status: 404, description: REPO_404 })
  @ApiResponse({
    status: 422,
    description: 'GitLab refused the token or could not be asked (fleet.ciToken), also for lack of the api '
      + 'scope, or the repo is not a connected GitLab repo (fleet.repoCheck)',
  })
  async save(
    @Param('repoId') repoId: string,
    @Body() dto: SaveCiTokenDto,
    @Principal() principal: KodaPrincipal,
    @CurrentProject() project: ProjectContext,
  ) {
    return JsonResponse.Ok(await this.tokens.save(principal.id, project.project.id, repoId, dto.token));
  }

  @Delete()
  @HttpCode(HttpStatus.OK)
  @Requires('project.secret.update')
  @RequiresIdentityProof()
  @ApiOperation({ summary: "Remove a repo's GitLab sync token; the proof goes in a JSON body (project.secret.update)" })
  @ApiResponse({ status: 200, description: 'No token is saved for the repo' })
  @ApiResponse({ status: 404, description: REPO_404 })
  async remove(
    @Param('repoId') repoId: string,
    @Body() _dto: DeleteCiTokenDto,
    @Principal() principal: KodaPrincipal,
    @CurrentProject() project: ProjectContext,
  ) {
    await this.tokens.remove(principal.id, project.project.id, repoId);
    return JsonResponse.Ok({ deleted: true });
  }
}
