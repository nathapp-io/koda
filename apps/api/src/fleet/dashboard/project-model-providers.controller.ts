import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExtraModels, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { ModelProviderRowDto, ModelProvidersDto } from './dto/model-providers.dto';
import { ModelProvidersService } from './model-providers.service';

/**
 * Fleet model access US-002: the project's known model providers, how each one is covered (a runner
 * login or a koda vault key) and whether any model is usable at all.
 *
 * `project.credential.read` decides the route: the answer names the provider ids koda holds keys for,
 * which is the same provider-level fact the project's own key list already gives a project member. It
 * carries no credential kind, expiry, runner name or key.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@ApiExtraModels(ModelProviderRowDto)
@Controller('projects/:slug/fleet/model-providers')
export class ProjectModelProvidersController {
  constructor(private readonly models: ModelProvidersService) {}

  @Get()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('project.credential.read')
  @ApiOperation({ summary: 'Known model providers, how each is covered, and whether a model is available (project.credential.read)' })
  @ApiResponse({ status: 200, type: ModelProvidersDto })
  @ApiResponse({ status: 403, description: 'project.credential.read is missing in this project' })
  async get(@CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.models.forProject(ctx.project.id, new Date()));
  }
}
