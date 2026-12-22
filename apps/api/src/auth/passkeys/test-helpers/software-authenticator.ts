import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/** Test-only: a P-256 authenticator that answers WebAuthn options in memory, encoded as a browser does. */

export interface AnswerOptions {
  /** Default true. */
  userVerified?: boolean;
  /** Default: the origin the authenticator was built with. */
  origin?: string;
  /** Sign-in only. Default 1. */
  counter?: number;
  /** Sign-in only. Default: the user handle given at registration (base64url). */
  userHandle?: string | null;
  /** Sign-in only: sign with a fresh key instead of this authenticator's. */
  otherKey?: boolean;
}

interface OptionsJson {
  challenge: string;
  rp?: { id?: string };
  rpId?: string;
  user?: { id: string };
}

const b64u = (b: Buffer | Uint8Array): string => Buffer.from(b).toString('base64url');

function cborHead(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
}
const cInt = (n: number): Buffer => (n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n));
const cBytes = (b: Buffer): Buffer => Buffer.concat([cborHead(2, b.length), b]);
const cText = (s: string): Buffer => Buffer.concat([cborHead(3, Buffer.byteLength(s)), Buffer.from(s)]);
const cMap = (entries: [Buffer, Buffer][]): Buffer =>
  Buffer.concat([cborHead(5, entries.length), ...entries.flat()]);

function newKey(): { privateKey: KeyObject; coseKey: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const coseKey = cMap([
    [cInt(1), cInt(2)],
    [cInt(3), cInt(-7)],
    [cInt(-1), cInt(1)],
    [cInt(-2), cBytes(Buffer.from(jwk.x as string, 'base64url'))],
    [cInt(-3), cBytes(Buffer.from(jwk.y as string, 'base64url'))],
  ]);
  return { privateKey, coseKey };
}

export class SoftwareAuthenticator {
  readonly credentialIdBytes = randomBytes(32);
  readonly credentialId = b64u(this.credentialIdBytes);
  private readonly key = newKey();
  private userHandle: string | null = null;

  constructor(private readonly origin: string) {}

  register(options: object, answer: AnswerOptions = {}): Record<string, unknown> {
    const o = options as OptionsJson;
    this.userHandle = o.user?.id ?? null;
    const rpId = o.rp?.id as string;
    const flags = 0x01 | 0x40 | (answer.userVerified === false ? 0 : 0x04);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(answer.counter ?? 0);
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.credentialIdBytes.length);
    const authData = Buffer.concat([
      sha256(rpId),
      Buffer.from([flags]),
      counter,
      Buffer.alloc(16),
      idLen,
      this.credentialIdBytes,
      this.key.coseKey,
    ]);
    const attestationObject = cMap([
      [cText('fmt'), cText('none')],
      [cText('attStmt'), cMap([])],
      [cText('authData'), cBytes(authData)],
    ]);
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: this.clientData('webauthn.create', o.challenge, answer.origin),
        attestationObject: b64u(attestationObject),
        transports: ['internal'],
      },
    };
  }

  signIn(options: object, answer: AnswerOptions = {}): Record<string, unknown> {
    const o = options as OptionsJson;
    const rpId = (o.rpId ?? o.rp?.id) as string;
    const flags = 0x01 | (answer.userVerified === false ? 0 : 0x04);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(answer.counter ?? 1);
    const authData = Buffer.concat([sha256(rpId), Buffer.from([flags]), counter]);
    const clientDataJSON = this.clientData('webauthn.get', o.challenge, answer.origin);
    const signedData = Buffer.concat([authData, sha256Bytes(Buffer.from(clientDataJSON, 'base64url'))]);
    const privateKey = answer.otherKey ? newKey().privateKey : this.key.privateKey;
    const signature = sign('sha256', signedData, privateKey);
    const userHandle = answer.userHandle === undefined ? this.userHandle : answer.userHandle;
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON,
        authenticatorData: b64u(authData),
        signature: b64u(signature),
        ...(userHandle === null ? {} : { userHandle }),
      },
    };
  }

  private clientData(type: string, challenge: string, origin?: string): string {
    return b64u(
      Buffer.from(
        JSON.stringify({ type, challenge, origin: origin ?? this.origin, crossOrigin: false }),
      ),
    );
  }
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}
function sha256Bytes(bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest();
}
