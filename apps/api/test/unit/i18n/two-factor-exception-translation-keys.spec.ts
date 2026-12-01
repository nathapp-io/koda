/**
 * account-2fa US-001 — the two-factor exception messages exist in both locales.
 *
 * The library's `TwoFactorRequiredException` (40005) and `TwoFactorInvalidException` (40006) are HTTP 403
 * with no i18n prefix, so the filter resolves their text by code from `exception.json`. A missing code
 * would answer a bare "Unknown error" to every guarded route.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

type Codes = Record<string, string>;
const load = (lang: string): Codes =>
  JSON.parse(readFileSync(join(__dirname, '../../../src/i18n', lang, 'exception.json'), 'utf8')) as Codes;

const MESSAGES: Array<[string, string, string]> = [
  ['40005', 'Enter your two-factor code', '请输入两步验证码'],
  ['40006', 'The two-factor code is incorrect', '两步验证码不正确'],
];

describe('two-factor exception translation keys', () => {
  const en = load('en');
  const zh = load('zh');

  it.each(MESSAGES)('exception.%s is translated in en and zh', (code, enText, zhText) => {
    expect(en[code]).toBe(enText);
    expect(zh[code]).toBe(zhText);
  });
});
