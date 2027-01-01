import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { OutboundUrlGuard } from '../../webhook/outbound/outbound-url-guard';
import { FLEET_ENVIRONMENT_REPOSITORY } from './domain/fleet-environment.domain';
import { FleetEnvironmentsController } from './fleet-environments.controller';
import { FleetEnvironmentsModule } from './fleet-environments.module';
import { FleetEnvironmentsService } from './fleet-environments.service';
import { PrismaFleetEnvironmentRepository } from './prisma-fleet-environment.repository';

describe('FleetEnvironmentsModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('compiles without a database and wires the repository behind its token', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetEnvironmentsModule] }).compile();

    expect(module.get(FLEET_ENVIRONMENT_REPOSITORY)).toBeInstanceOf(PrismaFleetEnvironmentRepository);
    expect(module.get(FleetEnvironmentsService)).toBeInstanceOf(FleetEnvironmentsService);
    expect(module.get(FleetEnvironmentsController)).toBeInstanceOf(FleetEnvironmentsController);
  });

  it('US-004: resolves the outbound guard of the webhooks through OutboundGuardModule', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetEnvironmentsModule] }).compile();

    // The module imports `OutboundGuardModule` and declares no provider of its own, so the address
    // check of an environment is the very guard the outgoing webhooks use.
    expect(module.get(OutboundUrlGuard)).toBeInstanceOf(OutboundUrlGuard);
  });

  it('exports the service only, never the repository token', () => {
    expect(Reflect.getMetadata('exports', FleetEnvironmentsModule)).toEqual([FleetEnvironmentsService]);
  });
});
