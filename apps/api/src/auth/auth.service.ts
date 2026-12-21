import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { TwoFactorService } from './two-factor/two-factor.service';
import { TwoFactorChallengeDto, TwoFactorSetupDto } from './two-factor/dto/two-factor.dto';
import { JwtStrategyProvider, JwtRefreshStrategyProvider } from '@nathapp/nestjs-auth';
import { toTwoFactorChallengeResponse, type TwoFactorChallenge } from '@nathapp/nestjs-auth-2fa';
import { AuthException, ForbiddenAppException, NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { CacheManager } from '@nathapp/nestjs-cache';
import * as bcrypt from 'bcrypt';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { bookkeeping } from '../action-context/audit-coverage';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { isUserPrincipal, type KodaPrincipal } from './principal/koda-principal.types';
import type { IPrincipal } from './types';
import { AuthResponseDto, UserResponseDto } from './dto/auth-response.dto';
import { PrismaAuthRepository } from './prisma-auth.repository';
import type { KodaUserRole } from './principal/koda-principal.types';
import { UserDomain } from './domain/auth.domain';
import { authSessionCacheKey, userAuthStateCacheKey, userTokenVersionCacheTag, withAuthSessionCacheLock } from './token-version.cache';
import { AUTH_CFG, IAuthConfig } from '../config/auth.config';
import { MembershipService } from '../permissions/membership.service';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../common/utils/prisma-errors';
import { AuthSessionService } from './sessions/auth-session.service';
import type { RefreshClient, SessionClient } from './sessions/refresh-client';
import { PasswordResetTokenStore } from './password-reset/password-reset-token.store';
import {
  CHALLENGE_TTL_SECONDS,
  PrismaTwoFactorChallengeStore,
  passwordFingerprint,
} from './two-factor/two-factor-challenge.store';
import { InstanceSecurityService } from './two-factor/instance-security.service';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../config/two-factor.config';

export interface JwtPayload {
  sub: string;
  email: string;
  role: string;
  tokenVersion: number;
  sid: string;
}

// BUG-12: same-cost bcrypt hash compared against when the email is unknown,
// so unregistered-email logins take as long as registered ones.
// The value itself is never used for authentication.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('koda-timing-equalizer', 12);

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private authRepo: PrismaAuthRepository,
    private jwtStrategyProvider: JwtStrategyProvider,
    private jwtRefreshStrategyProvider: JwtRefreshStrategyProvider,
    private cache: CacheManager,
    @Inject(AUTH_CFG) private readonly authConfig: IAuthConfig,
    private readonly membership: MembershipService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
    private readonly authSessions: AuthSessionService,
    private readonly passwordResetTokens: PasswordResetTokenStore,
    private readonly twoFactorChallenges: PrismaTwoFactorChallengeStore,
    private readonly twoFactor: TwoFactorService,
    private readonly instanceSecurity: InstanceSecurityService,
    @Inject(TWO_FACTOR_CFG) private readonly twoFactorConfig: ITwoFactorConfig,
  ) {}

  async register(registerDto: RegisterDto, client: SessionClient) {
    const { password } = registerDto;
    // Emails are canonicalised to lower-case on write; lookups are
    // case-insensitive so rows created before normalization still resolve.
    const email = registerDto.email.trim().toLowerCase();
    // BUG-8: never leak the email local-part into the display name
    const name = registerDto.name ?? 'User';
    const allowWhenUsersExist = this.authConfig.registrationEnabled;

    // Both bootstrap gates need the same fact — whether the users table is empty — so it is read once.
    // The owner rule (permissions P1a, US-004) only applies while the seat is free; the closed-
    // registration gate only refuses when it is taken.
    const ownerEmail = this.authConfig.ownerEmail;
    const anyUser = ownerEmail !== undefined || !allowWhenUsersExist
      ? await this.authRepo.findAnyUser()
      : null;

    // Permissions P1a (US-004): when the installation names its Owner, only that email may take the
    // first registration. Refused before the create (and before bcrypt), so a refused attempt leaves
    // the users table empty; the repository's locked check stays authoritative for the empty-table race.
    if (ownerEmail !== undefined && email !== ownerEmail && anyUser === null) {
      throw new ForbiddenAppException({}, 'registration');
    }

    // Fast path: refuse before paying for bcrypt. The locked check in the
    // repository stays authoritative for the empty-table race.
    if (!allowWhenUsersExist && anyUser !== null) {
      throw new ForbiddenAppException({}, 'registration');
    }

    // A legacy mixed-case row does not collide with the plain unique index,
    // so an explicit case-insensitive check is needed when registration is open.
    if (allowWhenUsersExist && (await this.authRepo.findUserByEmail(email))) {
      throw new ConflictAppException({}, 'auth');
    }

    const passwordHash = await bcrypt.hash(password, 12);

    // The user row and the bindings it must never be missing are one unit (B4): a committed user whose
    // Owner or baseline binding failed would answer an error, leave the Owner seat taken, and leave an
    // installation with an Owner nobody holds. The session is issued after the commit, so a rolled-back
    // registration never hands out a token for a user that does not exist.
    const created = await this.membership.afterCommit(() =>
      this.txManager.run(async () => {
        const outcome = await this.authRepo
          .findAnyUserAndCreate({ email, name, passwordHash }, { allowWhenUsersExist })
          .catch((error: unknown) => {
            if (isUniqueViolation(error, 'email')) throw new ConflictAppException({}, 'auth');
            throw error;
          });
        if (!outcome) return null;

        // The first user gets the installation's Owner binding; everyone else starts at the member
        // baseline. The hooks run before the session is issued.
        await this.membership.bindOwnerIfFirst(outcome.user.id, outcome.firstUser);
        await this.membership.bindBaseline({ type: 'USER', id: outcome.user.id });
        await this.audit.record({
          key: 'auth.register', resourceType: 'user', resourceId: outcome.user.id,
          projectId: null, summary: 'registered',
        });
        return outcome.user;
      }),
    );
    if (!created) {
      throw new ForbiddenAppException({}, 'registration');
    }

    // Owner binding creation can bump tokenVersion inside the transaction.
    const user = await this.authRepo.findUserById(created.id);
    if (!user || user.disabled) throw new AuthException({}, 'auth');
    return this.issueSession(user, client);
  }

  async registrationStatus(): Promise<{ open: boolean }> {
    if (this.authConfig.registrationEnabled) return { open: true };
    return { open: (await this.authRepo.findAnyUser()) === null };
  }

  async login(loginDto: LoginDto, client: SessionClient): Promise<AuthResponseDto | TwoFactorChallengeDto> {
    const { email, password } = loginDto;

    const user = await this.authRepo.findUserByEmail(email);

    if (!user) {
      // BUG-12: burn the same bcrypt CPU as a real login so response
      // timing cannot enumerate registered emails.
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      throw new AuthException({}, 'auth.invalidCredentials');
    }

    const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
    // A disabled account answers exactly like a wrong password (no enumeration).
    if (!isPasswordValid || user.disabled) {
      throw new AuthException({}, 'auth.invalidCredentials');
    }

    // Activation takes this same user lock. Decide whether a factor is required only after
    // acquiring it, and retain it through challenge/session creation (nested run joins this tx).
    // A session that commits first remains valid; a login that loses to enable must prove 2FA.
    return this.txManager.run(async () => {
      await this.authRepo.lockUser(user.id);
      if (await this.twoFactor.isEnabled(user.id)) {
        const challenge = await bookkeeping('auth.two-factor-challenge', () =>
          this.twoFactorChallenges.issue(user.id, {
            kind: 'signIn',
            ttlSeconds: CHALLENGE_TTL_SECONDS,
            binding: passwordFingerprint(user.passwordHash),
          }),
        );
        return { ...toTwoFactorChallengeResponse(challenge), enrollmentRequired: false };
      }

      // account-2fa US-008: an instance that requires a second factor refuses the session to an account
      // that has none, and answers an enrollment challenge instead — the two routes below are the only way
      // to complete it. The policy is read only after the account's own factor is ruled out, so a user who
      // already has 2FA keeps the sign-in step US-006 pins.
      //
      // A missing master key drops the requirement instead of enforcing it: the enrollment routes cannot
      // seal a secret without it (503), so enforcing would lock every account out of the instance — and a
      // deployment that lost the key could not be signed into to turn the setting off again. The warning is
      // the only trace, because the sign-in still succeeds.
      if (await this.instanceSecurity.requireTwoFactor()) {
        const enrollment = await this.enrollmentChallenge(user);
        if (enrollment !== null) return enrollment;
      }

      // Branch fix B1: the hash proved above must still be the account's password at the moment the session
      // is written, read under the user row lock every password write takes. A change that commits while
      // this request is hashing therefore refuses this sign-in — 401, like a wrong password — instead of
      // handing out a session its bulk revocation has already run past; and a change that arrives later
      // waits for the session, then revokes it. Without the fence the new session would refresh for good,
      // because a password change leaves `tokenVersion` alone.
      const verifiedHash = user.passwordHash;
      return this.issueSession(user, client, async () => {
        const locked = await this.authRepo.lockUser(user.id);
        return locked !== null && !locked.disabled && locked.passwordHash === verifiedHash;
      });
    });
  }

  /**
   * Completes a sign-in whose challenge a guard has already claimed (US-005's device of the challenge is
   * the disable route's deletion; the completion itself is the seam US-006's sign-in route calls).
   *
   * The order is the point. `consume` spends the challenge first, so two requests presenting one token
   * cannot both answer a session — the second reads `consumedAt` and is refused before anything is read.
   * The fence then re-proves under the user row lock what the password step proved before the challenge
   * existed: the account is still enabled and still has the very password hash the challenge was minted
   * against. A password changed in between therefore answers 401 and issues nothing, exactly like a wrong
   * password, instead of handing out a session the account's new owner never authorized.
   *
   * The fence also locks and re-checks the enabled factor until the session commits. Disable retains
   * consumed challenges, so it may have completed after the spend above. In that case the missing factor
   * refuses this session; if this fence wins first, disable waits for the session's commit. The check is
   * unconditional: only the code step comes through here, and a claim of an enrollment challenge is
   * refused by the guard before the handler (US-006 AC-15). US-008's enrollment does not come through this
   * path at all — it writes its factor and its session in one transaction under the same user lock — so
   * nothing here has to special-case it (branch fix B4).
   */
  async completeTwoFactorLogin(challenge: TwoFactorChallenge, client: SessionClient): Promise<AuthResponseDto> {
    return await this.completeChallenge(challenge, client);
  }

  /**
   * account-2fa US-008 — starts the enrollment the sign-in branch answered a challenge for.
   *
   * The route is public and the challenge is its only credential, so there is no principal here to read:
   * the challenge names the account. `TwoFactorService.setup` is the same pending-secret write the
   * password-confirmed account route makes, and it answers the two refusals this route inherits: 409 when
   * the account already has 2FA on (a setup that completed while the challenge was open), and 503 when
   * this server has no master key. The write is bookkeeping under the setup reason, so the route records
   * no audit entry of its own — the enrollment records one when it completes.
   */
  async startTwoFactorEnrollment(challenge: TwoFactorChallenge): Promise<TwoFactorSetupDto> {
    const user = await this.accountOf(challenge);
    // Pre-release review R8: the same password binding the completion checks. A challenge minted before a
    // password change must not replace the account's pending secret, which would break the real owner's setup.
    if (passwordFingerprint(user.passwordHash) !== challenge.binding) throw new AuthException({}, 'auth');
    return await this.twoFactor.setup(user.id, user.email);
  }

  /**
   * account-2fa US-008 — completes the enrollment and signs the user in.
   *
   * The code is verified by `TwoFactorService.enable`, not by the library's force guard: that guard only
   * reads settings whose `isSet` is true, and a pending enrollment is exactly the one it ignores. What is
   * left for this method is the order of the writes, and it is one transaction (branch fix B2/B4):
   *
   * 1. the user row lock every password write and the admin reset take, then the challenge's own proof —
   *    the account is still enabled and still has the password hash the challenge was minted against. A
   *    password reset between the two sign-in steps therefore refuses the enrollment *before* any of it is
   *    written: no factor is turned on and no recovery code is issued to the account's former owner;
   * 2. the challenge is spent, so one token cannot complete two enrollments;
   * 3. `enable` activates the pending factor under the lock it verified, replaces the recovery codes, and
   *    audits `'two-factor enabled'` — the handler runs as the challenge's user, so the entry names them;
   * 4. the session is written inside the same transaction, while the user row (and the factor row `enable`
   *    just updated) are still locked. An admin reset therefore cannot slip between the enrollment and its
   *    session: a reset that commits first sees only a pending enrollment and refuses (409, nothing
   *    written), and this enrollment then activates the factor and opens its session; a reset that arrives
   *    second waits for this commit, then clears the factor and revokes the session it just observed.
   *    Neither order leaves a live session on an account with no factor. It is also why `issueSession`
   *    needs no fence here: the checks step 1 makes are re-proved under that lock and hold until this
   *    commit.
   */
  async completeTwoFactorEnrollment(
    challenge: TwoFactorChallenge,
    code: string | undefined,
    client: SessionClient,
  ): Promise<AuthResponseDto & { recoveryCodes: string[] }> {
    return await this.txManager.run(async () => {
      const locked = await this.authRepo.lockUser(challenge.userId);
      if (
        locked === null
        || locked.disabled
        || passwordFingerprint(locked.passwordHash) !== challenge.binding
      ) {
        throw new AuthException({}, 'auth');
      }

      const user = await this.accountOf(challenge);

      // The spend is bookkeeping, not an audited action, for the same reason `completeChallenge` gives.
      const consumed = await bookkeeping(
        'auth.two-factor-challenge',
        () => this.twoFactorChallenges.consume(challenge.id),
      );
      if (!consumed) throw new AuthException({}, 'auth.twoFactorChallengeInvalid');

      const { recoveryCodes } = await this.twoFactor.enable(user.id, code);
      const session = await this.issueSession(user, client);
      return { ...session, recoveryCodes };
    });
  }

  /**
   * The enrollment challenge the sign-in branch answers, or null when this server cannot offer enrollment.
   *
   * The master key is read here rather than inside the policy service, because it is a capability of this
   * server and not part of the instance's setting: the setting stays `true` while the key is missing, so
   * restoring the key restores enforcement without an operator touching it again.
   */
  private async enrollmentChallenge(user: UserDomain): Promise<TwoFactorChallengeDto | null> {
    if (this.twoFactorConfig.encryptionKey === undefined) {
      this.logger.warn(
        'two-factor enrollment is required for this instance but TWO_FACTOR_ENCRYPTION_KEY is unset; '
        + 'signing in without a second factor instead of locking every account out',
      );
      return null;
    }

    const challenge = await bookkeeping('auth.two-factor-challenge', () =>
      this.twoFactorChallenges.issue(user.id, {
        kind: 'enrollment',
        ttlSeconds: CHALLENGE_TTL_SECONDS,
        binding: passwordFingerprint(user.passwordHash),
      }),
    );
    return { ...toTwoFactorChallengeResponse(challenge), enrollmentRequired: true };
  }

  /**
   * The account a claimed challenge belongs to, as the enrollment routes read it.
   *
   * A disabled account is refused here as it is on every other step: the challenge was minted for an
   * account that was enabled then, and an administrative disable between the steps must not let it
   * enroll a factor or open a session.
   */
  private async accountOf(challenge: TwoFactorChallenge): Promise<UserDomain> {
    const user = await this.authRepo.findUserById(challenge.userId);
    if (!user || user.disabled) throw new AuthException({}, 'auth');
    return user;
  }

  /**
   * The code step's completion: spend the challenge, then issue the session behind the fence. US-008's
   * enrollment writes its own transaction instead (see `completeTwoFactorEnrollment`), because it has to
   * activate a factor before the session exists and must not commit one without the other.
   */
  private async completeChallenge(challenge: TwoFactorChallenge, client: SessionClient): Promise<AuthResponseDto> {
    // The spend is bookkeeping, not an audited action: a challenge row's lifecycle is not something an
    // operator reads the audit log for, and the session this may go on to issue has its own reason.
    const consumed = await bookkeeping(
      'auth.two-factor-challenge',
      () => this.twoFactorChallenges.consume(challenge.id),
    );
    if (!consumed) throw new AuthException({}, 'auth.twoFactorChallengeInvalid');

    const user = await this.accountOf(challenge);

    const fingerprint = challenge.binding;
    return this.issueSession(user, client, async () => {
      const locked = await this.authRepo.lockUser(challenge.userId);
      return locked !== null
        && !locked.disabled
        && passwordFingerprint(locked.passwordHash) === fingerprint
        && await this.twoFactorChallenges.lockEnabledFactor(challenge.userId);
    });
  }

  async refresh(principal: IPrincipal, client: RefreshClient) {
    // H1: the refresh strategy flags tokens issued before a logout
    // (tokenVersion < current). Never mint a new pair from those.
    if (principal.revoked) {
      throw new AuthException({}, 'auth');
    }

    // A pair this feature issues names both its session and its own token row. A token carrying neither
    // claim predates sessions, and one carrying only one of them is not a pair this service minted: both
    // are refused before any write rather than guessed at, so every user signs in once after the deploy.
    const sessionId = principal.extra?.['sessionId'];
    const tokenId = principal.extra?.['tokenId'];
    if (typeof sessionId !== 'string' || typeof tokenId !== 'string') {
      throw new AuthException({}, 'auth');
    }

    // JwtRefreshStrategy returns IPrincipal (with .id), not JwtPayload (with .sub)
    const user = await this.authRepo.findUserById(principal.id);

    if (!user || user.disabled) {
      throw new AuthException({}, 'auth');
    }

    // auth-sessions US-003/4: the session is continued, not replaced, and the store's conditional
    // rotation is the fence against logout. `rotate` slides a live session and marks the presented token
    // used in one transaction, so it either loses to a concurrent revoke — and this call then answers 401
    // with nothing written — or it wins and the pair it authorises belongs to the very session the logout
    // revokes next. A standalone liveness read could not give that guarantee.
    const role = await this.roleClaim(user.id);
    const nextTokenId = randomUUID();
    const [refreshToken, accessToken] = await Promise.all([
      this.generateRefreshToken(user.id, user.tokenVersion, sessionId, nextTokenId),
      this.generateAccessToken(user.id, user.email, role, user.tokenVersion, sessionId),
    ]);

    const outcome = await this.authSessions.rotate({
      sessionId,
      presentedTokenId: tokenId,
      nextTokenId,
      nextExpiresAt: this.refreshExpiryOf(refreshToken),
      now: new Date(),
      // auth-passwords US-005: the first use binds the token to this client, and a recovery must match it.
      client,
    });

    // The session ended (a logout, an expiry): mint nothing and record nothing — a dead session is not
    // evidence of theft.
    if (outcome.kind === 'invalid') {
      throw new AuthException({}, 'auth');
    }

    if (outcome.kind === 'reused') {
      // The presented token was already spent: the session is revoked by now, so the cached activity
      // answer must not outlive it, and the theft goes on the record after that revocation has committed.
      // The eviction takes the session's cache lock, so a lookup that read the store before this revoke
      // cannot repopulate the key after it (see `withAuthSessionCacheLock`).
      await withAuthSessionCacheLock(sessionId, () => this.cache.invalidate(authSessionCacheKey(sessionId)));
      await this.recordRefreshEvent(outcome.userId, 'refresh token reuse; session revoked');
      throw new AuthException({}, 'auth');
    }

    if (outcome.kind === 'recovered') {
      // A lost response was recovered (rotation step 5). A thief replaying a stolen newest token inside
      // the window takes the same path, so the recovery goes on the record next to the reuse revocations,
      // naming the IP it came from (US-005: the recovery is the one refresh outcome worth chasing).
      await this.recordRefreshEvent(
        user.id,
        `refresh token lost-response recovery; session kept; ip ${outcome.ip ?? 'unknown'}`,
      );
    }

    return { accessToken, refreshToken, user: UserResponseDto.from(user, role) };
  }

  /**
   * Records a `session.refresh` entry for what `AuthSessionService.rotate` has already committed: a reuse
   * revocation, or a lost-response recovery.
   *
   * `AuditRecorder.record` must run inside a transaction and the rotation's own is closed, so this opens
   * one of its own. A failed write is logged and swallowed: the rotation's outcome stands either way, and
   * the caller's answer (401 for a reuse, the new pair for a recovery) must not become a 500 about its
   * bookkeeping.
   */
  private async recordRefreshEvent(userId: string, summary: string): Promise<void> {
    try {
      await this.txManager.run(() => this.audit.record({
        key: 'session.refresh',
        resourceType: 'user',
        resourceId: userId,
        projectId: null,
        summary,
      }));
    } catch (error) {
      this.logger.warn(`failed to record session.refresh (${summary}) for user ${userId}: ${String(error)}`);
    }
  }

  /** Display/compatibility claim only; authorization uses permission keys. */
  async roleClaim(userId: string): Promise<KodaUserRole> {
    return (await this.membership.isGlobalAdmin(userId)) ? 'ADMIN' : 'MEMBER';
  }

  async userResponse(user: UserDomain): Promise<UserResponseDto> {
    return UserResponseDto.from(user, await this.roleClaim(user.id));
  }

  /**
   * The session shape shared by register, login, refresh and invite acceptance.
   *
   * `client` (auth-sessions US-001) is the device the sign-in presented: it is written on the session row
   * so the account page can name it. It is a required argument, not a defaulted one, because a caller that
   * forgot to read the request would store a session nobody can identify.
   *
   * `fence` (branch fix B1) is a credential re-check that `AuthSessionService.start` runs inside the
   * session's own transaction, before the rows are written: a sign-in it refuses writes no session and
   * answers like a wrong password.
   */
  async issueSession(user: UserDomain, client: SessionClient, fence?: () => Promise<boolean>): Promise<AuthResponseDto> {
    // Derive once so the JWT and response describe the same binding snapshot.
    const role = await this.roleClaim(user.id);
    const response = UserResponseDto.from(user, role);
    const sessionId = randomUUID();
    const tokenId = randomUUID();
    const [refreshToken, accessToken] = await Promise.all([
      this.generateRefreshToken(user.id, user.tokenVersion, sessionId, tokenId),
      this.generateAccessToken(user.id, user.email, role, user.tokenVersion, sessionId),
    ]);
    const started = await this.authSessions.start({
      userId: user.id,
      sessionId,
      tokenId,
      expiresAt: this.refreshExpiryOf(refreshToken),
      client,
    }, fence);
    if (!started) throw new AuthException({}, 'auth');
    return { accessToken, refreshToken, user: response };
  }

  /** The `exp` of a signed refresh token, as the session expiry both start and rotate persist. */
  private refreshExpiryOf(refreshToken: string): Date {
    const claims = JSON.parse(Buffer.from(refreshToken.split('.')[1] ?? '', 'base64url').toString()) as { exp?: number };
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) {
      throw new Error('Signed refresh token did not contain a valid exp claim');
    }
    return new Date(claims.exp * 1000);
  }

  async listSessions(principal: KodaPrincipal, now: Date) {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    return this.authSessions.listActive(principal.id, now);
  }

  /**
   * Ends one other session of the caller (auth-sessions US-004).
   *
   * The refusals come first and write nothing: a principal with no session of its own (an agent API
   * key, or a legacy access token without a `sid`) has no devices to manage, and its own session
   * cannot be ended here — Sign out exists for that, and answering 400 keeps a user from throwing
   * itself out with a stale page.
   *
   * The revoke is then the audited work: a target that is not one of the caller's live sessions
   * answers 404 from *inside* the transaction, so the row and the `session.revoke` entry roll back
   * together and a refused request leaves no trace. Afterwards the revoked session's cached activity
   * is evicted under the same per-session lock the fill takes, so the device's access token stops
   * working on its next request instead of when the 60 s TTL runs out.
   */
  async revokeSession(principal: KodaPrincipal, sessionId: string): Promise<void> {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    if (sessionId === principal.sessionId) throw new ValidationAppException({}, 'auth.sessionCurrent');
    const now = new Date();

    await this.audit.audited(
      async () => {
        const revoked = await this.authSessions.revokeLive(sessionId, principal.id, 'user-revoke', now);
        if (!revoked) throw new NotFoundAppException({}, 'auth.sessionNotFound');
      },
      () => ({
        key: 'session.revoke',
        resourceType: 'user',
        resourceId: principal.id,
        projectId: null,
        summary: 'session revoked',
      }),
    );

    // Direct key, not a tag: the MEMORY strategy has no tag registry (see `logout`). The lock keeps a
    // fill that read the store before this revoke from writing its stale answer after the eviction.
    await withAuthSessionCacheLock(sessionId, () => this.cache.invalidate(authSessionCacheKey(sessionId)));
  }

  /** Revoke every other live session and evict its cached activity only after the audit transaction commits. */
  async revokeOtherSessions(principal: KodaPrincipal): Promise<number> {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    const now = new Date();
    const revokedIds = await this.audit.audited(
      () => this.authSessions.revokeAllForUser(principal.id, 'user-revoke', now, principal.sessionId),
      (ids) => ({
        key: 'session.revoke',
        resourceType: 'user',
        resourceId: principal.id,
        projectId: null,
        summary: `other sessions revoked: ${ids.length}`,
      }),
    );
    // One lock per session, and sessions never wait on each other (see `withAuthSessionCacheLock`), so
    // these evictions are independent: awaiting them one by one would make a user with many sessions
    // pay the sum of their round-trips instead of the slowest one (branch fix M1).
    await Promise.all(revokedIds.map(id => withAuthSessionCacheLock(id, () => this.cache.invalidate(authSessionCacheKey(id)))));
    return revokedIds.length;
  }

  async updateProfile(principal: KodaPrincipal, dto: UpdateProfileDto): Promise<UserResponseDto> {
    if (!isUserPrincipal(principal)) throw new AuthException({}, 'auth');
    const user = await this.authRepo.findUserById(principal.id);
    if (!user || user.disabled) throw new AuthException({}, 'auth');

    const updated = await this.audit.audited(
      () => this.authRepo.updateUserName(user.id, dto.name),
      () => ({
        key: 'auth.me.update',
        resourceType: 'user',
        resourceId: user.id,
        projectId: null,
        summary: 'profile updated',
      }),
    );
    return this.userResponse(updated);
  }

  async changePassword(principal: KodaPrincipal, dto: ChangePasswordDto): Promise<void> {
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    const sessionId = principal.sessionId;
    const user = await this.authRepo.findUserById(principal.id);
    if (!user || user.disabled) throw new AuthException({}, 'auth');
    if (!(await bcrypt.compare(dto.currentPassword, user.passwordHash))) {
      throw new ForbiddenAppException({}, 'auth.currentPasswordWrong');
    }
    // The hash the compare above proved. The transaction only writes while it is still the stored one,
    // so two changes racing the same correct `currentPassword` cannot both win (branch fix B1).
    const verifiedHash = user.passwordHash;
    const hash = await bcrypt.hash(dto.newPassword, 12);
    const now = new Date();
    const revoked = await this.audit.audited(async () => {
      // User row first, then the rows that hang off it — the lock order `PasswordResetService.confirm`
      // and the reset request use too (branch fix B2), so a concurrent confirmation cannot deadlock
      // against this transaction. Under READ COMMITTED the lock also re-reads the row: another change
      // that committed while this request was hashing is visible in `locked`, and one still in flight
      // waits behind it.
      const locked = await this.authRepo.lockUser(user.id);
      // The account as the lock sees it, not as the checks above saw it (branch fix B2): an administrative
      // disable commits its own update on this row, so one that finished while this request was verifying
      // or hashing is visible here and only here. It answers like the refusal above the transaction — 401,
      // nothing written — instead of letting a disabled account change its own password.
      if (!locked || locked.disabled) throw new AuthException({}, 'auth');
      // A concurrent change of the same user committed first, so the `currentPassword` this request
      // verified is no longer the account's password: answer the same 403 a wrong current password gets
      // and write nothing, instead of overwriting the change that won.
      if (locked.passwordHash !== verifiedHash) {
        throw new ForbiddenAppException({}, 'auth.currentPasswordWrong');
      }
      // Revalidated under the lock as well: a change that won revokes every other session of the user, so
      // this caller's session may already be gone. A stale request ends here with nothing written.
      if (!(await this.authSessions.isActive(sessionId, now))) throw new AuthException({}, 'auth');
      await this.authRepo.updatePasswordHash(user.id, hash);
      const revokedIds = await this.authSessions.revokeAllForUser(user.id, 'password-change', now, sessionId);
      // auth-passwords US-003: a reset link emailed before this change stops working, in the same
      // transaction, so the password write and the link invalidation commit or roll back together.
      await this.passwordResetTokens.discardUnusedFor(user.id);
      return revokedIds;
    }, () => ({ key: 'session.password.change', resourceType: 'user', resourceId: user.id, projectId: null, summary: 'password changed' }));
    for (const id of revoked) {
      await withAuthSessionCacheLock(id, () => this.cache.invalidate(authSessionCacheKey(id)));
    }
    await this.cache.invalidate(userAuthStateCacheKey(user.id));
  }

  async validateUser(principal: IPrincipal) {
    const user = await this.authRepo.findUserById(principal.id);

    return user || null;
  }

  /**
   * Ends the caller's session, or — for a token issued before sessions — every session of the user.
   *
   * With a `sessionId` (auth-sessions US-003) the revoke is the audited work, so the session row and the
   * `session.logout` entry commit or roll back together, and `tokenVersion` is untouched: logging out one
   * device must leave the others signed in. A revoke that matches nothing (already ended, or a session
   * another user owns) is not an error — the request still answers 200 and still records the entry.
   *
   * Without one (a legacy access token, or an agent principal) the `tokenVersion` bump stays as before,
   * together with the user-cache evictions the bump needs.
   */
  async logout(userId: string, sessionId?: string): Promise<void> {
    if (sessionId !== undefined) {
      await this.audit.audited(
        () => this.authSessions.revoke(sessionId, userId, 'logout', new Date()),
        () => ({
          key: 'session.logout',
          resourceType: 'user',
          resourceId: userId,
          projectId: null,
          summary: 'logged out',
        }),
      );
      // The activity answer is cached for 60 s as an object; evict it by its direct key, because the
      // MEMORY strategy has no tag registry (see the note below) and would never match a tag. The
      // eviction takes the session's cache lock, so a lookup that read the store before this revoke
      // cannot repopulate the key after it (see `withAuthSessionCacheLock`).
      await withAuthSessionCacheLock(sessionId, () => this.cache.invalidate(authSessionCacheKey(sessionId)));
      return;
    }

    await this.audit.audited(
      () => this.authRepo.bumpTokenVersion(userId),
      () => ({
        key: 'session.logout',
        resourceType: 'user',
        resourceId: userId,
        projectId: null,
        summary: 'logged out',
      }),
    );
    await this.cache.invalidate(userTokenVersionCacheTag(userId), { mode: 'tag' });
    // MEMORY strategy has no tag registry, so tag mode degrades to deleting the
    // literal `USER:<id>` key and never matches `USER-AUTH-STATE:<id>`. Evict
    // the cached 60 s auth state by its direct key as well.
    await this.cache.invalidate(userAuthStateCacheKey(userId));
  }

  async generateAccessToken(userId: string, email: string, role: string, tokenVersion: number, sessionId: string): Promise<string> {
    const payload: JwtPayload = { sub: userId, email, role, tokenVersion, sid: sessionId };
    return this.jwtStrategyProvider.signAsync(payload);
  }

  async generateRefreshToken(userId: string, tokenVersion: number, sessionId: string, tokenId: string): Promise<string> {
    return this.jwtRefreshStrategyProvider.signAsync({ sub: userId, tokenVersion, sid: sessionId, jti: tokenId });
  }
}
