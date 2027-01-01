import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Operator release watch (US-004): every text the environment routes answer lives under
 * `fleet.environment` in both locales. The `-2` keys are the 400s: the reason-carrying refusals of
 * the outbound guard and the two field rules the body pipe applies.
 */
type Catalog = Record<string, Record<string, string>>;
const load = (lang: string): Catalog =>
  JSON.parse(readFileSync(join(__dirname, '../../../src/i18n', lang, 'fleet.json'), 'utf8')) as Catalog;

const CODES = ['-2', '404', '409', '422'] as const;
const FIELD_RULES = ['url', 'versionField'] as const;

describe('fleet environment translation keys', () => {
  it.each(CODES)('US-004: fleet.environment.%s is translated in en and zh', (code) => {
    expect(load('en')['environment']?.[code]?.trim()).toBeTruthy();
    expect(load('zh')['environment']?.[code]?.trim()).toBeTruthy();
  });

  it.each(FIELD_RULES)('US-004: fleet.environment.%s is translated in en and zh', (rule) => {
    expect(load('en')['environment']?.[rule]?.trim()).toBeTruthy();
    expect(load('zh')['environment']?.[rule]?.trim()).toBeTruthy();
  });

  it('US-004: the reason-carrying texts keep the {reason} placeholder in both locales', () => {
    for (const lang of ['en', 'zh']) {
      for (const code of ['-2', '422']) {
        expect(load(lang)['environment']?.[code], `${lang}.${code}`).toContain('{reason}');
      }
    }
  });
});
