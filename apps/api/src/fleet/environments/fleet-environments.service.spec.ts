import { ValidationAppException } from '@nathapp/nestjs-common';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import { OutboundUrlRejection, type OutboundUrlGuard } from '../../webhook/outbound/outbound-url-guard';
import type {
  FleetEnvironmentEntry,
  FleetEnvironmentRepo,
  IFleetEnvironmentRepository,
} from './domain/fleet-environment.domain';
import { FleetEnvironmentsService } from './fleet-environments.service';
import { FleetEnvironmentException } from './fleet-environment.exception';

const NOW = new Date('2027-03-05T12:00:00.000Z');
const URL = 'https://93.184.215.14/version';
const OTHER_URL = 'https://93.184.215.15/version';

const repoOf = (over: Partial<FleetEnvironmentRepo> = {}): FleetEnvironmentRepo => ({
  id: 'repo-1', projectId: 'project-1', owner: 'acme', name: 'app', provider: 'github',
  githubInstallationId: BigInt(77), releaseWatch: true, releaseTag: 'v1.2.3', ...over,
});

const entryOf = (over: Partial<FleetEnvironmentEntry> = {}): FleetEnvironmentEntry => ({
  id: 'env-1', repoId: 'repo-1', name: 'prod', url: URL, versionField: 'version',
  watchedFrom: new Date('2027-01-01T00:00:00.000Z'), version: '0.6.0',
  readAt: new Date('2027-01-02T00:00:00.000Z'), behindSince: new Date('2027-01-03T00:00:00.000Z'),
  createdAt: new Date('2027-01-01T00:00:00.000Z'), updatedAt: new Date('2027-01-02T00:00:00.000Z'),
  repoOwner: 'acme', repoName: 'app', projectId: 'project-1', watching: true, releaseTag: 'v1.2.3',
  ...over,
});

