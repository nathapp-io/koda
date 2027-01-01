import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import {
  CreateFleetEnvironmentDto,
  FleetEnvironmentDto,
  FleetEnvironmentListDto,
  UpdateFleetEnvironmentDto,
} from './dto/fleet-environment.dto';
import { FLEET_ENVIRONMENT_ROUTE_VARIANTS } from './fleet-environment-route.commands';
import { FleetEnvironmentsService } from './fleet-environments.service';

/**
 * Operator release watch (US-004): the environment admin routes. All four keys are global, checked
 * with no project, so only a global grant passes — an environment belongs to a repository and is
 * managed for the whole installation, like the heartbeats.
 *
 * The three writes go through the approval gate, so a policy may hold any of them for a person. The
 * body pipe validates every body before the gate runs: an address that is not an `http`/`https`
 * URL, or that carries a user name or a password, is refused with 400 and never becomes an approval
 * request.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@Controller('fleet/environments')
export class FleetEnvironmentsController {
  constructor(
    private readonly environments: FleetEnvironmentsService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  @Get()
  @UseGuards(RequiresGuard)
  @Requires('fleet.environment.read')
  @ApiOperation({ summary: 'List the environments with their repository and last version (fleet.environment.read, global)' })
  @ApiResponse({ status: 200, type: FleetEnvironmentListDto })
  @ApiResponse({ status: 403, description: 'fleet.environment.read is missing globally' })
  async list() {
    return JsonResponse.Ok(await this.environments.list());
  }

  @Post()
  @HttpCode(201)
  @UseGuards(RequiresGuard)
  @Requires('fleet.environment.create')
  @ApprovalGated()
  @ApiOperation({ summary: 'Add an environment of a registered repository (fleet.environment.create, global)' })
  @ApiResponse({ status: 201, type: FleetEnvironmentDto })
  @ApiResponse({ status: 400, description: 'The name, address or version field is refused: { reason }' })
  @ApiResponse({ status: 403, description: 'fleet.environment.create is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 409, description: 'The repository already has this name, or there are already 100 environments' })
  @ApiResponse({ status: 422, description: 'The repository cannot be watched: { reason }' })
  async create(@Body() dto: CreateFleetEnvironmentDto) {
    const outcome = await this.routeGate.run<FleetEnvironmentDto>({
      key: 'fleet.environment.create',
      variant: FLEET_ENVIRONMENT_ROUTE_VARIANTS.create,
      projectId: null,
      input: dto,
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Patch(':id')
  @UseGuards(RequiresGuard)
  @Requires('fleet.environment.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Change the name, address or field of an environment (fleet.environment.update, global)' })
  @ApiResponse({ status: 200, type: FleetEnvironmentDto })
  @ApiResponse({ status: 400, description: 'A field is refused: { reason }' })
  @ApiResponse({ status: 403, description: 'fleet.environment.update is missing globally' })
  @ApiResponse({ status: 404, description: 'No such environment' })
  @ApiResponse({ status: 409, description: 'Another environment of the repository already has this name' })
  async update(@Param('id') id: string, @Body() dto: UpdateFleetEnvironmentDto) {
    const outcome = await this.routeGate.run<FleetEnvironmentDto>({
      key: 'fleet.environment.update',
      variant: FLEET_ENVIRONMENT_ROUTE_VARIANTS.update,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Delete(':id')
  @HttpCode(204)
  @UseGuards(RequiresGuard)
  @Requires('fleet.environment.delete')
  @ApprovalGated()
  @ApiOperation({ summary: 'Delete an environment (fleet.environment.delete, global)' })
  @ApiResponse({ status: 403, description: 'fleet.environment.delete is missing globally' })
  @ApiResponse({ status: 404, description: 'No such environment' })
  async remove(@Param('id') id: string): Promise<void> {
    const outcome = await this.routeGate.run<null>({
      key: 'fleet.environment.delete',
      variant: FLEET_ENVIRONMENT_ROUTE_VARIANTS.remove,
      projectId: null,
      input: { id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return undefined;
  }
}
