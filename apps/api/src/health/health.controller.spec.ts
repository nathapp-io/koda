import { Global, Module } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { HealthExecutorService } from '@nathapp/nestjs-health';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { of } from 'rxjs';
import { RequiresGuard } from '../permissions/requires.guard';
import { HealthController } from './health.controller';
import { HealthModule } from './health.module';

const API_VERSION = (JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { version: string }).version;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

let moduleRef: TestingModule | undefined;

/** Boots the real module over a stubbed Prisma client, so the wiring to the core check is covered too. */
async function boot(queryRaw: () => Promise<unknown>) {
  const prisma = { isConnected: true, client: { $queryRaw: vi.fn(queryRaw) } };

  @Global()
  @Module({ providers: [{ provide: PrismaService, useValue: prisma }], exports: [PrismaService] })
  class PrismaStubModule {}

  moduleRef = await Test.createTestingModule({ imports: [PrismaStubModule, HealthModule] })
    .overrideGuard(RequiresGuard).useValue({ canActivate: () => true })
    .compile();
  return { controller: moduleRef.get(HealthController), queryRaw: prisma.client.$queryRaw };
}

describe('HealthController', () => {
  it('AC-1: readiness includes the injected version', async () => {
    const controller = new HealthController({ runReadiness: () => of({}) } as unknown as HealthExecutorService, '1.2.3');
    await expect(controller.check()).resolves.toMatchObject({ status: 'ok', version: '1.2.3' });
  });

  it('AC-2: liveness includes the injected version', () => {
    const controller = new HealthController({ runReadiness: () => of({}) } as unknown as HealthExecutorService, '1.2.3');
    expect(controller.live()).toMatchObject({ status: 'ok', version: '1.2.3' });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('readiness asks the database and answers ok', async () => {
    const { controller, queryRaw } = await boot(async () => [{ '?column?': 1 }]);
    const result = await controller.check();
    expect(result).toEqual({ status: 'ok', timestamp: expect.stringMatching(ISO), version: API_VERSION });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('readiness answers 503 without the database error text', async () => {
    const { controller } = await boot(async () => { throw new Error('connect ECONNREFUSED db.internal:5432'); });
    const error = await controller.check().catch((e: unknown) => e) as unknown as { getStatus(): number; getResponse(): unknown };
    expect(error.getStatus()).toBe(503);
    expect(JSON.stringify(error.getResponse())).not.toMatch(/ECONNREFUSED|db\.internal/);
  });

  it('readiness answers 503 within the 3 s container probe when the database hangs', async () => {
    const { controller } = await boot(() => new Promise(() => undefined));
    vi.useFakeTimers();
    const outcome = controller.check().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_500);
    expect((await outcome as { getStatus(): number }).getStatus()).toBe(503);
  });

  it('liveness never asks the database', async () => {
    const { controller, queryRaw } = await boot(async () => { throw new Error('down'); });
    expect(controller.live()).toEqual({ status: 'ok', timestamp: expect.stringMatching(ISO), version: API_VERSION });
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
