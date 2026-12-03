import {
  Controller,
  Delete,
  Post,
  Get,
  Patch,
  Body,
  HttpCode,
  HttpStatus,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiExtraModels, ApiOperation, ApiResponse, ApiTags, getSchemaPath } from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { AuthResponseDto, UserResponseDto } from './dto/auth-response.dto';
import { RegistrationStatusDto } from './dto/registration-status.dto';
import { RevokeOtherSessionsResponseDto, SessionDto } from './dto/session.dto';
import { Public, Principal, JwtRefreshGuard } from '@nathapp/nestjs-auth';
import type { IPrincipal } from './types';
import { Throttle } from '@nathapp/nestjs-throttler';
import { AuthException, JsonResponse } from '@nathapp/nestjs-common';
import { Requires } from '../permissions/requires.decorator';
import { RequiresGuard } from '../permissions/requires.guard';
import { AUTH_LOGIN_LIMIT, AUTH_LOGIN_TTL_MS } from './auth-throttle';
import { KodaPrincipal, isUserPrincipal } from './principal/koda-principal.types';
import { refreshClientFrom, sessionClientFrom, type RefreshRequestLike } from './sessions/refresh-client';
import { TwoFactorChallengeDto, TwoFactorEnrollmentRequestDto, TwoFactorEnrollmentResponseDto, TwoFactorEnrollmentSetupRequestDto, TwoFactorLoginRequestDto, TwoFactorSetupDto } from './two-factor/dto/two-factor.dto';
import { TwoFactorChallengeGuard, TwoFactorChallengeKind, type TwoFactorChallengedRequest } from './two-factor/two-factor-challenge.guard';
import { TwoFactorStepUpGuard } from './two-factor/two-factor-step-up.guard';
import { TwoFactorForceGuard } from '@nathapp/nestjs-auth-2fa';

