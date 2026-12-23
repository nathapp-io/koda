import type { PasskeyRelyingParty } from './passkey-relying-party';
import { SimpleWebAuthnCeremony } from './simple-webauthn.ceremony';
import { SoftwareAuthenticator } from './test-helpers/software-authenticator';

const rp: PasskeyRelyingParty = { rpId: 'koda.example', origin: 'https://koda.example' };
const ceremony = new SimpleWebAuthnCeremony();
const user = { userId: 'u1', userName: 'a@b.c', excludeCredentialIds: [] as string[] };

async function register(auth: SoftwareAuthenticator, answer = {}) {
  const { options, challenge } = await ceremony.registrationOptions(rp, user);
  const response = auth.register(options, answer);
  return { response, challenge, result: await ceremony.verifyRegistration(rp, { response, challenge }) };
}

async function signInWith(auth: SoftwareAuthenticator, publicKey: string, answer = {}, requireVerification = true) {
  const { options, challenge } = await ceremony.signInOptions(rp, requireVerification);
  const response = auth.signIn(options, answer);
  return ceremony.verifySignIn(rp, { response, challenge, credentialId: auth.credentialId, publicKey, requireVerification });
}

describe('SimpleWebAuthnCeremony options', () => {
  it('AC-1: residentKey is required', async () => {
    const { options } = await ceremony.registrationOptions(rp, user);
    expect((options as any).authenticatorSelection.residentKey).toBe('required');
  });
  it('AC-2: registration userVerification is required', async () => {
    const { options } = await ceremony.registrationOptions(rp, user);
    expect((options as any).authenticatorSelection.userVerification).toBe('required');
  });
  it('AC-3: user.id is base64url of the UTF-8 bytes of the user id', async () => {
    const { options } = await ceremony.registrationOptions(rp, user);
    expect((options as any).user.id).toBe(Buffer.from('u1', 'utf8').toString('base64url'));
  });
  it('AC-4: excludeCredentials carry exactly the given ids', async () => {
    const { options } = await ceremony.registrationOptions(rp, { ...user, excludeCredentialIds: ['a1', 'b2'] });
    expect((options as any).excludeCredentials.map((c: { id: string }) => c.id)).toEqual(['a1', 'b2']);
  });
  it('AC-5: sign-in options name no credential', async () => {
    const { options } = await ceremony.signInOptions(rp, true);
    const allow = (options as any).allowCredentials;
    expect(allow === undefined || allow.length === 0).toBe(true);
  });
  it('AC-6: sign-in userVerification is required', async () => {
    const { options } = await ceremony.signInOptions(rp, true);
    expect((options as any).userVerification).toBe('required');
  });
  it('sign-in userVerification is preferred when verification is not required', async () => {
    const { options } = await ceremony.signInOptions(rp, false);
    expect((options as any).userVerification).toBe('preferred');
  });
});

describe('SimpleWebAuthnCeremony registration', () => {
  it('AC-7: a valid answer resolves to the credential id', async () => {
    const auth = new SoftwareAuthenticator(rp.origin);
    const { result } = await register(auth);
    expect(result?.credentialId).toBe(auth.credentialId);
    expect(result?.transports).toEqual(['internal']);
  });
  it('AC-9: no user verification gives null', async () => {
    const { result } = await register(new SoftwareAuthenticator(rp.origin), { userVerified: false });
    expect(result).toBeNull();
  });
  it('AC-10: another origin gives null', async () => {
    const { result } = await register(new SoftwareAuthenticator(rp.origin), { origin: 'https://evil.example' });
    expect(result).toBeNull();
  });
  it('AC-11: the malformed answer {} gives null', async () => {
    const { challenge } = await ceremony.registrationOptions(rp, user);
    expect(await ceremony.verifyRegistration(rp, { response: {}, challenge })).toBeNull();
  });
});

describe('SimpleWebAuthnCeremony sign-in', () => {
  async function registered() {
    const auth = new SoftwareAuthenticator(rp.origin);
    const { result } = await register(auth);
    if (result === null) throw new Error('registration did not verify');
    return { auth, publicKey: result.publicKey };
  }

  it('AC-8: reports the answer counter with the registered public key', async () => {
    const { auth, publicKey } = await registered();
    const result = await signInWith(auth, publicKey, { counter: 7 });
    expect(result).not.toBeNull();
    expect(result?.newCounter).toBe(7);
  });
  it('AC-12: no user verification gives null', async () => {
    const { auth, publicKey } = await registered();
    expect(await signInWith(auth, publicKey, { userVerified: false })).toBeNull();
  });
  it('no user verification is accepted when verification is not required', async () => {
    const { auth, publicKey } = await registered();
    expect(await signInWith(auth, publicKey, { userVerified: false, counter: 2 }, false)).toEqual({ newCounter: 2 });
  });
  it('another key gives null when verification is not required too', async () => {
    const { auth, publicKey } = await registered();
    expect(await signInWith(auth, publicKey, { otherKey: true }, false)).toBeNull();
  });
  it('AC-13: another key gives null', async () => {
    const { auth, publicKey } = await registered();
    expect(await signInWith(auth, publicKey, { otherKey: true })).toBeNull();
  });
  it('AC-14: another origin gives null', async () => {
    const { auth, publicKey } = await registered();
    expect(await signInWith(auth, publicKey, { origin: 'https://evil.example' })).toBeNull();
  });
  it('AC-15: counter 3 gives { newCounter: 3 }', async () => {
    const { auth, publicKey } = await registered();
    expect(await signInWith(auth, publicKey, { counter: 3 })).toEqual({ newCounter: 3 });
  });
});
