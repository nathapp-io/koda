import { Controller, Get, HttpCode, HttpStatus, Inject, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Throttle } from '@nathapp/nestjs-throttler';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { passkeyRelyingParty } from './passkey-relying-party';

export class PasskeyAvailabilityDto {
  @ApiProperty({ description: 'True when passkeys can work at this installation address' })
  declare available: boolean;

  @ApiProperty({ type: String, nullable: true, description: 'The web origin passkeys are bound to, or null' })
  declare origin: string | null;
}

@ApiTags('auth')
@Controller('auth/passkeys')
export class PasskeysController {
  constructor(@Inject(EMAIL_CFG) private readonly email: Pick<IEmailConfig, 'webPublicUrl'>) {}

  @Get('availability')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Whether passkeys can be used at this installation address' })
  @ApiResponse({ status: 200, type: PasskeyAvailabilityDto })
  @Public()
  @UseGuards(RequiresGuard)
  @Requires('session.login')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  availability() {
    const rp = passkeyRelyingParty(this.email.webPublicUrl);
    return JsonResponse.Ok({ available: rp !== null, origin: rp?.origin ?? null });
  }
}
