import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * US-005: the refusal of a switch on an id that is no check is translated in both locales. The key
 * is `fleet.operator` and, like every other `NotFoundAppException` message in this module, it lives
 * one code deeper (`404`).
 */
type Catalog = Record<string, Record<string, string>>;
const load = (lang: string): Catalog => JSON.parse(readFileSync(join(__dirname, '../../../src/i18n', lang, 'fleet.json'), 'utf8')) as Catalog;

describe('fleet operator translation keys', () => {
  it.each(['en', 'zh'])('US-005: the operator check refusal is translated in %s', (lang) => {
    expect(load(lang)['operator']?.['404']?.trim()).toBeTruthy();
  });
});
