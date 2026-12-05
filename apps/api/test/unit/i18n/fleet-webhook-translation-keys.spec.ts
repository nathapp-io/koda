import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * US-005 (auto-review-trigger): the three answers the GitHub review webhook route can give before it
 * accepts a delivery are translated in both locales. The keys are `fleet.webhook` + the exception's
 * code — `404` (no webhook secret configured), `40000` (the signature is missing or wrong) and `-2`
 * (no `X-GitHub-Event` header) — because that is how the API builds a message key from an
 * `AppException` and its prefix.
 */
type Catalog = Record<string, Record<string, string>>;
const load = (lang: string): Catalog =>
  JSON.parse(readFileSync(join(__dirname, '../../../src/i18n', lang, 'fleet.json'), 'utf8')) as Catalog;

const CODES = ['404', '40000', '-2'];

describe('fleet webhook translation keys', () => {
  it.each(CODES)('US-005: fleet.webhook.%s is translated in en and zh', (code) => {
    expect(load('en').webhook?.[code]?.trim()).toBeTruthy();
    expect(load('zh').webhook?.[code]?.trim()).toBeTruthy();
  });

  /**
   * US-006: the GitLab route's own two refusals — a delivery that does not authenticate (`40000`, the
   * `AuthException` code) and the secret route's prerequisites (`-2`, the validation code).
   */
  const GITLAB_KEYS: Array<[string, string]> = [
    ['gitlabWebhook', '40000'],
    ['gitlabCredentialsRequired', '-2'],
    ['webhookUrlUnset', '-2'],
  ];

  it.each(GITLAB_KEYS)('US-006: fleet.%s.%s is translated in en and zh', (key, code) => {
    expect(load('en')[key]?.[code]?.trim()).toBeTruthy();
    expect(load('zh')[key]?.[code]?.trim()).toBeTruthy();
  });
});
