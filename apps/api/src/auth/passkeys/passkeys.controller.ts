import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal, Public } from '@nathapp/nestjs-auth';
import { AppException, AuthException, JsonResponse, ValidationAppException } from '@nathapp/nestjs-common';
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
import { PasskeyDto, RegisterPasskeyDto } from './dto/passkey.dto';
import { PasskeyRegistrationService } from './passkey-registration.service';
import { PasskeyStepUpService } from './passkey-step-up.service';
import { PASSKEY_CEREMONY, type PasskeyCeremony } from './passkey-ceremony';
import { passkeyRelyingParty } from './passkey-relying-party';
import { MAX_PASSKEYS_PER_USER, PasskeyStore, type PasskeyRow } from './passkey.store';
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
    private readonly registration: PasskeyRegistrationService,
    private readonly stepUp: PasskeyStepUpService,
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

  @Post('step-up/options')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start proving with one of the caller\'s own passkeys that they are present' })
  @ApiResponse({ status: 200, description: 'The challenge id and the WebAuthn request options' })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @ApiResponse({ status: 404, description: 'The account has no passkeys' })
  @ApiResponse({ status: 503, description: 'Passkeys are not available on this server' })
  @UseGuards(RequiresGuard)
  @Requires('auth.passkey.manage')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async stepUpOptions(@Principal() principal: KodaPrincipal) {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    return JsonResponse.Ok(await this.stepUp.options(principal.id, principal.sessionId, new Date()));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Finish registering a passkey with the challenge the options route issued' })
  @ApiResponse({ status: 201, type: PasskeyDto })
  @ApiResponse({ status: 400, description: 'The passkey could not be verified' })
  @ApiResponse({ status: 401, description: 'Not a signed-in user, or the challenge is unknown, expired, spent or belongs to another session' })
  @ApiResponse({ status: 409, description: 'The passkey is already registered, or the account has 20 passkeys' })
  @ApiResponse({ status: 503, description: 'Passkeys are not available on this server' })
  @UseGuards(RequiresGuard, PasskeysAvailableGuard)
  @Requires('auth.passkey.manage')
  async register(@Principal() principal: KodaPrincipal, @Body() dto: RegisterPasskeyDto) {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    const rp = passkeyRelyingParty(this.email.webPublicUrl);
    if (rp === null) throw new AppException(503, {}, 'auth.passkeysUnavailable', 503);
    // Spent before the answer is checked, in its own statement: a refused answer spends the challenge too.
    const challenge = await this.store.consumeChallenge(
      dto.challengeId,
      { kind: 'registration', userId: principal.id, sessionId: principal.sessionId },
      new Date(),
    );
    if (challenge === null) throw new AuthException({}, 'auth.passkeyChallengeInvalid');
    const verified = await this.ceremony.verifyRegistration(rp, { response: dto.credential, challenge });
    if (verified === null) throw new ValidationAppException({}, 'auth.passkeyNotVerified');
    const row = await this.registration.register(principal.id, principal.sessionId, dto.name, verified);
    return JsonResponse.Ok(toDto(row));
  }

  @Post(':id/remove')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove one of the caller\'s passkeys (password and second factor required)' })
  @ApiResponse({ status: 200, description: 'The passkey was removed' })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @ApiResponse({ status: 403, description: 'The current password or the two-factor code is incorrect' })
  @ApiResponse({ status: 404, description: 'No such passkey on this account' })
  @UseGuards(RequiresGuard, CurrentPasswordGuard, TwoFactorStepUpGuard, TwoFactorWhenEnabledGuard)
  @Requires('auth.passkey.manage')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async remove(@Principal() principal: KodaPrincipal, @Param('id') id: string, @Body() _dto: TwoFactorRecoveryCodesRequestDto) {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    await this.registration.remove(principal.id, principal.sessionId, id);
    return JsonResponse.Ok({});
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List the caller\'s passkeys, oldest first' })
  @ApiResponse({ status: 200, type: [PasskeyDto] })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @UseGuards(RequiresGuard)
  @Requires('auth.passkey.read')
  async list(@Principal() principal: KodaPrincipal) {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    return JsonResponse.Ok((await this.store.listByUser(principal.id)).map(toDto));
  }
}

function toDto(row: PasskeyRow): PasskeyDto {
  return { id: row.id, name: row.name, createdAt: row.createdAt, lastUsedAt: row.lastUsedAt };
}
