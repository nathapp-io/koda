import { Body, Controller, Get, HttpCode, HttpStatus, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { InstanceSecuritySettingDto, UpdateInstanceSecurityDto } from './dto/instance-security.dto';
import { INSTANCE_SECURITY_ROUTE_VARIANTS } from './instance-security-route.commands';
import { InstanceSecurityService } from './instance-security.service';

/**
 * account-2fa US-007 — the instance-wide security setting an operator turns on.
 *
 * Both routes are global: `instance.security.read` shows the admin page's switch and
 * `instance.security.update` flips it, so a role that only reads the page cannot enforce a second
 * factor for everyone. The write is approval-gated: an agent that holds the key may have to wait for a
 * human, and a pending request answers 202 without touching the setting.
 */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/security')
@UseGuards(RequiresGuard)
export class InstanceSecurityController {
  constructor(
    private readonly security: InstanceSecurityService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Requires('instance.security.read')
  @ApiOperation({ summary: 'Read the instance security setting (global admin)' })
  @ApiResponse({ status: 200, type: InstanceSecuritySettingDto })
  @ApiResponse({ status: 403, description: 'Global admin required' })
  async read() {
    return JsonResponse.Ok(InstanceSecuritySettingDto.from(await this.security.requireTwoFactor()));
  }

  @Patch()
  @HttpCode(HttpStatus.OK)
  @Requires('instance.security.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Require (or stop requiring) a second factor for every account (global admin)' })
  @ApiResponse({ status: 200, type: InstanceSecuritySettingDto })
  @ApiResponse({ status: 400, description: 'The body is not a boolean setting' })
  @ApiResponse({ status: 403, description: 'Global admin required' })
  @ApiResponse({ status: 503, description: 'This server cannot offer two-factor authentication' })
  async update(@Body() dto: UpdateInstanceSecurityDto) {
    const outcome = await this.routeGate.run<InstanceSecuritySettingDto>({
      key: 'instance.security.update',
      variant: INSTANCE_SECURITY_ROUTE_VARIANTS.update,
      projectId: null,
      input: { security: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }
}
