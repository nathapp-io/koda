import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRedeemHeader } from '../../approvals/route/approval-redeem-header.decorator';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import {
  CreateHeartbeatDto,
  HeartbeatCreatedDto,
  HeartbeatDto,
  HeartbeatListDto,
  UpdateHeartbeatDto,
} from './dto/heartbeat.dto';
import { HEARTBEAT_ROUTE_VARIANTS } from './heartbeat-route.commands';
import { HeartbeatsService } from './heartbeats.service';

/**
 * US-003: the heartbeat admin routes. All five keys are global, checked with no project, so only a
 * global grant passes — heartbeats belong to the installation and never to a project.
 *
 * The four writes go through the approval gate the enrollment routes use, so a policy may hold any
 * of them for a person; the two that answer a token (`create` and the rotation) can be redeemed, so
 * an approved request never stores or shows one.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@Controller('fleet/heartbeats')
export class HeartbeatsController {
  constructor(
    private readonly heartbeats: HeartbeatsService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  @Get()
  @UseGuards(RequiresGuard)
  @Requires('fleet.heartbeat.read')
  @ApiOperation({ summary: 'List the heartbeats with their state, by name (fleet.heartbeat.read, global)' })
  @ApiResponse({ status: 200, type: HeartbeatListDto })
  @ApiResponse({ status: 403, description: 'fleet.heartbeat.read is missing globally' })
  async list() {
    return JsonResponse.Ok(await this.heartbeats.list());
  }

  @Post()
  @HttpCode(201)
  @UseGuards(RequiresGuard)
  @Requires('fleet.heartbeat.create')
  @ApprovalGated({ redeem: true })
  @ApiOperation({ summary: 'Create a heartbeat; the token is shown once (fleet.heartbeat.create, global)' })
  @ApiResponse({ status: 201, type: HeartbeatCreatedDto })
  @ApiResponse({ status: 400, description: 'The name, interval or grace period is outside its bounds' })
  @ApiResponse({ status: 403, description: 'fleet.heartbeat.create is missing globally' })
  @ApiResponse({ status: 409, description: 'The name is taken, or there are already 100 heartbeats' })
  async create(@Body() dto: CreateHeartbeatDto, @ApprovalRedeemHeader() redeem?: string) {
    const outcome = await this.routeGate.run<HeartbeatCreatedDto>({
      key: 'fleet.heartbeat.create',
      variant: HEARTBEAT_ROUTE_VARIANTS.create,
      projectId: null,
      input: { name: dto.name, intervalSec: dto.intervalSec, graceSec: dto.graceSec },
      redeem,
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Patch(':id')
  @UseGuards(RequiresGuard)
  @Requires('fleet.heartbeat.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Change the name, interval or grace period of a heartbeat (fleet.heartbeat.update, global)' })
  @ApiResponse({ status: 200, type: HeartbeatDto })
  @ApiResponse({ status: 400, description: 'A field is outside its bounds' })
  @ApiResponse({ status: 403, description: 'fleet.heartbeat.update is missing globally' })
  @ApiResponse({ status: 404, description: 'No heartbeat has this id' })
  @ApiResponse({ status: 409, description: 'Another heartbeat already has this name' })
  async update(@Param('id') id: string, @Body() dto: UpdateHeartbeatDto) {
    const outcome = await this.routeGate.run<HeartbeatDto>({
      key: 'fleet.heartbeat.update',
      variant: HEARTBEAT_ROUTE_VARIANTS.update,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/token')
  @HttpCode(201)
  @UseGuards(RequiresGuard)
  @Requires('fleet.heartbeat.token.rotate')
  @ApprovalGated({ redeem: true })
  @ApiOperation({ summary: 'Replace the token of a heartbeat; the new token is shown once (fleet.heartbeat.token.rotate, global)' })
  @ApiResponse({ status: 201, type: HeartbeatCreatedDto })
  @ApiResponse({ status: 403, description: 'fleet.heartbeat.token.rotate is missing globally' })
  @ApiResponse({ status: 404, description: 'No heartbeat has this id' })
  async rotateToken(@Param('id') id: string, @ApprovalRedeemHeader() redeem?: string) {
    const outcome = await this.routeGate.run<HeartbeatCreatedDto>({
      key: 'fleet.heartbeat.token.rotate',
      variant: HEARTBEAT_ROUTE_VARIANTS.rotate,
      projectId: null,
      input: { id },
      redeem,
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Delete(':id')
  @HttpCode(204)
  @UseGuards(RequiresGuard)
  @Requires('fleet.heartbeat.delete')
  @ApprovalGated()
  @ApiOperation({ summary: 'Delete a heartbeat and stop its pings (fleet.heartbeat.delete, global)' })
  @ApiResponse({ status: 403, description: 'fleet.heartbeat.delete is missing globally' })
  @ApiResponse({ status: 404, description: 'No heartbeat has this id' })
  async remove(@Param('id') id: string): Promise<void> {
    const outcome = await this.routeGate.run<null>({
      key: 'fleet.heartbeat.delete',
      variant: HEARTBEAT_ROUTE_VARIANTS.remove,
      projectId: null,
      input: { id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return undefined;
  }
}
