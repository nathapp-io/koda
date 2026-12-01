import { createHash, randomBytes } from 'node:crypto';

/** How many single-use codes one enrollment prints. */
const CODE_COUNT = 10;
/** Characters per code, half before and half after the printed separator. */
const CODE_GROUP_LENGTH = 5;
/** RFC 4648 base32: the alphabet `OtpLibTwoFactorAuthProvider.generateSecret` draws from too. */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const CODE_LENGTH = CODE_GROUP_LENGTH * 2;
/**
 * One byte per character: 256 is not a multiple of 32 only in theory — 32 divides 256 exactly, so a
 * byte maps onto the 32-symbol alphabet without modulo bias and no rejection sampling is needed.
 */
const ALPHABET_LENGTH = BASE32_ALPHABET.length;

/**
 * account-2fa US-002 — the recovery codes a user prints once and presents instead of a TOTP code.
 *
 * The plaintext exists only in the response that generated it: a stored row keeps
 * `hashRecoveryCode(code)` and nothing else (US-003 stores them, US-004 consumes them). The helpers are
 * pure and shared by both stories, so a code typed at sign-in normalizes exactly as the one stored.
 */

/** A recovery code in the form the user reads: five characters, a dash, five characters. */
function formatCode(raw: string): string {
  return `${raw.slice(0, CODE_GROUP_LENGTH)}-${raw.slice(CODE_GROUP_LENGTH)}`;
}

/** One code's characters, drawn from `randomBytes` over the base32 alphabet. */
function randomCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let code = '';
  for (const byte of bytes) code += BASE32_ALPHABET[byte % ALPHABET_LENGTH];
  return code;
}

/**
 * Ten distinct `XXXXX-XXXXX` codes. Distinctness is enforced here rather than assumed: a collision in
 * the printed set would make one printed code unusable, and the redraw costs one random draw.
 */
export function generateRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < CODE_COUNT) codes.add(formatCode(randomCode()));
  return [...codes];
}

/**
 * The canonical form of a code: upper-cased, with spaces and dashes removed. A code typed as
 * `abcde fghij`, `abcde-fghij` or `ABCDE-FGHIJ` therefore hashes to the same value.
 */
export function normalizeRecoveryCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '');
}

/** The stored form of a code: sha256 hex of its normalized value. */
export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
}
