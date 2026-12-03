import { ValidationAppException } from '@nathapp/nestjs-common';

/**
 * Pre-release review: a cron that passes the gap check but cannot produce a later fire must answer the
 * schedule-input 400, never an unhandled 500. cron-parser has no such expression today, so the fire walk is
 * forced to throw.
 */
vi.mock('./cron-schedule', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cron-schedule')>();
  return { ...actual, nextFireAfter: () => { throw new Error('no next date'); } };
});

describe('SchedulesService.preview fire walk errors', () => {
  it('answers a ValidationAppException when the next fire cannot be computed', async () => {
    const { SchedulesService } = await import('./schedules.service');
    const svc = new SchedulesService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);

    expect(() => svc.preview('0 9 * * *', 'UTC', new Date('2026-12-01T00:00:00Z'))).toThrow(ValidationAppException);
  });
});
