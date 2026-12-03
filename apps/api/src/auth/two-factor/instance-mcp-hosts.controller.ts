import { Body, Controller, Get, HttpCode, HttpStatus, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { InstanceMcpHostsDto, UpdateInstanceMcpHostsDto } from './dto/instance-mcp-hosts.dto';
import { INSTANCE_SECURITY_ROUTE_VARIANTS } from './instance-security-route.commands';
import { InstanceSecurityService } from './instance-security.service';

/**
 * thread-mcp US-002 — the instance MCP host allowlist a native thread's MCP servers must live on.
 *
 * Its own route beside `/admin/security`, not a field of it: the two settings answer different
 * questions, and the existing route's body and answer stay what they were. Both routes are global and
 * hold the same two keys the security setting does — `instance.security.read` to see the list and
 * `instance.security.update` to replace it — so a role that may read the admin page cannot widen the
 * instance's reach, and widening it is approval-gated for an agent (a pending request answers 202
 * without touching the list).
 */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/security/mcp-hosts')
@UseGuards(RequiresGuard)
export class InstanceMcpHostsController {
  constructor(
    private readonly security: InstanceSecurityService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Requires('instance.security.read')
  @ApiOperation({ summary: 'Read the instance MCP host allowlist (global admin)' })
  @ApiResponse({ status: 200, type: InstanceMcpHostsDto })
  @ApiResponse({ status: 403, description: 'Global admin required' })
  async read() {
    return JsonResponse.Ok(InstanceMcpHostsDto.from(await this.security.mcpPrivateHosts()));
  }

  @Patch()
  @HttpCode(HttpStatus.OK)
  @Requires('instance.security.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Replace the instance MCP host allowlist (global admin)' })
  @ApiResponse({ status: 200, type: InstanceMcpHostsDto })
  @ApiResponse({ status: 400, description: 'An entry is not a host, or the list is longer than 50' })
  @ApiResponse({ status: 403, description: 'Global admin required' })
  async update(@Body() dto: UpdateInstanceMcpHostsDto) {
    const outcome = await this.routeGate.run<InstanceMcpHostsDto>({
      key: 'instance.security.update',
      variant: INSTANCE_SECURITY_ROUTE_VARIANTS.mcpHosts,
      projectId: null,
      input: { mcpHosts: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }
}
