import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { RequiresGuard } from '../permissions/requires.guard';
import { HealthController } from './health.controller';
import { HealthModule } from './health.module';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

/** Boots the real module over a stubbed Prisma client, so the wiring to the core check is covered too. */
async function boot(queryRaw: () => Promise<unknown>) {
  const prisma = { isConnected: true, client: { $queryRaw: vi.fn(queryRaw) } };

  @Global()
  @Module({ providers: [{ provide: PrismaService, useValue: prisma }], exports: [PrismaService] })
  class PrismaStubModule {}

  const moduleRef = await Test.createTestingModule({ imports: [PrismaStubModule, HealthModule] })
    .overrideGuard(RequiresGuard).useValue({ canActivate: () => true })
    .compile();
  return { controller: moduleRef.get(HealthController), queryRaw: prisma.client.$queryRaw, close: () => moduleRef.close() };
}

describe('HealthController', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('readiness asks the database and answers ok', async () => {
    const { controller, queryRaw, close } = await boot(async () => [{ '?column?': 1 }]);
    const result = await controller.check();
    expect(result).toEqual({ status: 'ok', timestamp: expect.stringMatching(ISO) });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    await close();
  });

  it('readiness answers 503 without the database error text', async () => {
    const { controller, close } = await boot(async () => { throw new Error('connect ECONNREFUSED db.internal:5432'); });
    const error = await controller.check().catch((e: unknown) => e) as unknown as { getStatus(): number; getResponse(): unknown };
    expect(error.getStatus()).toBe(503);
    expect(JSON.stringify(error.getResponse())).not.toMatch(/ECONNREFUSED|db\.internal/);
    await close();
  });

  it('readiness answers 503 within the 3 s container probe when the database hangs', async () => {
    const { controller, close } = await boot(() => new Promise(() => undefined));
    vi.useFakeTimers();
    const outcome = controller.check().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_500);
    expect((await outcome as { getStatus(): number }).getStatus()).toBe(503);
    vi.useRealTimers();
    await close();
  });

  it('liveness never asks the database', async () => {
    const { controller, queryRaw, close } = await boot(async () => { throw new Error('down'); });
    expect(controller.live()).toEqual({ status: 'ok', timestamp: expect.stringMatching(ISO) });
    expect(queryRaw).not.toHaveBeenCalled();
    await close();
  });
});
