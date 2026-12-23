import { Inject, Injectable } from '@nestjs/common';
import { AppException, AuthException, ForbiddenAppException, NotFoundAppException } from '@nathapp/nestjs-common';
import { runWithActionContext } from '../../action-context/action-context';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import { PASSKEY_CEREMONY, type PasskeyCeremony } from './passkey-ceremony';
import { type PasskeyRelyingParty, passkeyRelyingParty } from './passkey-relying-party';
import { PasskeySignInService } from './passkey-sign-in.service';
import { PasskeyStore } from './passkey.store';

/**
 * A passkey as fresh proof that the signed-in person is present. The PIN is always required here, whatever
 * the sign-in rule says, and the challenge belongs to one user and one session.
 */
@Injectable()
export class PasskeyStepUpService {
  constructor(
    @Inject(EMAIL_CFG) private readonly email: Pick<IEmailConfig, 'webPublicUrl'>,
    @Inject(PASSKEY_CEREMONY) private readonly ceremony: PasskeyCeremony,
    private readonly store: PasskeyStore,
    private readonly signIn: PasskeySignInService,
  ) {}

  async options(userId: string, sessionId: string, now: Date): Promise<{ challengeId: string; options: object }> {
    const rp = this.relyingParty();
    const credentialIds = await this.store.credentialIdsOf(userId);
    if (credentialIds.length === 0) throw new NotFoundAppException({}, 'auth.passkeyNotFound');
    const { options, challenge } = await this.ceremony.signInOptions(rp, true, credentialIds);
    const issued = await this.store.issueChallenge({ kind: 'stepUp', userId, sessionId }, challenge, now);
    return { challengeId: issued.id, options };
  }

  /** Returns when the answer proves this user; every refusal is one 403, so a client never retries it as an expired token. */
  async prove(userId: string, sessionId: string, answer: unknown, now: Date): Promise<void> {
    // Called from a guard, which runs before the interceptor that opens the request's action context.
    await runWithActionContext({ actor: { type: 'USER', id: userId }, origin: 'rest' }, () => this.judge(userId, sessionId, answer, now));
  }

  private async judge(userId: string, sessionId: string, answer: unknown, now: Date): Promise<void> {
    const rp = this.relyingParty();
    const { challengeId, credential } = (typeof answer === 'object' && answer !== null ? answer : {}) as Record<string, unknown>;
    try {
      const { passkey, newCounter } = await this.signIn.verifyStepUp(rp, { challengeId, credential }, { userId, sessionId }, now);
      if ((await this.store.recordStepUp(passkey.id, passkey.counter, newCounter, now)) > 0) return;
    } catch (error) {
      if (!(error instanceof AuthException)) throw error;
    }
    throw new ForbiddenAppException({}, 'auth.passkeyInvalid');
  }

  private relyingParty(): PasskeyRelyingParty {
    const rp = passkeyRelyingParty(this.email.webPublicUrl);
    if (rp === null) throw new AppException(503, {}, 'auth.passkeysUnavailable', 503);
    return rp;
  }
}
