import { createHmac } from 'node:crypto';
import { safeEqualSecret, verifyHubSignature } from './review-webhook-signature';

/**
 * US-005: the two comparisons the GitHub review webhook route makes before it does anything.
 *
 * The route authenticates a delivery with the App's webhook secret, so the comparison has to be
 * constant-time in the bytes it compares and has to answer `false` — never throw — for every shape a
 * sender can put in the header: a different length, a missing header, another scheme.
 */
const SECRET = 'github-app-webhook-secret-0123456789';

/** The header GitHub sends: `sha256=` over the HMAC-SHA256 of the exact bytes it signed. */
const hubSignature = (body: string, secret: string = SECRET): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('safeEqualSecret', () => {
  it('AC-13: answers false for secrets of different lengths', () => {
    expect(safeEqualSecret('abcdef', 'abc')).toBe(false);
  });

  it('answers true only for the very same secret', () => {
    expect(safeEqualSecret(SECRET, SECRET)).toBe(true);
    expect(safeEqualSecret(SECRET, `${SECRET}x`)).toBe(false);
    expect(safeEqualSecret(SECRET, SECRET.replace(/.$/, (last) => (last === 'a' ? 'b' : 'a')))).toBe(false);
    expect(safeEqualSecret('', '')).toBe(true);
    expect(safeEqualSecret('', 'a')).toBe(false);
  });
});

describe('verifyHubSignature', () => {
  const body = '{"action":"opened"}';

  it('accepts the sha256 HMAC of the signed bytes', () => {
    expect(verifyHubSignature(body, hubSignature(body), SECRET)).toBe(true);
  });

  it('rejects a signature computed over other bytes, or with another secret', () => {
    expect(verifyHubSignature(`${body} `, hubSignature(body), SECRET)).toBe(false);
    expect(verifyHubSignature(body, hubSignature(body, 'another-secret'), SECRET)).toBe(false);
  });

  it('rejects an absent header and a header of the wrong shape', () => {
    expect(verifyHubSignature(body, undefined, SECRET)).toBe(false);
    expect(verifyHubSignature(body, '', SECRET)).toBe(false);
    // The sha1 scheme GitHub used first, and a bare digest without its prefix, are both refused.
    expect(verifyHubSignature(body, `sha1=${createHmac('sha1', SECRET).update(body).digest('hex')}`, SECRET)).toBe(false);
    expect(verifyHubSignature(body, createHmac('sha256', SECRET).update(body).digest('hex'), SECRET)).toBe(false);
    expect(verifyHubSignature(body, 'sha256=', SECRET)).toBe(false);
  });

  it('verifies the bytes when they are given as bytes', () => {
    const bytes = Buffer.from([0x7b, 0xff, 0x7d]);
    const signature = `sha256=${createHmac('sha256', SECRET).update(bytes).digest('hex')}`;

    expect(verifyHubSignature(bytes, signature, SECRET)).toBe(true);
    expect(verifyHubSignature(bytes.toString('utf8'), signature, SECRET)).toBe(false);
  });
});