describe('FleetEnvironmentsService', () => {
  let repo: { [K in keyof IFleetEnvironmentRepository]: ReturnType<typeof vi.fn> };
  let txManager: { run: ReturnType<typeof vi.fn> };
  let audit: { record: ReturnType<typeof vi.fn> };
  let guard: { checkUrl: ReturnType<typeof vi.fn> };
  let service: FleetEnvironmentsService;

  beforeEach(() => {
    repo = {
      list: vi.fn(async () => [entryOf()]),
      find: vi.fn(async () => entryOf()),
      lock: vi.fn(async () => entryOf()),
      findRepo: vi.fn(async () => repoOf()),
      count: vi.fn(async () => 0),
      lockQuota: vi.fn(async () => undefined),
      create: vi.fn(async () => entryOf()),
      update: vi.fn(async () => entryOf()),
      delete: vi.fn(async () => true),
    };
    txManager = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    audit = { record: vi.fn(async () => undefined) };
    guard = { checkUrl: vi.fn(async () => undefined) };
    service = new FleetEnvironmentsService(
      repo as unknown as IFleetEnvironmentRepository,
      txManager as unknown as ITransactionManager,
      audit as unknown as AuditRecorder,
      guard as unknown as OutboundUrlGuard,
    );
  });

  it('US-004: answers the list with repo, releaseTag and watching', async () => {
    const list = await service.list();

    expect(list.environments).toHaveLength(1);
    expect(list.environments[0]).toMatchObject({
      repo: 'acme/app', releaseTag: 'v1.2.3', watching: true, version: '0.6.0',
    });
  });

  it('US-004: a repository that is not GitHub with an App installation is refused before the address is looked up', async () => {
    repo.findRepo.mockResolvedValue(repoOf({ provider: 'gitlab', githubInstallationId: null }));

    const error = await service.create({ repoId: 'repo-1', name: 'prod', url: URL }, NOW).catch((err) => err);

    expect(error).toBeInstanceOf(FleetEnvironmentException);
    expect(error).toMatchObject({ status: 422, reason: 'github app required' });
    // No DNS lookup, no lock, no row: the repository can never be watched.
    expect(guard.checkUrl).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
    expect(txManager.run).not.toHaveBeenCalled();
  });

  it('US-004: a refused destination answers the guard reason and opens no transaction', async () => {
    guard.checkUrl.mockRejectedValue(new OutboundUrlRejection('blocked_destination'));

    const error = await service.create({ repoId: 'repo-1', name: 'prod', url: URL }, NOW).catch((err) => err);

    expect(error).toBeInstanceOf(ValidationAppException);
    expect((error as ValidationAppException).args).toEqual({ reason: 'blocked_destination' });
    // The quota lock is taken inside the transaction, so it is never held across the DNS lookup.
    expect(txManager.run).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('US-004: a create stores watchedFrom now, defaults the field to version and audits the repository project', async () => {
    const dto = await service.create({ repoId: 'repo-1', name: '  prod  ', url: `  ${URL}  ` }, NOW);

    expect(repo.create).toHaveBeenCalledExactlyOnceWith({
      repoId: 'repo-1', name: 'prod', url: URL, versionField: 'version', watchedFrom: NOW,
    });
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.environment.create', resourceType: 'fleet-environment', resourceId: 'env-1',
      projectId: 'project-1', summary: 'created',
    });
    expect(dto).toMatchObject({ name: 'prod', url: URL, versionField: 'version' });
  });

  it('US-004: the 101st environment answers 409 after the quota lock is taken', async () => {
    repo.count.mockResolvedValue(100);

    await expect(service.create({ repoId: 'repo-1', name: 'prod', url: URL }, NOW)).rejects.toMatchObject({ status: 409 });

    expect(repo.lockQuota).toHaveBeenCalledTimes(1);
    expect(repo.create).not.toHaveBeenCalled();
    // The lock is taken before the count, in the transaction of the insert.
    expect(repo.lockQuota.mock.invocationCallOrder[0])
      .toBeLessThan(repo.count.mock.invocationCallOrder[0] as number);
  });

  it('US-004: a patch with a new address asks the guard and clears what was read', async () => {
    await service.update('env-1', { url: OTHER_URL }, NOW);

    expect(guard.checkUrl).toHaveBeenCalledExactlyOnceWith(OTHER_URL);
    expect(repo.update).toHaveBeenCalledExactlyOnceWith('env-1', {
      url: OTHER_URL, watchedFrom: NOW, version: null, readAt: null, behindSince: null,
    });
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.environment.update', resourceType: 'fleet-environment', resourceId: 'env-1',
      projectId: 'project-1', summary: 'fields: url',
    });
  });

  it('US-004: a patch with a new name keeps the address, what was read and watchedFrom', async () => {
    await service.update('env-1', { name: 'renamed' }, NOW);

    // The stored address is unchanged, so the guard is not asked again.
    expect(guard.checkUrl).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalledExactlyOnceWith('env-1', { name: 'renamed' });
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.environment.update', resourceType: 'fleet-environment', resourceId: 'env-1',
      projectId: 'project-1', summary: 'fields: name',
    });
  });

  it('US-004: a patch recomputes its fields from the row it locks, not from the read before the transaction', async () => {
    // Another request changed the address between this request's read and its write.
    repo.lock.mockResolvedValue(entryOf({ url: OTHER_URL }));

    await service.update('env-1', { name: 'renamed', url: URL }, NOW);

    // The address the body named is written back, so the other request's value is not left silently.
    expect(guard.checkUrl).toHaveBeenCalledExactlyOnceWith(URL);
    expect(repo.update).toHaveBeenCalledExactlyOnceWith('env-1', {
      name: 'renamed', url: URL, watchedFrom: NOW, version: null, readAt: null, behindSince: null,
    });
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.environment.update', resourceType: 'fleet-environment', resourceId: 'env-1',
      projectId: 'project-1', summary: 'fields: name, url',
    });
  });

  it('US-004: an address that only became a change under the lock is checked outside the transaction', async () => {
    // The body names the address the read before the transaction held, so it was not checked there;
    // another request changed the stored address before this one took the lock. The address is an
    // effective change now, so the first attempt writes nothing and the guard is asked between the
    // two attempts: a DNS lookup must never run while the row lock is held.
    let inTransaction = false;
    guard.checkUrl.mockImplementation(async () => {
      if (inTransaction) throw new Error('the address was checked inside a transaction');
    });
    txManager.run = vi.fn(async (fn: () => Promise<unknown>) => {
      inTransaction = true;
      try {
        return await fn();
      } finally {
        inTransaction = false;
      }
    });
    repo.lock.mockResolvedValue(entryOf({ url: OTHER_URL }));

    await service.update('env-1', { name: 'renamed', url: URL }, NOW);

    expect(guard.checkUrl).toHaveBeenCalledExactlyOnceWith(URL);
    // The attempt that saw the unchecked address released the transaction; the retry then wrote.
    expect(txManager.run).toHaveBeenCalledTimes(2);
    expect(repo.update).toHaveBeenCalledExactlyOnceWith('env-1', {
      name: 'renamed', url: URL, watchedFrom: NOW, version: null, readAt: null, behindSince: null,
    });
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.environment.update', resourceType: 'fleet-environment', resourceId: 'env-1',
      projectId: 'project-1', summary: 'fields: name, url',
    });
  });

  it('US-004: a patch that changes nothing against the locked row writes nothing, even after a concurrent change', async () => {
    // The read before the transaction named another name, which a concurrent write already applied.
    repo.find.mockResolvedValue(entryOf({ name: 'staging' }));
    repo.lock.mockResolvedValue(entryOf());

    const dto = await service.update('env-1', { name: 'prod' }, NOW);

    expect(dto).toMatchObject({ id: 'env-1', name: 'prod' });
    expect(repo.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('US-004: a locked row that is gone answers 404 and writes nothing', async () => {
    repo.lock.mockResolvedValue(null);

    await expect(service.update('env-1', { name: 'renamed' }, NOW)).rejects.toMatchObject({ status: 404 });

    expect(repo.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('US-004: a patch that changes nothing writes nothing and records no entry', async () => {
    const dto = await service.update('env-1', { name: 'prod', url: URL, versionField: 'version' }, NOW);

    expect(dto).toMatchObject({ id: 'env-1', name: 'prod' });
    expect(repo.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('US-004: a refused address on a patch leaves the stored one in place', async () => {
    guard.checkUrl.mockRejectedValue(new OutboundUrlRejection('https_required'));

    await expect(service.update('env-1', { url: 'http://93.184.215.14/version' }, NOW))
      .rejects.toMatchObject({ status: 400 });

    expect(repo.update).not.toHaveBeenCalled();
    expect(txManager.run).not.toHaveBeenCalled();
  });

  it('US-004: deleting an environment records one entry under the repository project', async () => {
    await service.remove('env-1');

    expect(repo.delete).toHaveBeenCalledExactlyOnceWith('env-1');
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.environment.delete', resourceType: 'fleet-environment', resourceId: 'env-1',
      projectId: 'project-1', summary: 'deleted',
    });
  });

  it('US-004: an unknown environment answers 404 on every write that names it', async () => {
    repo.find.mockResolvedValue(null);

    await expect(service.update('nope', { name: 'x' })).rejects.toMatchObject({ status: 404 });
    await expect(service.remove('nope')).rejects.toMatchObject({ status: 404 });
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('US-004: an unknown repository answers 404 and stores nothing', async () => {
    repo.findRepo.mockResolvedValue(null);

    await expect(service.create({ repoId: 'nope', name: 'prod', url: URL })).rejects.toMatchObject({ status: 404 });
    expect(repo.create).not.toHaveBeenCalled();
  });
});
