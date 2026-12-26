import type { ICiTargetRepository } from './ci-target.domain';
import type { CiTargetQueue } from './ci-target.queue';
import { SecretTargetsService } from './secret-targets.service';

describe('SecretTargetsService', () => {
  const touched = [{ id: 't-1', repoId: 'repo-1' }];
  const build = (over: Partial<ICiTargetRepository> = {}) => {
    const repository = {
      reviseLiveBySecret: vi.fn(async () => touched),
      countLiveBySecret: vi.fn(async () => 0),
      ...over,
    } as unknown as ICiTargetRepository;
    const enqueue = vi.fn(async () => undefined);
    const service = new SecretTargetsService(repository, { enqueue } as unknown as CiTargetQueue);
    return { service, repository, enqueue };
  };

  it('raises the revision of the live targets and queues them', async () => {
    const { service, repository, enqueue } = build();

    await service.touch('secret-1');

    expect(repository.reviseLiveBySecret).toHaveBeenCalledExactlyOnceWith('secret-1', {});
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(touched);
  });

  it('marks the live targets as removing and queues them', async () => {
    const { service, repository, enqueue } = build();

    await service.markForRemoval('secret-1');

    expect(repository.reviseLiveBySecret).toHaveBeenCalledExactlyOnceWith('secret-1', { removing: true });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(touched);
  });

  it('counts the targets of several secrets by state with one read', async () => {
    const group = { removing: false, lastError: null, managed: true, revision: 1, syncedRevision: 1, syncedVersion: 2 };
    const groupStatesBySecrets = vi.fn(async () => [
      { ...group, secretId: 's-1', count: 3 },
      { ...group, secretId: 's-1', lastError: 'already_exists', count: 1 },
      { ...group, secretId: 's-2', count: 1 },
    ]);
    const { service } = build({ groupStatesBySecrets } as Partial<ICiTargetRepository>);

    const counts = await service.counts([
      { id: 's-1', version: 2, disabledAt: null }, { id: 's-2', version: 3, disabledAt: null },
      { id: 's-3', version: 1, disabledAt: null },
    ]);

    expect(groupStatesBySecrets).toHaveBeenCalledExactlyOnceWith(['s-1', 's-2', 's-3']);
    expect(counts.get('s-1')).toEqual({ synced: 3, pending: 0, failed: 1, off: 0, removing: 0 });
    expect(counts.get('s-2')).toEqual({ synced: 0, pending: 1, failed: 0, off: 0, removing: 0 });
    expect(counts.get('s-3')).toEqual({ synced: 0, pending: 0, failed: 0, off: 0, removing: 0 });
  });

  it('asks for no target outside a GLOBAL scope', async () => {
    const { service, repository } = build();

    await expect(service.hasTargetsOutside('secret-1', { scope: 'GLOBAL', projectId: null, repoId: null }))
      .resolves.toBe(false);
    expect(repository.countLiveBySecret).not.toHaveBeenCalled();
  });

  it.each([
    ['PROJECT' as const, null, { projectId: 'project-1' }],
    ['REPO' as const, 'repo-1', { repoId: 'repo-1' }],
  ])('counts the targets outside a %s scope', async (scope, repoId, within) => {
    const { service, repository } = build({ countLiveBySecret: vi.fn(async () => 1) });

    await expect(service.hasTargetsOutside('secret-1', { scope, projectId: 'project-1', repoId }))
      .resolves.toBe(true);
    expect(repository.countLiveBySecret).toHaveBeenCalledExactlyOnceWith('secret-1', within);
  });
});
