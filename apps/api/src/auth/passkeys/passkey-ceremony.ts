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
  /** `requireVerification` false lets the browser skip the PIN; the caller reads the instance setting. */
  signInOptions(
    rp: PasskeyRelyingParty,
    requireVerification: boolean,
    /** Limits the prompt to these passkeys. Absent at sign-in, which names no account. */
    allowCredentialIds?: readonly string[],
  ): Promise<{ options: object; challenge: string }>;
  verifySignIn(
    rp: PasskeyRelyingParty,
    input: { response: unknown; challenge: string; credentialId: string; publicKey: string; requireVerification: boolean },
  ): Promise<{ newCounter: number } | null>;
}

export const PASSKEY_CEREMONY = Symbol('PASSKEY_CEREMONY');
