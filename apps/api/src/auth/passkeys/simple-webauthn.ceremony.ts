import { Injectable } from '@nestjs/common';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { PasskeyCeremony, PasskeyRegistration } from './passkey-ceremony';
import type { PasskeyRelyingParty } from './passkey-relying-party';

const RP_NAME = 'Koda';

type RegistrationResponse = Parameters<typeof verifyRegistrationResponse>[0]['response'];
type AuthenticationResponse = Parameters<typeof verifyAuthenticationResponse>[0]['response'];

const KNOWN_TRANSPORTS = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);

/** The optional transports of a registration: a bounded array of known names, or null when malformed. */
function readTransports(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 16) return null;
  for (const item of value) {
    if (typeof item !== 'string' || !KNOWN_TRANSPORTS.has(item)) return null;
  }
  return [...(value as string[])];
}

@Injectable()
export class SimpleWebAuthnCeremony implements PasskeyCeremony {
  async registrationOptions(
    rp: PasskeyRelyingParty,
    input: { userId: string; userName: string; excludeCredentialIds: readonly string[] },
  ): Promise<{ options: object; challenge: string }> {
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: rp.rpId,
      userName: input.userName,
      userID: new TextEncoder().encode(input.userId),
      excludeCredentials: input.excludeCredentialIds.map((id) => ({ id })),
      // Always required here, whatever the sign-in rule: every stored passkey keeps working if the rule is turned on.
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    return { options, challenge: options.challenge };
  }

  async verifyRegistration(
    rp: PasskeyRelyingParty,
    input: { response: unknown; challenge: string },
  ): Promise<PasskeyRegistration | null> {
    try {
      const result = await verifyRegistrationResponse({
        response: input.response as RegistrationResponse,
        expectedChallenge: input.challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        requireUserVerification: true,
      });
      if (!result.verified || !result.registrationInfo) return null;
      const { credential, aaguid } = result.registrationInfo;
      const transports = readTransports(credential.transports);
      if (transports === null) return null;
      return {
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        transports,
        aaguid: aaguid ?? null,
      };
    } catch {
      return null;
    }
  }

  async signInOptions(
    rp: PasskeyRelyingParty,
    requireVerification: boolean,
    allowCredentialIds?: readonly string[],
  ): Promise<{ options: object; challenge: string }> {
    const options = await generateAuthenticationOptions({
      rpID: rp.rpId,
      userVerification: requireVerification ? 'required' : 'preferred',
      ...(allowCredentialIds ? { allowCredentials: allowCredentialIds.map((id) => ({ id })) } : {}),
    });
    return { options, challenge: options.challenge };
  }

  async verifySignIn(
    rp: PasskeyRelyingParty,
    input: { response: unknown; challenge: string; credentialId: string; publicKey: string; requireVerification: boolean },
  ): Promise<{ newCounter: number } | null> {
    try {
      const result = await verifyAuthenticationResponse({
        response: input.response as AuthenticationResponse,
        expectedChallenge: input.challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        requireUserVerification: input.requireVerification,
        // The counter is judged by the sign-in service, so the library compares against 0.
        credential: {
          id: input.credentialId,
          publicKey: new Uint8Array(Buffer.from(input.publicKey, 'base64url')),
          counter: 0,
        },
      });
      if (!result.verified) return null;
      return { newCounter: result.authenticationInfo.newCounter };
    } catch {
      return null;
    }
  }
}
