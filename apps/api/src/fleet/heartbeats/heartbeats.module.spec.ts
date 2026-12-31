import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { HEARTBEAT_REPOSITORY } from './domain/heartbeat.domain';
import { HeartbeatReader } from './heartbeat.reader';
import { HeartbeatsModule } from './heartbeats.module';
import { PrismaHeartbeatRepository } from './prisma-heartbeat.repository';

describe('HeartbeatsModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('compiles without a database and wires the repository behind its token', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, HeartbeatsModule] }).compile();

    expect(module.get(HEARTBEAT_REPOSITORY)).toBeInstanceOf(PrismaHeartbeatRepository);
    expect(module.get(HeartbeatReader)).toBeInstanceOf(HeartbeatReader);
  });

  it('exports the reader only, never the repository token', () => {
    expect(Reflect.getMetadata('exports', HeartbeatsModule)).toEqual([HeartbeatReader]);
  });
});
