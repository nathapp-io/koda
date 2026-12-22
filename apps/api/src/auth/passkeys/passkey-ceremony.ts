import type { PasskeyRelyingParty } from './passkey-relying-party';

export interface PasskeyRegistration {
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  aaguid: string | null;
}

export interface PasskeyCeremony {
  registrationOptions(
    rp: PasskeyRelyingParty,
    input: { userId: string; userName: string; excludeCredentialIds: readonly string[] },
  ): Promise<{ options: object; challenge: string }>;
  /** Null for any answer that does not verify, including a malformed one. */
  verifyRegistration(
    rp: PasskeyRelyingParty,
    input: { response: unknown; challenge: string },
  ): Promise<PasskeyRegistration | null>;
  signInOptions(rp: PasskeyRelyingParty): Promise<{ options: object; challenge: string }>;
  verifySignIn(
    rp: PasskeyRelyingParty,
    input: { response: unknown; challenge: string; credentialId: string; publicKey: string },
  ): Promise<{ newCounter: number } | null>;
}

export const PASSKEY_CEREMONY = Symbol('PASSKEY_CEREMONY');
