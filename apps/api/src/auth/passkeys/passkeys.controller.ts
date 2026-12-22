import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal, Public } from '@nathapp/nestjs-auth';
import { AuthException, JsonResponse } from '@nathapp/nestjs-common';
import { Throttle } from '@nathapp/nestjs-throttler';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { AUTH_LOGIN_LIMIT, AUTH_LOGIN_TTL_MS } from '../auth-throttle';
import { isUserPrincipal, type KodaPrincipal } from '../principal/koda-principal.types';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { TwoFactorRecoveryCodesRequestDto } from '../two-factor/dto/two-factor.dto';
import { CurrentPasswordGuard } from '../two-factor/current-password.guard';
import { TwoFactorStepUpGuard } from '../two-factor/two-factor-step-up.guard';
import { PASSKEY_CEREMONY, type PasskeyCeremony } from './passkey-ceremony';
import { passkeyRelyingParty } from './passkey-relying-party';
import { MAX_PASSKEYS_PER_USER, PasskeyStore } from './passkey.store';
import { PasskeysAvailableGuard } from './passkeys-available.guard';
import { TwoFactorWhenEnabledGuard } from './two-factor-when-enabled.guard';

export class PasskeyAvailabilityDto {
  @ApiProperty({ description: 'True when passkeys can work at this installation address' })
  declare available: boolean;

  @ApiProperty({ type: String, nullable: true, description: 'The web origin passkeys are bound to, or null' })
  declare origin: string | null;
}

@ApiTags('auth')
@Controller('auth/passkeys')
export class PasskeysController {
  constructor(
    @Inject(EMAIL_CFG) private readonly email: Pick<IEmailConfig, 'webPublicUrl'>,
    @Inject(PASSKEY_CEREMONY) private readonly ceremony: PasskeyCeremony,
    private readonly store: PasskeyStore,
  ) {}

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

  @Post('options')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start registering a passkey (password and second factor required)' })
  @ApiResponse({ status: 200, description: 'The challenge id and the WebAuthn creation options' })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @ApiResponse({ status: 403, description: 'The current password or the two-factor code is incorrect' })
  @ApiResponse({ status: 409, description: 'The account already has 20 passkeys' })
  @ApiResponse({ status: 503, description: 'Passkeys or two-factor authentication are not available on this server' })
  @UseGuards(RequiresGuard, PasskeysAvailableGuard, CurrentPasswordGuard, TwoFactorStepUpGuard, TwoFactorWhenEnabledGuard)
  @Requires('auth.passkey.manage')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async options(@Principal() principal: KodaPrincipal, @Body() _dto: TwoFactorRecoveryCodesRequestDto) {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    const rp = passkeyRelyingParty(this.email.webPublicUrl);
    if (rp === null) throw new AuthException({}, 'auth');
    if ((await this.store.countByUser(principal.id)) >= MAX_PASSKEYS_PER_USER) {
      throw new ConflictAppException({}, 'auth.passkeyLimit');
    }
    const { options, challenge } = await this.ceremony.registrationOptions(rp, {
      userId: principal.id,
      userName: principal.email,
      excludeCredentialIds: await this.store.credentialIdsOf(principal.id),
    });
    const issued = await this.store.issueChallenge(
      { kind: 'registration', userId: principal.id, sessionId: principal.sessionId },
      challenge,
      new Date(),
    );
    return JsonResponse.Ok({ challengeId: issued.id, options });
  }
}
