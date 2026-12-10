/**
 * US-006 — the comment-command refusal replies.
 *
 * `PrCommandService.process` renders a refusal from `fleet.prCommands.reply.<outcome>` and posts it on the
 * PR/MR, always in `en` (a webhook has no request language). The keys carry the command as `{command}`, and
 * the outcome keys are the ledger's own (`refused:not_enabled`, …), so the colon is part of the key.
 *
 * The spec drives the real nestjs-i18n runtime wired exactly as `AppModule` wires it, against the real
 * `src/i18n/{en,zh}` resources: a missing or misspelled key answers the key itself, which neither starts
 * with `koda:` nor renders the command, so the assertions below fail.
 */
import { TestingModule, Test } from '@nestjs/testing';
import { I18nCoreModule, I18nWrapper } from '@nathapp/nestjs-common';
import { join } from 'node:path';

/** apps/api/src/i18n — the directory the app's i18n loader reads. */
const I18N_RESOURCES_PATH = join(__dirname, '../../../src/i18n');

/** The outcomes US-006 answers with a reply. US-018 adds the dispatch-specific ones beside them. */
const REPLY_KEYS = [
  'fleet.prCommands.reply.refused:not_enabled',
  'fleet.prCommands.reply.refused:not_open',
  'fleet.prCommands.reply.refused:fork',
  'fleet.prCommands.reply.refused:busy',
];

describe('US-006: comment-command reply translation keys', () => {
  let moduleRef: TestingModule;
  let i18n: I18nWrapper;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        I18nCoreModule.forRoot({
          fallbackLanguage: 'en',
          loaderOptions: { path: I18N_RESOURCES_PATH, watch: false },
        }),
      ],
    }).compile();

    i18n = moduleRef.get(I18nWrapper);
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it.each(REPLY_KEYS)('%s renders its own English sentence, named after the command', (key) => {
    const translated = i18n.translate(key, { lang: 'en', args: { command: 'review' } });

    expect(translated).not.toBe(key);
    expect(translated.startsWith('koda:')).toBe(true);
    expect(translated).toContain('review');
  });

  it.each(REPLY_KEYS)('%s exists in zh too', (key) => {
    const translated = i18n.translate(key, { lang: 'zh', args: { command: 'review' } });

    expect(translated).not.toBe(key);
    expect(translated.startsWith('koda:')).toBe(true);
    expect(translated).toContain('review');
  });

  it.each(REPLY_KEYS)('%s keeps its `koda:` loop guard so it can never parse as a command', (key) => {
    const translated = i18n.translate(key, { lang: 'en', args: { command: 'fix' } });

    // `parsePrCommand` only matches `/koda review` and `/koda fix` on the first line; the reply names the
    // command without a leading slash, so this is the loop guard the spec relies on (koda's own replies).
    expect(translated.startsWith('/koda')).toBe(false);
  });
});
