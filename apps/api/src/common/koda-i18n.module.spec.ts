import { Injectable, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { I18nWrapper } from '@nathapp/nestjs-common';
import { AppModule } from '../app.module';
import { KodaI18nModule } from './koda-i18n.module';

/** A module that imports nothing and injects the wrapper: it can only resolve if the i18n module is global. */
@Injectable()
class Consumer {
  constructor(readonly i18n: I18nWrapper) {}
}

@Module({ providers: [Consumer] })
class ConsumerModule {}

/**
 * US-006: the app's one i18n instance, global.
 *
 * A webhook has no request language, so the comment-command replies are rendered by a background writer
 * that never sees a request. That writer is a feature provider, which can only inject `I18nWrapper` if the
 * module that provides it is global — `I18nCoreModule` on its own is not, and importing it again into a
 * feature module would load a second copy of every translation.
 */
describe('KodaI18nModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('AC-1: a module that imports nothing resolves I18nWrapper, so the registration is global', async () => {
    module = await Test.createTestingModule({ imports: [KodaI18nModule, ConsumerModule] }).compile();

    expect(module.get(Consumer).i18n).toBeInstanceOf(I18nWrapper);
  });

  it('AC-2: it loads the app resources under src/i18n', async () => {
    module = await Test.createTestingModule({ imports: [KodaI18nModule] }).compile();

    const i18n = module.get(I18nWrapper);

    // The real file, not the key: a missing resource answers the key itself.
    expect(i18n.translate('fleet.repos.404', { lang: 'en' })).toBe('Fleet repository not found');
  });

  it('AC-3: AppModule imports it, so the running app has exactly one i18n instance', () => {
    const imports = Reflect.getMetadata('imports', AppModule) as unknown[] | undefined;

    expect(imports).toContain(KodaI18nModule);
  });
});
