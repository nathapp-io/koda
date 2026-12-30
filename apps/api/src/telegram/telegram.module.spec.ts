import { Global, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from '../app.module';
import { GlobalStubsModule } from '../common/test-helpers/global-stubs.module';
import { FLEET_CFG, type IFleetConfig } from '../config/fleet.config';
import { ITelegramConfig, TELEGRAM_CFG } from '../config/telegram.config';
import { HomeService } from '../home/home.service';
import { TelegramCoreModule } from './telegram-core.module';
import { TelegramDigestBuilder } from './telegram-digest.builder';
import { TelegramDispatcher } from './telegram-dispatcher';
import { TelegramLinkPoller } from './telegram-link.poller';
import { TelegramSettingsController } from './telegram-settings.controller';
import { TelegramSettingsService } from './telegram-settings.service';
import { TelegramModule } from './telegram.module';

/**
 * The config the running app supplies through its global modules. The rest — the Prisma client, the
 * audit recorder, the permissions of `RequiresGuard` and the Telegram services of `TelegramCoreModule` —
 * comes from `GlobalStubsModule`, as in every other module spec. No database: the repositories are
 * only constructed, never called.
 */
@Global()
@Module({
  providers: [
    { provide: TELEGRAM_CFG, useValue: { botToken: null } as ITelegramConfig },
    { provide: FLEET_CFG, useValue: { sweepEnabled: false } as Pick<IFleetConfig, 'sweepEnabled'> },
  ],
  exports: [TELEGRAM_CFG, FLEET_CFG],
})
class TelegramConfigStubsModule {}

/** `AppModule`'s own imports, as its `@Module()` decorator recorded them (no application graph built). */
function appModuleImports(): unknown[] {
  return (Reflect.getMetadata('imports', AppModule) as unknown[] | undefined) ?? [];
}

describe('TelegramModule (operator-telegram DI wiring, no database)', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('wires the controller to the TelegramSettingsService TelegramCoreModule exports', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [GlobalStubsModule, TelegramConfigStubsModule, TelegramCoreModule, TelegramModule],
    }).compile();

    expect(moduleRef.get(TelegramSettingsController)).toBeInstanceOf(TelegramSettingsController);
    // One instance: the controller and the module that exports it share the service of the core module.
    expect(moduleRef.get(TelegramSettingsService)).toBeInstanceOf(TelegramSettingsService);
    expect(moduleRef.get(TelegramLinkPoller)).toBeInstanceOf(TelegramLinkPoller);
  });

  it('US-007: provides the dispatcher, with the preferences the NotificationsModule exports', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [GlobalStubsModule, TelegramConfigStubsModule, TelegramCoreModule, TelegramModule],
    }).compile();

    expect(moduleRef.get(TelegramDispatcher)).toBeInstanceOf(TelegramDispatcher);
  });

  it('US-009: provides the digest builder with the HomeService of HomeModule', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [GlobalStubsModule, TelegramConfigStubsModule, TelegramCoreModule, TelegramModule],
    }).compile();

    expect(moduleRef.get(TelegramDigestBuilder)).toBeInstanceOf(TelegramDigestBuilder);
    expect(moduleRef.get(HomeService)).toBeInstanceOf(HomeService);
  });

  it('is imported by AppModule', () => {
    expect(appModuleImports()).toContain(TelegramModule);
  });
});
