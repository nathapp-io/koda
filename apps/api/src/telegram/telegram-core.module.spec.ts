import { Global, Inject, Injectable, Module, type DynamicModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { AppModule } from '../app.module';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { AppConfigModule } from '../config/app-config.module';
import { ConfigBridgeModule } from '../config/config-bridge.module';
import { ITelegramConfig, TELEGRAM_CFG } from '../config/telegram.config';
import {
  TELEGRAM_DELIVERY_REPOSITORY,
  TELEGRAM_LINK_REPOSITORY,
} from './domain/telegram.domain';
import { PrismaTelegramDeliveryRepository } from './prisma-telegram-delivery.repository';
import { PrismaTelegramLinkRepository } from './prisma-telegram-link.repository';
import { TelegramClient } from './telegram-client';
import { TelegramConnections } from './telegram-connections';
import { TelegramCoreModule } from './telegram-core.module';
import { TelegramDeliveryService } from './telegram-delivery.service';
import { TelegramDigestScheduler } from './telegram-digest.scheduler';

/** `TELEGRAM_CFG` as the global `ConfigBridgeModule` provides it in the running app: Telegram off. */
@Global()
@Module({
  providers: [{ provide: TELEGRAM_CFG, useValue: { botToken: null } as ITelegramConfig }],
  exports: [TELEGRAM_CFG],
})
class TelegramConfigStubModule {}

/**
 * US-002: the app's global `PrismaModule` supplies this; the stores' collaborators without a database.
 * US-003: the settings service records its audit entries through `AuditRecorder`, from the global
 * `AuditLogModule` in the running app. US-008: the digest scheduler opens a transaction per link.
 */
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: { client: {} } },
    { provide: AuditRecorder, useValue: { audited: vi.fn(), record: vi.fn(), isInTransaction: vi.fn(() => true) } },
    {
      provide: TRANSACTION_MANAGER,
      useValue: { run: vi.fn((fn: () => Promise<unknown>) => fn()), getClient: vi.fn(), isInTransaction: vi.fn(() => false) },
    },
  ],
  exports: [PrismaService, AuditRecorder, TRANSACTION_MANAGER],
})
class TelegramStoresStubModule {}

/** A module that never imports TelegramCoreModule: it can only reach the client while the module is global. */
@Injectable()
class TelegramConsumer {
  constructor(@Inject(TelegramClient) readonly client: TelegramClient) {}
}

@Module({ providers: [TelegramConsumer], exports: [TelegramConsumer] })
class TelegramConsumerModule {}

/** US-005: the same for `TelegramConnections`, which the notification preferences inject. */
@Injectable()
class TelegramConnectionsConsumer {
  constructor(readonly connections: TelegramConnections) {}
}

@Module({ providers: [TelegramConnectionsConsumer], exports: [TelegramConnectionsConsumer] })
class TelegramConnectionsConsumerModule {}

/** US-006: the same for `TelegramDeliveryService`, which the notification writer injects. */
@Injectable()
class TelegramDeliveryConsumer {
  constructor(readonly deliveries: TelegramDeliveryService) {}
}

@Module({ providers: [TelegramDeliveryConsumer], exports: [TelegramDeliveryConsumer] })
class TelegramDeliveryConsumerModule {}

/** `AppModule`'s own imports, as its `@Module()` decorator recorded them (no application graph built). */
function appModuleImports(): unknown[] {
  return (Reflect.getMetadata('imports', AppModule) as unknown[] | undefined) ?? [];
}

/**
 * The config registration `AppModule` imports. `ConfigModule.forRoot` is async in @nestjs/config 12, so
 * the entry AppModule holds is a promise Nest resolves; resolve that very entry, as `app-config.module.spec.ts` does.
 */
async function appModuleConfigRegistration(): Promise<DynamicModule> {
  const registration = appModuleImports().find((entry) => entry === AppConfigModule);
  if (registration === undefined) throw new Error('AppModule does not import the app config registration');
  return (await registration) as DynamicModule;
}

