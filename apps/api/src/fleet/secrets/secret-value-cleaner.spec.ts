import { Logger } from '@nestjs/common';
import { SecretValueCleaner } from './secret-value-cleaner';
import { InMemorySecretValueStore } from './store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from './store/test-helpers/static-secret-store-registry';
import { REPO_VALUE_REFS_MAX, type ISecretRepository } from './secret.domain';

describe('SecretValueCleaner', () => {
  const ref = (secretId: string, storeId = 'bao', storeKey = `low/${secretId}/1-aaaaaaaa`) => ({
    secretId,
    storeId,
    storeKey,
  });
  let store: InMemorySecretValueStore;
  let repository: { listValueRefsOfRepoForUpdate: ReturnType<typeof vi.fn> };
  let cleaner: SecretValueCleaner;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    store = new InMemorySecretValueStore('bao');
    repository = { listValueRefsOfRepoForUpdate: vi.fn().mockResolvedValue([ref('s1')]) };
    cleaner = new SecretValueCleaner(
      new StaticSecretStoreRegistry([store], {}),
      repository as unknown as ISecretRepository,
    );
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  it('deletes each value from the store its ref names', async () => {
    await store.put(ref('s1').storeKey, 'one');
    await store.put(ref('s2').storeKey, 'two');

    await cleaner.discard([ref('s1'), ref('s2')]);

    expect(store.keys()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs one warning for a store that throws, goes on, and does not throw', async () => {
    store.setFailure('unreachable');

    await expect(cleaner.discard([ref('s1')])).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    const [message] = warn.mock.calls[0] as [string];
    expect(message).toContain('s1');
    expect(message).toContain('bao');
    expect(message).toContain(ref('s1').storeKey);
  });

  it.each(['unreachable', 'locked'] as const)('calls a store that is %s once and logs every ref as left behind', async (failure) => {
    store.setFailure(failure);
    const remove = vi.spyOn(store, 'delete');
    const refs = ['s1', 's2', 's3', 's4', 's5'].map((id) => ref(id));

    await cleaner.discard(refs);

    expect(remove).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(5);
    refs.forEach(({ secretId, storeKey }, index) => {
      const [message] = warn.mock.calls[index] as [string];
      expect(message).toContain(`secretId=${secretId} storeId=bao storeKey=${storeKey}`);
      expect(message).toContain(failure);
    });
  });

  it('keeps trying each ref of a store that denies the call', async () => {
    store.setFailure('denied');
    const remove = vi.spyOn(store, 'delete');

    await cleaner.discard([ref('s1'), ref('s2')]);

    expect(remove).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]?.[0]).toContain('SecretStoreUnavailableError (denied)');
  });

  it('keeps trying each ref after any other error', async () => {
    const remove = vi.spyOn(store, 'delete').mockRejectedValue(new TypeError('hidden-detail'));

    await cleaner.discard([ref('s1'), ref('s2')]);

    expect(remove).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.join()).not.toContain('hidden-detail');
  });

  it('still deletes the values of another store when one is down', async () => {
    const other = new InMemorySecretValueStore('bao-two');
    cleaner = new SecretValueCleaner(
      new StaticSecretStoreRegistry([store, other], {}),
      repository as unknown as ISecretRepository,
    );
    await other.put(ref('s2').storeKey, 'two');
    await other.put(ref('s4').storeKey, 'four');
    store.setFailure('unreachable');

    await cleaner.discard([ref('s1'), ref('s2', 'bao-two'), ref('s3'), ref('s4', 'bao-two')]);

    expect(other.keys()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('logs one warning for a store id the registry no longer knows, and deletes the rest', async () => {
    await store.put(ref('s2').storeKey, 'two');

    await expect(cleaner.discard([ref('s1', 'gone'), ref('s2')])).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('gone');
    expect(store.keys()).toEqual([]);
  });

  it('warns once, with the repo id and the cap only, when the refs reach the cap', async () => {
    repository.listValueRefsOfRepoForUpdate.mockResolvedValue(
      Array.from({ length: REPO_VALUE_REFS_MAX }, (_, index) => ref(`s${index}`)),
    );

    expect(await cleaner.valueRefsOfRepo('repo-1')).toHaveLength(REPO_VALUE_REFS_MAX);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `secret values of repo repoId=repo-1 reached the cap of ${REPO_VALUE_REFS_MAX}; any beyond it are left behind`,
    );
  });

  it('reads the value refs of a repo from the repository', async () => {
    expect(await cleaner.valueRefsOfRepo('repo-1')).toEqual([ref('s1')]);
    expect(repository.listValueRefsOfRepoForUpdate).toHaveBeenCalledExactlyOnceWith('repo-1');
    expect(warn).not.toHaveBeenCalled();
  });
});
