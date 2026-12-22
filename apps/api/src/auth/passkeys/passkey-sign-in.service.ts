import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuthException } from '@nathapp/nestjs-common';
import { PASSKEY_CEREMONY, type PasskeyCeremony } from './passkey-ceremony';
import type { PasskeyRelyingParty } from './passkey-relying-party';
import { PasskeyStore, type StoredPasskey } from './passkey.store';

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
  ) {}

  /** Checks a sign-in answer; every refusal is the same 401. Writes nothing but the spent challenge. */
  async verify(
    rp: PasskeyRelyingParty,
    input: PasskeySignInInput,
    now: Date,
  ): Promise<{ passkey: StoredPasskey; newCounter: number }> {
    // Spent first, in its own statement: a refused or malformed answer spends the challenge too.
    const challenge =
      typeof input.challengeId === 'string' ? await this.store.consumeChallenge(input.challengeId, { kind: 'signIn' }, now) : null;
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
    });
    if (verified === null) throw invalid();

    if ((passkey.counter > 0 || verified.newCounter > 0) && verified.newCounter <= passkey.counter) {
      this.logger.warn(`Passkey ${passkey.id} answered with a counter that did not advance; it may be cloned`);
      throw invalid();
    }
    return { passkey, newCounter: verified.newCounter };
  }
}
