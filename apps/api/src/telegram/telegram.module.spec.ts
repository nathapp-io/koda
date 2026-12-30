import { Global, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { AppModule } from '../app.module';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { FLEET_CFG, type IFleetConfig } from '../config/fleet.config';
import { ITelegramConfig, TELEGRAM_CFG } from '../config/telegram.config';
import { PermissionService } from '../permissions/permission.service';
import { TelegramCoreModule } from './telegram-core.module';
import { TelegramLinkPoller } from './telegram-link.poller';
import { TelegramSettingsController } from './telegram-settings.controller';
import { TelegramSettingsService } from './telegram-settings.service';
import { TelegramModule } from './telegram.module';

/**
 * The collaborators the running app supplies through its global modules: the config bridge, the Prisma
 * client, the audit recorder and the permissions of `RequiresGuard`. No database: the repositories are
 * only constructed, never called.
 */
@Global()
@Module({
  providers: [
    { provide: TELEGRAM_CFG, useValue: { botToken: null } as ITelegramConfig },
    { provide: FLEET_CFG, useValue: { sweepEnabled: false } as Pick<IFleetConfig, 'sweepEnabled'> },
    { provide: PrismaService, useValue: { client: {} } },
    { provide: AuditRecorder, useValue: { audited: vi.fn(), record: vi.fn(), isInTransaction: vi.fn(() => true) } },
    { provide: PermissionService, useValue: { can: vi.fn(), effectiveKeys: vi.fn(() => []) } },
  ],
  exports: [TELEGRAM_CFG, FLEET_CFG, PrismaService, AuditRecorder, PermissionService],
})
class TelegramModuleStubsModule {}

/** `AppModule`'s own imports, as its `@Module()` decorator recorded them (no application graph built). */
function appModuleImports(): unknown[] {
  return (Reflect.getMetadata('imports', AppModule) as unknown[] | undefined) ?? [];
}

describe('TelegramModule (operator-telegram US-003 DI wiring, no database)', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('wires the controller to the TelegramSettingsService TelegramCoreModule exports', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [TelegramModuleStubsModule, TelegramCoreModule, TelegramModule],
    }).compile();

    expect(moduleRef.get(TelegramSettingsController)).toBeInstanceOf(TelegramSettingsController);
    // One instance: the controller and the module that exports it share the service of the core module.
    expect(moduleRef.get(TelegramSettingsService)).toBeInstanceOf(TelegramSettingsService);
    expect(moduleRef.get(TelegramLinkPoller)).toBeInstanceOf(TelegramLinkPoller);
  });

  it('is imported by AppModule', () => {
    expect(appModuleImports()).toContain(TelegramModule);
  });
});