/**
 * Permissions P1 (US-010): every auth route states its catalog key. The four session-starting routes
 * declare a public key, so `RequiresGuard` allows a request with no principal and `@Public()` still
 * opts out of the global CombinedAuthGuard; `refresh` additionally keeps `JwtRefreshGuard`, because a
 * public catalog declaration is not refresh-token authentication. `/auth/me` and `/auth/logout`
 * declare implicit keys: any authenticated principal passes the guard, and the handler's own
 * `validateUser` refusal (401 `auth`) is what an agent gets.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register a new user' })
  @ApiResponse({ status: 201, type: AuthResponseDto })
  @ApiResponse({ status: 400, description: 'Invalid input' })
  @ApiResponse({ status: 403, description: 'Registration is closed' })
  @Public()
  @UseGuards(RequiresGuard)
  @Requires('auth.register')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async register(@Body() registerDto: RegisterDto, @Req() req: RefreshRequestLike) {
    const data = await this.authService.register(registerDto, sessionClientFrom(req));
    return JsonResponse.Ok(data);
  }

  @Get('registration-status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Whether self-registration is open' })
  @ApiResponse({ status: 200, type: RegistrationStatusDto })
  @Public()
  @UseGuards(RequiresGuard)
  @Requires('auth.registration.read')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async registrationStatus() {
    const data = await this.authService.registrationStatus();
    return JsonResponse.Ok(data);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Login with email and password' })
  @ApiExtraModels(AuthResponseDto, TwoFactorChallengeDto)
  @ApiResponse({ status: 200, schema: { oneOf: [
    { $ref: getSchemaPath(AuthResponseDto) },
    { $ref: getSchemaPath(TwoFactorChallengeDto) },
  ] } })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  @Public()
  @UseGuards(RequiresGuard)
  @Requires('session.login')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async login(@Body() loginDto: LoginDto, @Req() req: RefreshRequestLike) {
    const data = await this.authService.login(loginDto, sessionClientFrom(req));
    return JsonResponse.Ok(data);
  }

  /**
   * @design The code step of a two-factor sign-in: public like `login`, because its only credential is the
   * challenge token the password step answered. The guards run in order — `TwoFactorChallengeGuard` claims
   * one attempt and names the user, `TwoFactorStepUpGuard` fences the principal to that challenge, and
   * `TwoFactorForceGuard` verifies the TOTP or recovery code before the handler spends the challenge and
   * issues the session. If the factor was removed while a still-valid challenge remains, the core force
   * guard answers 403/40008; no session is written.
   */
  @Post('login/2fa')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Complete a two-factor sign-in with the challenge token and a code' })
  @ApiResponse({ status: 200, type: AuthResponseDto })
  @ApiResponse({ status: 401, description: 'Unknown, expired, spent or unclaimed challenge' })
  @ApiResponse({ status: 403, description: 'Missing or wrong two-factor code' })
  @ApiResponse({ status: 503, description: 'Two-factor verification is unavailable (the code could not be checked); retry later' })
  @Public()
  @TwoFactorChallengeKind('signIn')
  @UseGuards(RequiresGuard, TwoFactorChallengeGuard, TwoFactorStepUpGuard, TwoFactorForceGuard)
  @Requires('session.login')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async completeTwoFactorLogin(
    @Body() dto: TwoFactorLoginRequestDto,
    @Req() req: TwoFactorChallengedRequest & RefreshRequestLike,
  ) {
    // The guards have already refused a request with no challenge; this keeps the handler honest if a
    // later refactor drops one of them from the chain.
    const challenge = req.twoFactorChallenge;
    if (challenge === undefined) throw new AuthException({}, 'auth.twoFactorChallengeInvalid');
    return JsonResponse.Ok(await this.authService.completeTwoFactorLogin(challenge, sessionClientFrom(req)));
  }

  /**
   * @design account-2fa US-008: the first step of an enrollment the password step demanded, because the
   * instance requires a second factor and this account has none. Public for the same reason the code step
   * is — the challenge token is the only credential — and `TwoFactorChallengeKind('enrollment')` is what
   * keeps an enrollment token off the code step and a sign-in token off this one. The guard claims an
   * attempt here too, so repeated QR requests spend the same five tries the code step uses.
   *
   * The handler runs as the challenge's user (the guard sets `request.user` from it), which is what makes
   * the pending secret a user action rather than an anonymous one. Nothing is audited until the
   * enrollment completes: the secret a client has not proved yet is not a security event.
   */
  @Post('login/2fa/setup')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start the two-factor enrollment a sign-in demanded' })
  @ApiResponse({ status: 200, type: TwoFactorSetupDto })
  @ApiResponse({ status: 401, description: 'Unknown, expired, spent or wrong-kind challenge' })
  @ApiResponse({ status: 409, description: 'Two-factor authentication is already on' })
  @ApiResponse({ status: 503, description: 'This server cannot offer two-factor authentication' })
  @Public()
  @TwoFactorChallengeKind('enrollment')
  @UseGuards(RequiresGuard, TwoFactorChallengeGuard)
  @Requires('session.login')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async startTwoFactorEnrollment(
    @Body() _dto: TwoFactorEnrollmentSetupRequestDto,
    @Req() req: TwoFactorChallengedRequest,
  ) {
    const challenge = req.twoFactorChallenge;
    if (challenge === undefined) throw new AuthException({}, 'auth.twoFactorChallengeInvalid');
    return JsonResponse.Ok(await this.authService.startTwoFactorEnrollment(challenge));
  }

  /**
   * @design account-2fa US-008: the enrollment's second step — the code for the secret the setup answered
   * — which turns 2FA on, issues the recovery codes and completes the sign-in the password step started.
   * The code is verified by the service against the pending secret, not by the library's force guard,
   * because that guard ignores a setting that is not on yet. Both refusals the account route makes still
   * apply: 409 when nothing is pending, 409 when 2FA is already on.
   */
  @Post('login/2fa/enroll')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Complete the two-factor enrollment a sign-in demanded and sign in' })
  @ApiResponse({ status: 200, type: TwoFactorEnrollmentResponseDto, description: 'Session tokens and the new recovery codes' })
  @ApiResponse({ status: 401, description: 'Unknown, expired, spent or wrong-kind challenge' })
  @ApiResponse({ status: 403, description: 'Missing or wrong two-factor code' })
  @ApiResponse({ status: 409, description: 'Nothing is pending, or two-factor authentication is already on' })
  @ApiResponse({ status: 503, description: 'This server cannot offer two-factor authentication, or the code could not be checked; retry later' })
  @Public()
  @TwoFactorChallengeKind('enrollment')
  @UseGuards(RequiresGuard, TwoFactorChallengeGuard)
  @Requires('session.login')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async completeTwoFactorEnrollment(
    @Body() dto: TwoFactorEnrollmentRequestDto,
    @Req() req: TwoFactorChallengedRequest & RefreshRequestLike,
  ) {
    const challenge = req.twoFactorChallenge;
    if (challenge === undefined) throw new AuthException({}, 'auth.twoFactorChallengeInvalid');
    return JsonResponse.Ok(
      await this.authService.completeTwoFactorEnrollment(challenge, dto['2fa'], sessionClientFrom(req)),
    );
  }

  /**
   * @design @Public() opts out of the global CombinedAuthGuard (access-token path); JwtRefreshGuard
   * validates the refresh token independently.
   *
   * auth-passwords US-005: the handler is the one auth route that reads the raw request, because the
   * client's User-Agent and IP are what a lost-response recovery is matched against. The User-Agent is a
   * header, so an array value uses its first entry; the IP comes from `getClientIp` and the trusted-proxy
   * list, never Fastify's `req.ip`, which is the socket peer behind the Nuxt proxy (#470).
   */
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Refresh access and refresh tokens' })
  @ApiResponse({ status: 200, type: AuthResponseDto })
  @ApiResponse({ status: 401, description: 'Invalid or missing token' })
  @Public()
  @UseGuards(JwtRefreshGuard, RequiresGuard)
  @Requires('session.refresh')
  async refresh(@Principal() user: IPrincipal, @Req() req: RefreshRequestLike) {
    const data = await this.authService.refresh(user, refreshClientFrom(req));
    return JsonResponse.Ok(data);
  }

  @Get('me')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current authenticated user' })
  @ApiResponse({ status: 200, type: UserResponseDto })
  @ApiResponse({ status: 401, description: 'Missing or invalid token' })
  @UseGuards(RequiresGuard)
  @Requires('auth.me.read')
  async me(@Principal() user: IPrincipal) {
    const validatedUser = await this.authService.validateUser(user);
    if (!validatedUser) {
      throw new AuthException({}, 'auth');
    }
    // Final-review Finding D: validateUser returns the full user row including
    // passwordHash — map through UserResponseDto (the same DTO login/register
    // use) so the hash is never serialized in the response.
    return JsonResponse.Ok(await this.authService.userResponse(validatedUser));
  }

  @Patch('me')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update the current user display name' })
  @ApiResponse({ status: 200, type: UserResponseDto })
  @ApiResponse({ status: 400, description: 'Invalid profile name' })
  @ApiResponse({ status: 401, description: 'Missing or invalid token' })
  @UseGuards(RequiresGuard)
  @Requires('auth.me.update')
  async updateMe(@Principal() user: KodaPrincipal, @Body() dto: UpdateProfileDto) {
    return JsonResponse.Ok(await this.authService.updateProfile(user, dto));
  }

  @Post('password')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change the current user password' })
  @ApiResponse({ status: 200, description: 'Password changed' })
  @ApiResponse({ status: 403, description: 'Current password is incorrect' })
  @UseGuards(RequiresGuard)
  @Requires('session.password.change')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async changePassword(@Principal() user: KodaPrincipal, @Body() dto: ChangePasswordDto) {
    await this.authService.changePassword(user, dto);
    return JsonResponse.Ok({});
  }

  @Get('sessions')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List the current user’s live sessions' })
  @ApiResponse({ status: 200, type: SessionDto, isArray: true })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @UseGuards(RequiresGuard)
  @Requires('session.read')
  async listSessions(@Principal() user: KodaPrincipal) {
    const sessions = await this.authService.listSessions(user, new Date());
    return JsonResponse.Ok(sessions.map((session) => ({
      id: session.id,
      userAgent: session.userAgent,
      ip: session.ip,
      createdAt: session.createdAt.toISOString(),
      lastActiveAt: session.lastActiveAt.toISOString(),
      current: isUserPrincipal(user) && session.id === user.sessionId,
    })));
  }

  /**
   * auth-sessions US-004: ends one other device of the caller. `session.revoke` is an implicit key, so
   * the guard admits any authenticated principal and the handler's own refusal is what answers an
   * agent key or a session-less token with 401.
   */
  @Delete('sessions/:id')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke one other session of the current user' })
  @ApiResponse({ status: 200, description: 'Session revoked' })
  @ApiResponse({ status: 400, description: 'Use Sign out to end the current session' })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @ApiResponse({ status: 404, description: 'Session not found' })
  @UseGuards(RequiresGuard)
  @Requires('session.revoke')
  async revokeSession(@Principal() user: KodaPrincipal, @Param('id') id: string) {
    await this.authService.revokeSession(user, id);
    return JsonResponse.Ok({});
  }

  @Post('sessions/revoke-others')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke all other live sessions of the current user' })
  @ApiResponse({ status: 200, type: RevokeOtherSessionsResponseDto })
  @ApiResponse({ status: 401, description: 'Missing, invalid or session-less token' })
  @UseGuards(RequiresGuard)
  @Requires('session.revoke')
  async revokeOtherSessions(@Principal() user: KodaPrincipal) {
    return JsonResponse.Ok({ revoked: await this.authService.revokeOtherSessions(user) });
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke the current session (all sessions for a token issued before sessions)' })
  @ApiResponse({ status: 200, description: 'Tokens revoked' })
  @ApiResponse({ status: 401, description: 'Missing or invalid token' })
  @UseGuards(RequiresGuard)
  @Requires('session.logout')
  @Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })
  async logout(@Principal() user: KodaPrincipal) {
    // auth-sessions US-003: a user token names its session, so only that device is signed out; a legacy
    // user token and every agent principal carry no session and keep the all-sessions behaviour.
    await this.authService.logout(user.id, isUserPrincipal(user) ? user.sessionId : undefined);
    return JsonResponse.Ok({});
  }
}
