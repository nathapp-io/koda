import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AuthException, JsonResponse } from '@nathapp/nestjs-common';
import { Principal } from '@nathapp/nestjs-auth';
import { Throttle } from '@nathapp/nestjs-throttler';
import { AUTH_LOGIN_LIMIT, AUTH_LOGIN_TTL_MS } from '../auth-throttle';
import { isUserPrincipal, type KodaPrincipal, type UserPrincipal } from '../principal/koda-principal.types';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentPasswordGuard } from './current-password.guard';
import {
  TwoFactorEnableRequestDto,
  TwoFactorEnableDto,
  TwoFactorRecoveryCodesRequestDto,
  TwoFactorSetupRequestDto,
  TwoFactorSetupDto,
  TwoFactorStatusDto,
} from './dto/two-factor.dto';
import { TwoFactorStepUpGuard } from './two-factor-step-up.guard';
import { TwoFactorForceGuard } from '@nathapp/nestjs-auth-2fa';
import { TwoFactorService } from './two-factor.service';

/**
 * account-2fa US-002 — the account page's second-factor surface.
 *
 * Both routes are own-account routes: the keys are implicit (`auth.twoFactor.read` / `.manage`), so
 * `RequiresGuard` admits any authenticated principal and the handler's own refusal is what answers an
 * agent key or a user token without a session with 401, the same split `/auth/me` and the session routes
 * use. Setup additionally proves the account password with `CurrentPasswordGuard`, and carries the login
 * throttle because it is a password-guessing surface like `POST /auth/login`.
 *
 * Recovery-code regeneration and disable both prove the password (`CurrentPasswordGuard`) before the
 * read-only `TwoFactorStepUpGuard` and the core `TwoFactorForceGuard`, so a wrong password never consumes
 * a factor. Both remain throttled like password/code guessing surfaces.
 */
@ApiTags('auth')
@ApiBearerAuth()
@Controller('auth/2fa')
export class TwoFactorController {
  constructor(private readonly twoFactor: TwoFactorService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get the two-factor status of the current account' })
  @ApiResponse({ status: 200, type: TwoFactorStatusDto })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @UseGuards(RequiresGuard)
  @Requires('auth.twoFactor.read')
  async status(@Principal() principal: KodaPrincipal) {
    const user = ownUser(principal);
    return JsonResponse.Ok(await this.twoFactor.status(user.id));
  }

  @Post('setup')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start a pending two-factor enrollment' })
  @ApiResponse({ status: 200, type: TwoFactorSetupDto })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @ApiResponse({ status: 403, description: 'The current password is incorrect' })
  @ApiResponse({ status: 409, description: 'Two-factor authentication is already on' })
  @ApiResponse({ status: 503, description: 'This server cannot offer two-factor authentication' })
  @UseGuards(RequiresGuard, CurrentPasswordGuard)
  @Requires('auth.twoFactor.manage')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async setup(@Principal() principal: KodaPrincipal, @Body() _dto: TwoFactorSetupRequestDto) {
    const user = ownUser(principal);
    return JsonResponse.Ok(await this.twoFactor.setup(user.id, user.email));
  }

  @Post('enable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Complete a pending two-factor enrollment and issue recovery codes' })
  @ApiResponse({ status: 200, type: TwoFactorEnableDto })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @ApiResponse({ status: 403, description: 'The two-factor code is incorrect' })
  @ApiResponse({ status: 409, description: 'Nothing is pending, or two-factor authentication is already on' })
  @ApiResponse({ status: 503, description: 'This server cannot offer two-factor authentication, or the code could not be checked; retry later' })
  @UseGuards(RequiresGuard)
  @Requires('auth.twoFactor.manage')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async enable(@Principal() principal: KodaPrincipal, @Body() dto: TwoFactorEnableRequestDto) {
    const user = ownUser(principal);
    return JsonResponse.Ok(await this.twoFactor.enable(user.id, dto['2fa']));
  }

  @Post('recovery-codes')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Replace the recovery codes of the current account' })
  @ApiResponse({ status: 200, type: TwoFactorEnableDto })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @ApiResponse({ status: 403, description: 'The current password or the two-factor code is incorrect' })
  @ApiResponse({ status: 503, description: 'Two-factor verification is unavailable (the code could not be checked); retry later' })
  @UseGuards(RequiresGuard, CurrentPasswordGuard, TwoFactorStepUpGuard, TwoFactorForceGuard)
  @Requires('auth.twoFactor.manage')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async regenerateRecoveryCodes(
    @Principal() principal: KodaPrincipal,
    @Body() dto: TwoFactorRecoveryCodesRequestDto,
  ) {
    const user = ownUser(principal);
    return JsonResponse.Ok(await this.twoFactor.regenerateRecoveryCodes(user.id, dto.recoveryCode));
  }

  @Post('disable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Turn off two-factor authentication for the current account' })
  @ApiResponse({ status: 200, description: 'Two-factor authentication disabled' })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @ApiResponse({ status: 403, description: 'The current password or the two-factor code is incorrect' })
  @ApiResponse({ status: 503, description: 'Two-factor verification is unavailable (the code could not be checked); retry later' })
  @UseGuards(RequiresGuard, CurrentPasswordGuard, TwoFactorStepUpGuard, TwoFactorForceGuard)
  @Requires('auth.twoFactor.manage')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async disable(
    @Principal() principal: KodaPrincipal,
    @Body() _dto: TwoFactorRecoveryCodesRequestDto,
  ) {
    const user = ownUser(principal);
    await this.twoFactor.disable(user.id);
    return JsonResponse.Ok({});
  }
}

/**
 * The caller as the account these routes act on. A session is required as well as a user principal: a
 * token issued before sessions carries no `sid`, and a 2FA change must be attributable to a live session.
 *
 * Setup proves the account password (`CurrentPasswordGuard`) because it hands out the secret; enable only
 * presents the code of the pending secret it completes, and carries the login throttle because it is a
 * code-guessing surface. Regeneration and disable prove the password and then a factor.
 */
function ownUser(principal: KodaPrincipal): UserPrincipal {
  if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
  return principal;
}
