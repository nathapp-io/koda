import { Logger } from '@nestjs/common';
import { currentActor } from '../../action-context/action-context';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import { findCatalogEntry } from '../../permissions/catalog';
import type { IReleaseWatchRepository, WatchedReleaseRepo } from './release-watch.domain';
import { ReleaseWatchPoller } from './release-watch.poller';

const watched = (id: string): WatchedReleaseRepo => ({
  id, owner: 'acme', name: id, defaultBranch: 'main', githubInstallationId: 7n, enabledAt: new Date(0),
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('ReleaseWatchPoller', () => {
  let repo: IReleaseWatchRepository;
  let github: { mintReadOnlyToken: ReturnType<typeof vi.fn> };
  let releases: { listTagNames: ReturnType<typeof vi.fn> };
  let versions: { read: ReturnType<typeof vi.fn> };
  let poller: ReleaseWatchPoller;
  const build = (sweepEnabled = true) => new ReleaseWatchPoller(
    repo, github as never, releases as never, versions as never,
    { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) } as never,
    { sweepEnabled, releasePollSec: 900 },
  );
  beforeEach(() => {
    vi.useFakeTimers();
    repo = {
      listWatchedRepos: vi.fn(async () => []),
      lockWatchedRepo: vi.fn(async (id) => watched(id)),
      readWatchedRepo: vi.fn(async (id) => watched(id)),
      storeRelease: vi.fn(async () => undefined),
      listEnvironments: vi.fn(async () => []),
      readEnvironment: vi.fn(async (id) => ({
        id, url: 'http://env.test/version', versionField: 'version', behindSince: null,
      })),
      readRelease: vi.fn(async () => null),
      storeEnvironmentVersion: vi.fn(async () => undefined),
      // US-008: the dashboard's reads, which a pass never calls.
      listUnreleased: vi.fn(async () => []),
      listUndeployed: vi.fn(async () => []),
      staleWatchedRepoExists: vi.fn(async () => false),
    };
    github = { mintReadOnlyToken: vi.fn(async () => ({ token: 'secret' })) };
    releases = { listTagNames: vi.fn(async () => []) };
    versions = { read: vi.fn(async () => ({ version: '0.7.0' })) };
    poller = build();
  });
  afterEach(() => {
    poller.onModuleDestroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('AC-10: a second poll while one runs sends no request', async () => {
    vi.mocked(repo.listWatchedRepos).mockResolvedValue([watched('r1')]);
    const slow = deferred<string[]>();
    releases.listTagNames.mockReturnValueOnce(slow.promise);
    const first = poller.poll();
    await vi.waitFor(() => expect(releases.listTagNames).toHaveBeenCalledTimes(1));
    await poller.poll();
    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(1);
    expect(github.mintReadOnlyToken).toHaveBeenCalledTimes(1);
    expect(releases.listTagNames).toHaveBeenCalledTimes(1);
    slow.resolve([]);
    await first;
    await poller.poll();
    expect(github.mintReadOnlyToken).toHaveBeenCalledTimes(2);
  });

  it('AC-11: starts no timer when sweepEnabled is false', async () => {
    poller = build(false);
    const poll = vi.spyOn(poller, 'poll');
    poller.onModuleInit();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_700_000);
    expect(poll).not.toHaveBeenCalled();
  });

  it('polls every releasePollSec and destroys its timer', async () => {
    const poll = vi.spyOn(poller, 'poll');
    poller.onModuleInit();
    await vi.advanceTimersByTimeAsync(899_999);
    expect(poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(poll).toHaveBeenCalledTimes(2);
    poller.onModuleDestroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds pages to 50 by 20, resumes after the last id, then restarts a completed walk', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    let id = 0;
    vi.mocked(repo.listWatchedRepos).mockImplementation(async () =>
      Array.from({ length: 50 }, () => watched(`r${++id}`)));
    await poller.poll();
    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(20);
    expect(repo.listWatchedRepos).toHaveBeenNthCalledWith(1, { afterId: null, take: 50 });
    expect(repo.storeRelease).toHaveBeenCalledTimes(1000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1000'));
    vi.mocked(repo.listWatchedRepos).mockClear().mockResolvedValue([]);
    await poller.poll();
    expect(repo.listWatchedRepos).toHaveBeenLastCalledWith({ afterId: 'r1000', take: 50 });
    await poller.poll();
    expect(repo.listWatchedRepos).toHaveBeenLastCalledWith({ afterId: null, take: 50 });
  });

  it('AC-10: a failed environment read logs the id and the error word, and never the address', async () => {
    const address = 'https://env.test:8443/status?token=s3cr3t';
    vi.mocked(repo.listWatchedRepos).mockResolvedValue([watched('r1')]);
    vi.mocked(repo.listEnvironments).mockResolvedValue([
      { id: 'env-1', url: address, versionField: 'version' },
    ]);
    versions.read.mockResolvedValueOnce({ error: 'no_version' });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();

    await poller.poll();

    expect(versions.read).toHaveBeenCalledWith(address, 'version');
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('env-1');
    expect(logged).toContain('no_version');
    expect(logged).not.toContain('env.test');
    expect(logged).not.toContain('s3cr3t');
    expect(repo.storeEnvironmentVersion).not.toHaveBeenCalled();
  });

  it('calls no address when the switch is turned off while GitHub is read', async () => {
    vi.mocked(repo.listWatchedRepos).mockResolvedValue([watched('r1')]);
    vi.mocked(repo.listEnvironments).mockResolvedValue([
      { id: 'env-1', url: 'https://env.test/version', versionField: 'version' },
    ]);
    vi.mocked(releases.listTagNames).mockResolvedValue([]);
    // The watch ended during the forge read: the locked row no longer matches the pass's observation.
    vi.mocked(repo.lockWatchedRepo).mockResolvedValue(null);

    await poller.poll();

    expect(repo.storeRelease).not.toHaveBeenCalled();
    expect(repo.listEnvironments).not.toHaveBeenCalled();
    expect(versions.read).not.toHaveBeenCalled();
    expect(repo.storeEnvironmentVersion).not.toHaveBeenCalled();
  });

  it('calls no further address when the switch is turned off between two environment reads', async () => {
    vi.mocked(repo.listWatchedRepos).mockResolvedValue([watched('r1')]);
    vi.mocked(repo.listEnvironments).mockResolvedValue([
      { id: 'env-1', url: 'https://env.test/one', versionField: 'version' },
      { id: 'env-2', url: 'https://env.test/two', versionField: 'version' },
    ]);
    vi.mocked(repo.readEnvironment).mockImplementation(async (id) => ({
      id, url: id === 'env-1' ? 'https://env.test/one' : 'https://env.test/two',
      versionField: 'version', behindSince: null,
    }));
    // The watch is still there for the first address, and gone by the time the second one is due.
    vi.mocked(repo.readWatchedRepo)
      .mockResolvedValueOnce(watched('r1'))
      .mockResolvedValueOnce(null);

    await poller.poll();

    expect(versions.read).toHaveBeenCalledTimes(1);
    expect(versions.read).toHaveBeenCalledWith('https://env.test/one', 'version');
    expect(repo.storeEnvironmentVersion).toHaveBeenCalledTimes(1);
  });

  it('writes as the release system actor with the release-watch bookkeeping reason', async () => {
    vi.mocked(repo.listWatchedRepos).mockResolvedValue([watched('r1')]);
    const contexts: unknown[] = [];
    vi.mocked(repo.storeRelease).mockImplementation(async () => {
      contexts.push({ actor: currentActor(), reason: currentBookkeepingReason() });
    });
    await poller.poll();
    expect(contexts).toEqual([{
      actor: { type: 'SYSTEM', id: 'release' }, reason: 'fleet.release-watch',
    }]);
    expect(findCatalogEntry('system.release.watch')).toMatchObject({ access: 'system', scope: 'any' });
    expect(currentActor()).toBeUndefined();
    expect(currentBookkeepingReason()).toBeUndefined();
  });

  it('recovers the overlap guard after a pass fails', async () => {
    vi.mocked(repo.listWatchedRepos).mockRejectedValueOnce(new Error('db unavailable'));
    await expect(poller.poll()).rejects.toThrow('db unavailable');
    await poller.poll();
    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(2);
  });
});
