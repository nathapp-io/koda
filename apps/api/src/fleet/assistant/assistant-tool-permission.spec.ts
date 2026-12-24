import { holdsToolKey } from './assistant-tool-permission';

describe('holdsToolKey', () => {
  const actor = { actorType: 'user', id: 'u1' } as never;
  const permissions = (allowed: boolean) => ({ can: vi.fn().mockResolvedValue({ allowed }) });

  it('asks a global key with no project', async () => {
    const service = permissions(true);

    await expect(holdsToolKey(service, actor, 'mock.workspace.read', 'p1')).resolves.toBe(true);
    expect(service.can).toHaveBeenCalledWith(actor, 'mock.workspace.read', {});
  });

  it('asks a project key in the project', async () => {
    const service = permissions(false);

    await expect(holdsToolKey(service, actor, 'mock.read', 'p1')).resolves.toBe(false);
    expect(service.can).toHaveBeenCalledWith(actor, 'mock.read', { projectId: 'p1' });
  });
});
