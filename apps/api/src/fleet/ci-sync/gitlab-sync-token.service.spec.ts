import { HttpStatus, Logger } from '@nestjs/common';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { Prisma } from '../../generated/prisma/client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { SecretValueCleaner } from '../secrets/secret-value-cleaner';
import type { ISecretRepository } from '../secrets/secret.domain';
import { InMemorySecretValueStore } from '../secrets/store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from '../secrets/store/test-helpers/static-secret-store-registry';
import { StoredValueWriter } from '../secrets/stored-value.writer';
import { CiSyncError } from './ci-forge';
import type { CiCredential, ICiTargetRepository } from './ci-target.domain';
import { GitLabSyncTokenService } from './gitlab-sync-token.service';

const TOKEN = 'sentinel-sync-token-first';
const NEXT_TOKEN = 'sentinel-sync-token-second';
const EXPIRES = new Date('2027-05-01T00:00:00.000Z');
const SAVED = new Date('2026-01-02T03:04:05.000Z');
const API_BASE = 'https://gitlab.example.com/api/v4';

describe('GitLabSyncTokenService', () => {
  let store: InMemorySecretValueStore;
  let rows: Map<string, CiCredential>;
  let repos: { findFlowRepo: ReturnType<typeof vi.fn> };
  let credentials: { targetOf: ReturnType<typeof vi.fn> };
  let forge: { checkAccess: ReturnType<typeof vi.fn> };
  let repository: Record<string, ReturnType<typeof vi.fn>>;
  let inTransaction: boolean;
  let commitLost: boolean;
  let logged: unknown[];
  let service: GitLabSyncTokenService;

  const txManager = {
    run: async <T>(fn: () => Promise<T>): Promise<T> => {
      const before = [...rows];
      inTransaction = true;
      try {
        const result = await fn();
        if (commitLost) throw new Error('connection lost');
        return result;
      } catch (error) {
        if (!commitLost) {
          rows.clear();
          before.forEach(([id, row]) => rows.set(id, row));
        }
        throw error;
      } finally {
        inTransaction = false;
      }
    },
  } as unknown as ITransactionManager;

  const build = (bindings: ConstructorParameters<typeof StaticSecretStoreRegistry>[1] = { STANDARD: 'bao' }) => {
    const registry = new StaticSecretStoreRegistry([store], bindings);
    const cleaner = new SecretValueCleaner(registry, {} as ISecretRepository);
    return new GitLabSyncTokenService(
      repository as unknown as ICiTargetRepository,
      repos as never,
      credentials as never,
      forge as never,
      registry,
      cleaner,
      new StoredValueWriter(registry, cleaner, txManager),
    );
  };
  const storedKey = (): string => rows.get('repo-1')?.storeKey ?? '';

  beforeEach(() => {
    store = new InMemorySecretValueStore('bao');
    rows = new Map();
    inTransaction = false;
    commitLost = false;
    repos = { findFlowRepo: vi.fn(async () => ({ id: 'repo-1', provider: 'gitlab', host: 'https://gitlab.example.com' })) };
    credentials = { targetOf: vi.fn(async () => ({ apiBase: API_BASE, projectId: 42 })) };
    forge = { checkAccess: vi.fn(async () => ({ username: 'sync-bot', expiresAt: EXPIRES })) };
    repository = {
      serializeCredentialWrites: vi.fn(async () => undefined),
      lockCredential: vi.fn(async (repoId: string) => rows.get(repoId) ?? null),
      findCredential: vi.fn(async (repoId: string) => rows.get(repoId) ?? null),
      upsertCredential: vi.fn(async (data: CiCredential) => {
        rows.set(data.repoId, data);
        return data;
      }),
      removeCredential: vi.fn(async (repoId: string) => rows.delete(repoId)),
      markCredentialInvalid: vi.fn(async (repoId: string, storeKey: string, at: Date) => {
        const row = rows.get(repoId);
        if (row?.storeKey === storeKey) rows.set(repoId, { ...row, invalidAt: at });
      }),
    };
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
    }
    service = build();
  });

  afterEach(() => {
    expect(JSON.stringify(logged)).not.toContain('SENTINEL');
    vi.restoreAllMocks();
  });

  describe('save', () => {
    it('checks the token, stores it under a new key and writes the metadata', async () => {
      await service.save('user-1', 'repo-1', TOKEN);

      expect(forge.checkAccess).toHaveBeenCalledWith({ apiBase: API_BASE, projectId: 42, token: TOKEN }, expect.any(Number));
      expect(storedKey()).toMatch(/^standard\/ci-sync\/repo-1\/[0-9a-f]{16}$/);
      await expect(store.get(storedKey())).resolves.toBe(TOKEN);
      expect(rows.get('repo-1')).toMatchObject({
        storeId: 'bao', username: 'sync-bot', expiresAt: EXPIRES, invalidAt: null, updatedById: 'user-1',
      });
    });

    it('writes the value before the transaction', async () => {
      const put = vi.spyOn(store, 'put').mockImplementationOnce(async () => { expect(inTransaction).toBe(false); });

      await service.save('user-1', 'repo-1', TOKEN);

      expect(put).toHaveBeenCalledTimes(1);
    });

    it('replaces the earlier value and clears the invalid mark', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      await service.markInvalid('repo-1', storedKey());

      await service.save('user-2', 'repo-1', NEXT_TOKEN);

      expect(rows.get('repo-1')).toMatchObject({ invalidAt: null, updatedById: 'user-2' });
      expect(store.keys()).toEqual([storedKey()]);
      await expect(store.get(storedKey())).resolves.toBe(NEXT_TOKEN);
    });

    it.each(['token_invalid', 'permission_missing', 'token_scope_missing'] as const)('stores nothing for a token refused as %s', async (failure) => {
      forge.checkAccess.mockRejectedValueOnce(new CiSyncError(failure));

      await expect(service.save('user-1', 'repo-1', TOKEN)).rejects.toMatchObject({ failure });

      expect(store.keys()).toEqual([]);
      expect(repository.upsertCredential).not.toHaveBeenCalled();
    });

    it('refuses an unknown repo', async () => {
      repos.findFlowRepo.mockResolvedValueOnce(null);

      await expect(service.save('user-1', 'repo-1', TOKEN)).rejects.toMatchObject({ prefix: 'fleet.repos' });
      expect(forge.checkAccess).not.toHaveBeenCalled();
    });

    it('refuses a repo that is not a GitLab repo', async () => {
      repos.findFlowRepo.mockResolvedValueOnce({ id: 'repo-1', provider: 'github' });

      await expect(service.save('user-1', 'repo-1', TOKEN)).rejects.toMatchObject({ reason: 'gitlab_credentials_missing' });
      expect(forge.checkAccess).not.toHaveBeenCalled();
      expect(store.keys()).toEqual([]);
    });

    it('refuses a repo with no GitLab connection', async () => {
      credentials.targetOf.mockRejectedValueOnce(new RepoCheckException('gitlab_credentials_missing'));

      await expect(service.save('user-1', 'repo-1', TOKEN)).rejects.toMatchObject({ reason: 'gitlab_credentials_missing' });
      expect(forge.checkAccess).not.toHaveBeenCalled();
    });

    it('answers 503 when no store is bound to the standard level', async () => {
      await expect(build({}).save('user-1', 'repo-1', TOKEN))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.levelUnbound', httpStatus: HttpStatus.SERVICE_UNAVAILABLE });
      expect(forge.checkAccess).not.toHaveBeenCalled();
    });

    it('answers 503 and writes no row when the store cannot take the value', async () => {
      store.setFailure('unreachable');

      await expect(service.save('user-1', 'repo-1', TOKEN)).rejects.toMatchObject({ prefix: 'fleet.secrets.storeUnavailable' });
      expect(repository.upsertCredential).not.toHaveBeenCalled();
    });

    it('discards the new value and keeps the old one when the row write fails', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      const before = storedKey();
      repository.upsertCredential.mockRejectedValueOnce(new Error('write failed'));

      await expect(service.save('user-1', 'repo-1', NEXT_TOKEN)).rejects.toThrow('write failed');

      expect(store.keys()).toEqual([before]);
    });

    it('discards the value and answers not found when the repo was deleted meanwhile', async () => {
      repository.upsertCredential.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('Foreign key failed', {
        code: 'P2003', clientVersion: 'test', meta: { constraint: 'FleetRepoCiCredential_repoId_fkey' },
      }));

      await expect(service.save('user-1', 'repo-1', TOKEN)).rejects.toMatchObject({ prefix: 'fleet.repos' });
      expect(store.keys()).toEqual([]);
    });

    it('keeps both values and logs references when the outcome of a commit is unknown', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      const before = storedKey();
      commitLost = true;

      await expect(service.save('user-1', 'repo-1', NEXT_TOKEN)).rejects.toThrow('connection lost');

      expect(store.keys()).toHaveLength(2);
      const warning = JSON.stringify(logged);
      expect(warning).toContain(before);
      expect(warning).toContain(storedKey());
    });
  });

  describe('remove', () => {
    it('deletes the row and then the value', async () => {
      await service.save('user-1', 'repo-1', TOKEN);

      await service.remove('repo-1');

      expect(rows.size).toBe(0);
      expect(store.keys()).toEqual([]);
    });

    it('does nothing for a repo with no token', async () => {
      await service.remove('repo-1');

      expect(repository.removeCredential).not.toHaveBeenCalled();
    });

    it('keeps the value when the outcome of the commit is unknown', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      commitLost = true;

      await expect(service.remove('repo-1')).rejects.toThrow('connection lost');

      expect(store.keys()).toHaveLength(1);
    });
  });

  describe('status', () => {
    it('answers null when there is no token', async () => {
      await expect(service.status('repo-1')).resolves.toBeNull();
    });

    it('answers metadata only, with the time of the save', async () => {
      vi.useFakeTimers({ now: SAVED });
      try {
        await service.save('user-1', 'repo-1', TOKEN);
      } finally {
        vi.useRealTimers();
      }

      await expect(service.status('repo-1')).resolves.toEqual({
        username: 'sync-bot', expiresAt: EXPIRES, invalid: false, savedAt: SAVED,
      });
      await service.markInvalid('repo-1', storedKey());
      await expect(service.status('repo-1')).resolves.toMatchObject({ invalid: true, savedAt: SAVED });
    });
  });

  describe('markInvalid', () => {
    it('leaves a token saved after the refused one unmarked', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      const refused = storedKey();
      await service.save('user-1', 'repo-1', NEXT_TOKEN);

      await service.markInvalid('repo-1', refused);

      await expect(service.status('repo-1')).resolves.toMatchObject({ invalid: false });
    });
  });

  describe('resolve', () => {
    /** The next read of a value finds a save committed, and the old value discarded, since the row was read. */
    const replaceBeforeTheRead = (replacement: () => Promise<void>): void => {
      const get = store.get.bind(store);
      vi.spyOn(store, 'get').mockImplementationOnce(async (key) => {
        await replacement();
        return get(key);
      });
    };

    it('answers the stored token and the key it was read under', async () => {
      await service.save('user-1', 'repo-1', TOKEN);

      await expect(service.resolve('repo-1')).resolves.toEqual({ token: TOKEN, storeKey: storedKey() });
    });

    it('answers the new token when a save replaced the one it was reading', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      replaceBeforeTheRead(() => service.save('user-1', 'repo-1', NEXT_TOKEN));

      const resolved = await service.resolve('repo-1');

      expect(resolved).toEqual({ token: NEXT_TOKEN, storeKey: storedKey() });
    });

    it('throws token_missing when the token was removed while it was being read', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      replaceBeforeTheRead(() => service.remove('repo-1'));

      await expect(service.resolve('repo-1')).rejects.toMatchObject({ failure: 'token_missing' });
    });

    it('reads the row only once more', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      vi.spyOn(store, 'get').mockImplementation(async () => {
        rows.set('repo-1', { ...(rows.get('repo-1') as CiCredential), storeKey: `standard/ci-sync/repo-1/${Math.random().toString(16).slice(2)}` });
        return null;
      });

      await expect(service.resolve('repo-1')).rejects.toMatchObject({ failure: 'token_missing' });
      expect(repository.findCredential).toHaveBeenCalledTimes(2);
    });

    it('throws token_missing with no row', async () => {
      await expect(service.resolve('repo-1')).rejects.toMatchObject({ name: 'CiSyncError', failure: 'token_missing' });
    });

    it('throws token_missing with a row and no value', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      await store.delete(storedKey());

      await expect(service.resolve('repo-1')).rejects.toMatchObject({ failure: 'token_missing' });
    });

    it('throws store_unavailable when the store cannot serve', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      store.setFailure('locked');

      await expect(service.resolve('repo-1')).rejects.toMatchObject({ failure: 'store_unavailable' });
    });

    it('throws store_unavailable when the store of the row is not configured', async () => {
      await service.save('user-1', 'repo-1', TOKEN);
      rows.set('repo-1', { ...(rows.get('repo-1') as CiCredential), storeId: 'gone' });

      await expect(service.resolve('repo-1')).rejects.toMatchObject({ failure: 'store_unavailable' });
    });
  });
});
