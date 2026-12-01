import { createHash } from 'node:crypto';
import { generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode } from './recovery-codes';

/**
 * account-2fa US-002 — the recovery-code helpers are pure, so they are pinned here: the format a user
 * reads off the screen, and the hash a stored row is matched by.
 *
 * `normalizeRecoveryCode` is what makes a code typed as `abcde fghij`, `abcde-fghij` or `ABCDE-FGHIJ`
 * the same stored value, and `hashRecoveryCode` is the sha256 hex of exactly that normal form.
 */
describe('recovery codes', () => {
  it('AC-13: generateRecoveryCodes returns 10 distinct XXXXX-XXXXX base32 codes', () => {
    const codes = generateRecoveryCodes();

    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    }
  });

  it('AC-14: hashRecoveryCode normalizes case and separators before hashing', () => {
    expect(hashRecoveryCode('abcde-fghij')).toBe(hashRecoveryCode('ABCDEFGHIJ'));
  });

  it('AC-14: hashRecoveryCode is the sha256 hex of the normalized code', () => {
    expect(hashRecoveryCode('abcde-fghij')).toBe(createHash('sha256').update('ABCDEFGHIJ').digest('hex'));
  });

  it('normalizeRecoveryCode upper-cases and removes spaces and dashes', () => {
    expect(normalizeRecoveryCode(' abcd-ef gh')).toBe('ABCDEFGH');
  });

  it('draws a different set of codes on each call', () => {
    expect(generateRecoveryCodes()).not.toEqual(generateRecoveryCodes());
  });
});
