import { Global, Module } from '@nestjs/common';
import { I18nCoreModule } from '@nathapp/nestjs-common';
import { join } from 'node:path';

/**
 * US-006: the app's single i18n instance, global.
 *
 * A webhook carries no request language, so the comment-command replies are rendered by a background
 * writer that never sees one — it asks for `en` explicitly. That writer lives in a feature module, and a
 * feature module can only inject `I18nWrapper` when the module that provides it is global: importing
 * `I18nCoreModule.forRoot` again there would load a second copy of every translation instead.
 *
 * So `AppModule` imports this module rather than `I18nCoreModule` itself, and there is exactly one loader
 * (the resources are `src/i18n`, which `nest-cli.json` copies to `dist/i18n`).
 */
@Global()
@Module({
  imports: [
    I18nCoreModule.forRoot({
      fallbackLanguage: 'en',
      loaderOptions: {
        path: join(__dirname, '../i18n'),
        watch: false,
      },
    }),
  ],
  exports: [I18nCoreModule],
})
export class KodaI18nModule {}
