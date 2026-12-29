import { Test, type TestingModule } from '@nestjs/testing';
import { PrismaModule, PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { createPgAdapter } from '../../../../src/prisma/pg-adapter';
import { PrismaMissionRepository } from '../../../../src/fleet/missions/prisma-mission.repository';
import { seedFleetBase } from '../../../helpers/fleet-fixtures';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('mission overviews (PG)', () => {
  let module: TestingModule;
  let prisma: PrismaClient;
  let repo: PrismaMissionRepository;

  beforeAll(async () => {
    await resetDb();
    module = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({
        client: PrismaClient, transaction: true,
        clientOptions: { adapter: createPgAdapter(process.env.DATABASE_URL) },
      })],
      providers: [PrismaMissionRepository],
    }).compile();
    await module.init();
    prisma = module.get<PrismaService<PrismaClient>>(PrismaService).client;
    repo = module.get(PrismaMissionRepository);
  }, 60_000);
  afterAll(async () => { await module?.close(); });

  it('answers an empty map when given no mission ids', async () => {
    await seedFleetBase(prisma);
    expect(await repo.overviews([])).toEqual(new Map());
  });
});
