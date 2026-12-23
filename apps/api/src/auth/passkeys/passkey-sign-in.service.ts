import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuthException } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { currentContext, runWithActionContext } from '../../action-context/action-context';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { AuthService } from '../auth.service';
import type { AuthResponseDto } from '../dto/auth-response.dto';
import { PrismaAuthRepository } from '../prisma-auth.repository';
import type { SessionClient } from '../sessions/refresh-client';
import { InstanceSecurityService } from '../two-factor/instance-security.service';
import { PASSKEY_CEREMONY, type PasskeyCeremony } from './passkey-ceremony';
import type { PasskeyRelyingParty } from './passkey-relying-party';
import { type ChallengeOwner, PasskeyStore, type StoredPasskey } from './passkey.store';

export interface PasskeySignInInput {
  challengeId: string;
  credential: unknown;
}

function invalid(): AuthException {
  return new AuthException({}, 'auth.passkeyInvalid');
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

@Injectable()
export class PasskeySignInService {
  private readonly logger = new Logger(PasskeySignInService.name);

  constructor(
    private readonly store: PasskeyStore,
    @Inject(PASSKEY_CEREMONY) private readonly ceremony: PasskeyCeremony,
    private readonly authService: AuthService,
    private readonly authRepo: PrismaAuthRepository,
    private readonly audit: AuditRecorder,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly security: InstanceSecurityService,
  ) {}

  /** Verifies the answer, then commits counter, session and audit entry in one transaction as the owner. */
  async signIn(rp: PasskeyRelyingParty, input: PasskeySignInInput, client: SessionClient, now: Date): Promise<AuthResponseDto> {
    const { passkey, newCounter } = await this.verify(rp, input, now);
    const enclosing = currentContext();
    return runWithActionContext(
      {
        actor: { type: 'USER', id: passkey.userId },
        origin: enclosing?.origin ?? 'rest',
        ...(enclosing ? { correlationId: enclosing.correlationId } : {}),
      },
      () =>
        this.txManager.run(async () => {
          const locked = await this.authRepo.lockUser(passkey.userId);
          if (locked === null || locked.disabled) throw invalid();
          if ((await this.store.advanceCounter(passkey.id, passkey.counter, newCounter, now)) === 0) throw invalid();
          const user = await this.authRepo.findUserById(passkey.userId);
          if (user === null || user.disabled) throw invalid();
          const session = await this.authService.issueSession(user, client);
          await this.audit.record({
            key: 'session.login',
            resourceType: 'user',
            resourceId: passkey.userId,
            projectId: null,
            summary: 'signed in with a passkey',
          });
          return session;
        }),
    );
  }

  /** Checks a sign-in answer; every refusal is the same 401. Writes nothing but the spent challenge. */
  verify(rp: PasskeyRelyingParty, input: PasskeySignInInput, now: Date): Promise<{ passkey: StoredPasskey; newCounter: number }> {
    // Read at the check, not taken from the options: turning the rule on also covers prompts already open.
    return this.check(rp, input, { kind: 'signIn' }, () => this.security.requirePasskeyVerification(), now);
  }

  /** The same check for a signed-in person: their own passkey, their own challenge, always with the PIN. */
  async verifyStepUp(
    rp: PasskeyRelyingParty,
    input: { challengeId: unknown; credential: unknown },
    owner: { userId: string; sessionId: string },
    now: Date,
  ): Promise<{ passkey: StoredPasskey; newCounter: number }> {
    const verified = await this.check(rp, input, { kind: 'stepUp', ...owner }, () => true, now);
    if (verified.passkey.userId !== owner.userId) throw invalid();
    return verified;
  }

  private async check(
    rp: PasskeyRelyingParty,
    input: { challengeId: unknown; credential: unknown },
    owner: ChallengeOwner,
    requireVerification: () => Promise<boolean> | boolean,
    now: Date,
  ): Promise<{ passkey: StoredPasskey; newCounter: number }> {
    // Spent first, in its own statement: a refused or malformed answer spends the challenge too.
    const challenge =
      typeof input.challengeId === 'string' ? await this.store.consumeChallenge(input.challengeId, owner, now) : null;
    if (challenge === null) throw invalid();

    const credentialId = field(input.credential, 'id');
    if (typeof credentialId !== 'string' || credentialId === '') throw invalid();
    const passkey = await this.store.findByCredentialId(credentialId);
    if (passkey === null) throw invalid();

    const handle = field(field(input.credential, 'response'), 'userHandle');
    if (handle !== undefined && handle !== null) {
      if (typeof handle !== 'string' || Buffer.from(handle, 'base64url').toString('utf8') !== passkey.userId) throw invalid();
    }

    const verified = await this.ceremony.verifySignIn(rp, {
      response: input.credential,
      challenge,
      credentialId,
      publicKey: passkey.publicKey,
      requireVerification: await requireVerification(),
    });
    if (verified === null) throw invalid();

    if ((passkey.counter > 0 || verified.newCounter > 0) && verified.newCounter <= passkey.counter) {
      this.logger.warn(`Passkey ${passkey.id} answered with a counter that did not advance; it may be cloned`);
      throw invalid();
    }
    return { passkey, newCounter: verified.newCounter };
  }
}
