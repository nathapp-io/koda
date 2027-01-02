import { mayStillReceive } from './notification-access';

const holding = (...keys: string[]) => ({ effectiveKeys: vi.fn(async () => new Set(keys)) });

describe('mayStillReceive', () => {
  it('asks for project.read in the project of the notification', async () => {
    const yes = holding('project.read');
    await expect(mayStillReceive(yes as never, 'u1', { projectId: 'p1', category: 'ASSIGNED' })).resolves.toBe(true);
    expect(yes.effectiveKeys).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, { projectId: 'p1' });
    await expect(mayStillReceive(holding() as never, 'u1', { projectId: 'p1', category: 'FLEET_HEALTH' })).resolves.toBe(false);
  });

  it.each(['FLEET_HEALTH', 'FLEET_NEEDS_YOU'] as const)('asks for the same key held globally for %s without a project', async (category) => {
    const no = holding('ticket.read');
    await expect(mayStillReceive(no as never, 'u1', { projectId: null, category })).resolves.toBe(false);
    expect(no.effectiveKeys).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, 'global');
    await expect(mayStillReceive(holding('project.read') as never, 'u1', { projectId: null, category })).resolves.toBe(true);
  });

  it('asks nothing for a reminder: it is the user\'s own', async () => {
    const permissions = holding();
    await expect(mayStillReceive(permissions as never, 'u1', { projectId: null, category: 'REMINDERS' })).resolves.toBe(true);
    expect(permissions.effectiveKeys).not.toHaveBeenCalled();
  });
});
