import { ForbiddenAppException } from '@nathapp/nestjs-common';
import type { ReminderRecord } from './domain/reminder.domain';
import { RemindersService } from './reminders.service';

const reminder = (id: string, projectId: string | null): ReminderRecord => ({
  id, userId: 'u1', projectId, text: id, date: '2027-03-01', time: '09:00', timezone: 'UTC', repeat: 'none',
  nextAt: null, dueAt: null, doneAt: null,
} as ReminderRecord);

function setup(records: ReminderRecord[]) {
  const repo = { page: vi.fn(async () => ({ records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false })) };
  const projects = {
    findSlugById: vi.fn(async (id: string): Promise<string | null> => (id === 'gone' ? null : `slug-${id}`)),
    assertProjectMembership: vi.fn(async (id: string): Promise<void> => {
      if (id === 'hidden') throw new ForbiddenAppException({}, 'projects');
    }),
  };
  const service = new RemindersService(repo as never, {} as never, projects as never, {} as never, {} as never);
  return { service, projects };
}

describe('RemindersService.list', () => {
  it('looks each project up once per page, and hides one that is gone or cannot be read', async () => {
    const { service, projects } = setup([
      reminder('r1', 'p1'), reminder('r2', 'p1'), reminder('r3', null), reminder('r4', 'hidden'),
      reminder('r5', 'gone'), reminder('r6', 'p1'), reminder('r7', 'hidden'),
    ]);

    const page = await service.list({ id: 'u1' } as never, { state: 'open' } as never);

    const shown = { id: 'p1', slug: 'slug-p1' };
    expect(page.records.map((row) => row.project)).toEqual([shown, shown, null, null, null, shown, null]);
    expect(projects.findSlugById.mock.calls.map(([id]) => id).sort()).toEqual(['gone', 'hidden', 'p1']);
    expect(projects.assertProjectMembership).toHaveBeenCalledTimes(2);
  });

  it('a failure that is not a refusal is not hidden', async () => {
    const { service, projects } = setup([reminder('r1', 'p1')]);
    projects.assertProjectMembership.mockRejectedValue(new Error('database down'));

    await expect(service.list({ id: 'u1' } as never, { state: 'open' } as never)).rejects.toThrow('database down');
  });
});
