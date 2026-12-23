import { Body, Controller, Get, HttpCode, HttpStatus, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { RequiresIdentityProof } from '../identity-proof/identity-proof.decorator';
import { ChangeInstancePasskeysDto, InstancePasskeysDto } from '../two-factor/dto/instance-passkeys.dto';
import { INSTANCE_SECURITY_ROUTE_VARIANTS } from '../two-factor/instance-security-route.commands';
import { InstanceSecurityService } from '../two-factor/instance-security.service';

/**
 * The instance-wide PIN rule for passkey sign-in.
 *
 * Its own route beside `/admin/security`, like the MCP host allowlist: it shares the settings row and the
 * two permission keys, but a write to one setting never rewrites another. Turning the rule off also needs a
 * fresh proof of identity (`@RequiresIdentityProof`).
 */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/security/passkeys')
@UseGuards(RequiresGuard)
export class InstancePasskeysController {
  constructor(
    private readonly security: InstanceSecurityService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Requires('instance.security.read')
  @ApiOperation({ summary: 'Read whether passkey sign-in requires a PIN or biometrics (global admin)' })
  @ApiResponse({ status: 200, type: InstancePasskeysDto })
  @ApiResponse({ status: 403, description: 'Global admin required' })
  async read() {
    return JsonResponse.Ok(InstancePasskeysDto.from(await this.security.requirePasskeyVerification()));
  }

  @Patch()
  @HttpCode(HttpStatus.OK)
  @Requires('instance.security.update')
  @ApprovalGated()
  // Only turning the rule off weakens sign-in. A value that is not a boolean is the DTO's 400.
  @RequiresIdentityProof((body) => body['requirePasskeyVerification'] === false)
  @ApiOperation({ summary: 'Require (or stop requiring) a PIN or biometrics for passkey sign-in (global admin)' })
  @ApiResponse({ status: 200, type: InstancePasskeysDto })
  @ApiResponse({ status: 400, description: 'The body is not a boolean setting' })
  async update(@Body() dto: ChangeInstancePasskeysDto) {
    const outcome = await this.routeGate.run<InstancePasskeysDto>({
      key: 'instance.security.update',
      variant: INSTANCE_SECURITY_ROUTE_VARIANTS.passkeys,
      projectId: null,
      input: { passkeys: { requirePasskeyVerification: dto.requirePasskeyVerification } },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }
}
