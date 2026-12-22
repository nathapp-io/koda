import { canRunDbTests } from '../../helpers/test-environment';
/**
 * record() -> OutboxRelay -> FanOutPublisher -> handler, on real Postgres.
 * Run: cd apps/api && bun run test:db:up && bun run test:integration -- outbox-relay
 */
import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaModule, PrismaService } from '@nathapp/nestjs-prisma';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { OutboxRelay, OutboxService as NathappOutboxService } from '@nathapp/nestjs-outbox';
import { outboxConfig } from '../../../src/config/outbox.config';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { OutboxAdminService } from '../../../src/outbox/outbox-admin.service';
import { mockAuditRecorder } from '../../../src/common/test-helpers/global-stubs.module';
import { OutboxModule } from '../../../src/outbox/outbox.module';
import { PrismaOutboxRepository } from '../../../src/outbox/prisma-outbox.repository';
import { resetDb } from '../../helpers/reset-db';
import { createPgAdapter } from '../../../src/prisma/pg-adapter';

/** AppModule provides the recorder through the @Global AuditLogModule; this compile does not. */
@Global()
@Module({ providers: [{ provide: AuditRecorder, useValue: mockAuditRecorder }], exports: [AuditRecorder] })
class FakeAuditModule {}

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const DATABASE_URL = process.env.DATABASE_URL;

describeIntegration('outbox relay end to end', () => {
  let module: TestingModule;
  let prisma: PrismaService<PrismaClient>;
  let txManager: ITransactionManager;
  let outbox: NathappOutboxService;
  let relay: OutboxRelay;
  let publisher: FanOutPublisher;
  let projectId: string;

  beforeAll(async () => {
    await resetDb();
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [outboxConfig] }),
        PrismaModule.forRoot({ client: PrismaClient, transaction: true, clientOptions: { adapter: createPgAdapter(DATABASE_URL) } }),
        FakeAuditModule,
        OutboxModule,
      ],
    }).compile();
    prisma = module.get(PrismaService);
    await prisma.onModuleInit();
    txManager = module.get(TRANSACTION_MANAGER);
    outbox = module.get(NathappOutboxService);
    relay = module.get(OutboxRelay);
    publisher = module.get(FanOutPublisher);
    projectId = (await prisma.client.project.create({ data: { name: 'Relay', slug: 'relay', key: 'RLY' } })).id;
  });

  afterAll(async () => {
    await prisma?.onModuleDestroy();
    await module?.close();
  });

  it('delivers a committed record to its handler and marks it published', async () => {
    const handler = vi.fn();
    publisher.register('relay_ok', handler);

    const record = await txManager.run(() =>
      outbox.record({ type: 'relay_ok', payload: { hello: 'world' }, metadata: { projectId, eventId: 'ok-1' } }),
    );
    await relay.dispatchPendingBatch();

    expect(handler).toHaveBeenCalledWith({ hello: 'world' });
    const row = await prisma.client.outboxEvent.findUniqueOrThrow({ where: { id: record.id } });
    expect(row).toMatchObject({ status: 'published', owner: null, lastError: null });
    expect(row.publishedAt).not.toBeNull();
  });

  it('schedules a retry with backoff and records lastError when a handler fails', async () => {
    publisher.register('relay_fail', () => {
      throw new Error('downstream unavailable');
    });

    // computeBackoff jitters the delay to [0.5, 1.5) x base; pin the low end so the bound is deterministic.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const before = Date.now();
    const record = await outbox.record({ type: 'relay_fail', payload: {}, metadata: { projectId, eventId: 'fail-1' } });
    await relay.dispatchPendingBatch();
    random.mockRestore();

    const row = await prisma.client.outboxEvent.findUniqueOrThrow({ where: { id: record.id } });
    expect(row).toMatchObject({ status: 'pending', attempts: 1, owner: null });
    expect(row.lastError).toContain('downstream unavailable');
    // backoffBaseMs 2000 for the first retry, jittered down to at most half of it
    expect(row.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + 1000);

    // Not due yet: a second cycle leaves it alone.
    await relay.dispatchPendingBatch();
    const again = await prisma.client.outboxEvent.findUniqueOrThrow({ where: { id: record.id } });
    expect(again.attempts).toBe(1);
  });

  it('moves the record to dead after maxAttempts', async () => {
    publisher.register('relay_dead', () => {
      throw new Error('always fails');
    });
    const record = await outbox.record({ type: 'relay_dead', payload: {}, metadata: { projectId, eventId: 'dead-1' } });

    for (let attempt = 0; attempt < 8; attempt += 1) {
      await prisma.client.outboxEvent.update({ where: { id: record.id }, data: { nextAttemptAt: new Date(0) } });
      await relay.dispatchPendingBatch();
    }

    const row = await prisma.client.outboxEvent.findUniqueOrThrow({ where: { id: record.id } });
    expect(row).toMatchObject({ status: 'dead', attempts: 8 });
  });

  it('marks an event dead without publishing once crashed attempts have used up maxAttempts', async () => {
    const handler = vi.fn();
    publisher.register('relay_crash', handler);
    const crashed = { status: 'processing', owner: 'crashed-relay', leaseUntil: new Date(0), nextAttemptAt: new Date(0) };
    const last = await outbox.record({ type: 'relay_crash', payload: { n: 'last' }, metadata: { projectId, eventId: 'crash-last' } });
    const spent = await outbox.record({ type: 'relay_crash', payload: { n: 'spent' }, metadata: { projectId, eventId: 'crash-spent' } });
    await prisma.client.outboxEvent.update({ where: { id: last.id }, data: { ...crashed, attempts: 7 } });
    await prisma.client.outboxEvent.update({ where: { id: spent.id }, data: { ...crashed, attempts: 8 } });

    await relay.dispatchPendingBatch();

    expect(handler.mock.calls).toEqual([[{ n: 'last' }]]);
    const statusOf = async (id: string) => (await prisma.client.outboxEvent.findUniqueOrThrow({ where: { id } })).status;
    expect(await statusOf(last.id)).toBe('published');
    expect(await statusOf(spent.id)).toBe('dead');
  });

  it('admin retry resets a dead event so the relay delivers it again', async () => {
    const admin = new OutboxAdminService(module.get(PrismaOutboxRepository), mockAuditRecorder);
    const handler = vi.fn();
    publisher.register('relay_revive', handler);
    const record = await outbox.record({ type: 'relay_revive', payload: {}, metadata: { projectId, eventId: 'revive-1' } });
    await prisma.client.outboxEvent.update({ where: { id: record.id }, data: { status: 'dead', attempts: 8, lastError: 'old' } });

    await admin.retry(record.id);
    await relay.dispatchPendingBatch();

    expect(handler).toHaveBeenCalledTimes(1);
    const row = await prisma.client.outboxEvent.findUniqueOrThrow({ where: { id: record.id } });
    expect(row).toMatchObject({ status: 'published', attempts: 1, lastError: null });
  });
});
