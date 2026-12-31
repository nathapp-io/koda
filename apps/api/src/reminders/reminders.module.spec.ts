import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../common/test-helpers/global-stubs.module';
import { REMINDER_REPOSITORY } from './domain/reminder.domain';
import { RemindersModule } from './reminders.module';
import { RemindersService } from './reminders.service';
import { PrismaReminderRepository } from './prisma-reminder.repository';
import { MeRemindersController } from './me-reminders.controller';
import { ReminderDueSubscriber } from './reminder-due.subscriber';
import { ReminderTicker } from './reminder.ticker';

describe('RemindersModule (no database)', () => {
  let module: TestingModule;
  beforeEach(async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, RemindersModule] }).compile();
  });
  afterEach(async () => { await module?.close(); });

  it('wires the service, controller and private repository token', () => {
    expect(module.get(RemindersService)).toBeInstanceOf(RemindersService);
    expect(module.get(MeRemindersController)).toBeInstanceOf(MeRemindersController);
    expect(module.get(REMINDER_REPOSITORY)).toBeInstanceOf(PrismaReminderRepository);
    // US-008: the ticker and its subscriber resolve, the subscriber on the real fan-out publisher.
    expect(module.get(ReminderTicker)).toBeInstanceOf(ReminderTicker);
    expect(module.get(ReminderDueSubscriber)).toBeInstanceOf(ReminderDueSubscriber);
    expect(Reflect.getMetadata('exports', RemindersModule)).toEqual([RemindersService]);
  });
});