describe('TelegramCoreModule (operator-telegram US-001 DI wiring, no database)', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
    vi.unstubAllEnvs();
  });

  it('provides the TelegramClient', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [TelegramConfigStubModule, TelegramStoresStubModule, TelegramCoreModule, TelegramConsumerModule],
    }).compile();

    expect(moduleRef.get(TelegramClient)).toBeInstanceOf(TelegramClient);
  });

  it('is global: a module that does not import it still injects the client', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [TelegramConfigStubModule, TelegramStoresStubModule, TelegramCoreModule, TelegramConsumerModule],
    }).compile();

    expect(moduleRef.get(TelegramConsumer).client).toBeInstanceOf(TelegramClient);
  });

  it('is imported by AppModule', () => {
    expect(appModuleImports()).toContain(TelegramCoreModule);
  });

  it('resolves the client from the app config registration through ConfigBridgeModule', async () => {
    // The question a database-free spec can answer for the running app: telegramConfig's namespace reaches
    // the TELEGRAM_CFG token the client injects.
    vi.stubEnv('TELEGRAM_BOT_TOKEN', '');
    moduleRef = await Test.createTestingModule({
      imports: [await appModuleConfigRegistration(), ConfigBridgeModule, TelegramStoresStubModule, TelegramCoreModule],
    }).compile();

    expect(moduleRef.get(ConfigModule)).toBeInstanceOf(ConfigModule);
    const client = moduleRef.get(TelegramClient);
    expect(client).toBeInstanceOf(TelegramClient);
    expect(client.configured).toBe(false);
  });
});

describe('TelegramCoreModule stores (operator-telegram US-002 DI wiring, no database)', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('provides both stores behind their private tokens', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [TelegramConfigStubModule, TelegramStoresStubModule, TelegramCoreModule],
    }).compile();

    expect(moduleRef.get(TELEGRAM_LINK_REPOSITORY)).toBeInstanceOf(PrismaTelegramLinkRepository);
    expect(moduleRef.get(TELEGRAM_DELIVERY_REPOSITORY)).toBeInstanceOf(PrismaTelegramDeliveryRepository);
  });

  it('US-005: provides and exports TelegramConnections, the public read of who has a chat', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [TelegramConfigStubModule, TelegramStoresStubModule, TelegramCoreModule, TelegramConnectionsConsumerModule],
    }).compile();

    expect(moduleRef.get(TelegramConnections)).toBeInstanceOf(TelegramConnections);
    expect(moduleRef.get(TelegramConnectionsConsumer).connections).toBeInstanceOf(TelegramConnections);
  });

  it('exports no repository token: a store is reachable only inside the module that owns it', () => {
    const exported = (Reflect.getMetadata('exports', TelegramCoreModule) as unknown[] | undefined) ?? [];

    expect(exported).not.toContain(TELEGRAM_LINK_REPOSITORY);
    expect(exported).not.toContain(TELEGRAM_DELIVERY_REPOSITORY);
    expect(exported).not.toContain(PrismaTelegramLinkRepository);
    expect(exported).not.toContain(PrismaTelegramDeliveryRepository);
  });

  it('US-008: provides and exports TelegramDigestScheduler, the due digests the dispatcher schedules', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [TelegramConfigStubModule, TelegramStoresStubModule, TelegramCoreModule],
    }).compile();

    expect(moduleRef.get(TelegramDigestScheduler)).toBeInstanceOf(TelegramDigestScheduler);
    const exported = (Reflect.getMetadata('exports', TelegramCoreModule) as unknown[] | undefined) ?? [];
    expect(exported).toContain(TelegramDigestScheduler);
  });

  it('US-006: provides and exports TelegramDeliveryService, the public face of the deliveries', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [TelegramConfigStubModule, TelegramStoresStubModule, TelegramCoreModule, TelegramDeliveryConsumerModule],
    }).compile();

    expect(moduleRef.get(TelegramDeliveryService)).toBeInstanceOf(TelegramDeliveryService);
    expect(moduleRef.get(TelegramDeliveryConsumer).deliveries).toBeInstanceOf(TelegramDeliveryService);
    const exported = (Reflect.getMetadata('exports', TelegramCoreModule) as unknown[] | undefined) ?? [];
    expect(exported).toContain(TelegramDeliveryService);
  });
});
