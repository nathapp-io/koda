/**
 * The per-repo GitLab sync token against the real repositories and transactions, with an in-memory
 * store. The forge check is stubbed: no GitLab is called.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-sync/gitlab-sync-token.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import type { GitLabCiVariablesClient } from '../../../../src/fleet/ci-sync/gitlab-ci-variables.client';
import { GitLabSyncTokenService } from '../../../../src/fleet/ci-sync/gitlab-sync-token.service';
import { PrismaCiTargetRepository } from '../../../../src/fleet/ci-sync/prisma-ci-target.repository';
import { GitLabRepoCredentials } from '../../../../src/fleet/git-broker/gitlab-repo-credentials';
import { FLEET_REPO_REPOSITORY, type IFleetRepoRepository } from '../../../../src/fleet/repos/domain/fleet-repo.domain';
import { FleetReposService } from '../../../../src/fleet/repos/fleet-repos.service';
import { SecretValueCleaner } from '../../../../src/fleet/secrets/secret-value-cleaner';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from '../../../../src/fleet/secrets/store/secret-store-registry';
import { StoredValueWriter } from '../../../../src/fleet/secrets/stored-value.writer';
import { InMemorySecretValueStore } from '../../../../src/fleet/secrets/store/test-helpers/in-memory-secret-value-store';
import { asTestActor, fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { backendPid, waitForBlockedWrite } from '../../../helpers/wait-for-blocked-write';

const describeDb = canRunDbTests() ? describe : describe.skip;

/** Holds every `put` until two have arrived, so both saves are under way before either writes its row. */
class PairedPutStore extends InMemorySecretValueStore {
  private waiting: Array<() => void> | null = null;

  pairNextPuts(): void {
    this.waiting = [];
  }

  override async put(key: string, value: string): Promise<void> {
    await super.put(key, value);
    const waiting = this.waiting;
    if (!waiting) return;
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
      if (waiting.length < 2) return;
      this.waiting = null;
      waiting.forEach((release) => release());
    });
  }
}

describeDb('GitLab sync token (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let store: PairedPutStore;
  let service: GitLabSyncTokenService;
  let repository: PrismaCiTargetRepository;
  let projectId: string;
  let sequence = 0;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    const project = await db.project.create({ data: { name: 'Sync token', slug: 'sync-token', key: 'SYT' } });
    projectId = project.id;
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(() => {
    store = new PairedPutStore('bao');
    const registry = app.get<SecretStoreRegistry>(SECRET_STORE_REGISTRY);
    // The app's own registry, so the clean-up of a repo delete reaches this store too.
    vi.spyOn(registry, 'storeFor').mockReturnValue(store);
    vi.spyOn(registry, 'storeById').mockReturnValue(store);
    const tx = app.get<ITransactionManager>(TRANSACTION_MANAGER);
    const forge = { checkAccess: async () => ({ username: 'sync-bot', expiresAt: null }) };
    repository = new PrismaCiTargetRepository(tx, app.get<PrismaService<PrismaClient>>(PrismaService));
    const direct = new GitLabSyncTokenService(
      repository,
      app.get(FleetReposService),
      app.get(GitLabRepoCredentials),
      forge as unknown as GitLabCiVariablesClient,
      registry,
      app.get(SecretValueCleaner),
      new StoredValueWriter(registry, app.get(SecretValueCleaner), tx),
    );
    // Writes need the context a request would give them.
    service = asTestActor(direct, { type: 'USER', id: 'user-1' });
  });

  afterEach(() => vi.restoreAllMocks());

  /** A connected GitLab repo. The job tokens are opaque here: this spec never reads them. */
  const createRepo = async (): Promise<string> => {
    sequence += 1;
    const repo = await db.fleetRepo.create({
      data: {
        projectId, provider: 'gitlab', host: 'https://gitlab.example.com', owner: 'group', name: `app-${sequence}`,
        defaultBranch: 'main', createdById: 'user-1',
      },
    });
    await db.fleetRepoGitlabCredential.create({
      data: {
        repoId: repo.id, gitlabProjectId: sequence, encryptedReadToken: 'opaque', encryptedWriteToken: 'opaque',
        readTokenUserId: 1, readTokenUsername: 'reader', writeTokenUserId: 2, writeTokenUsername: 'writer',
        writeTokenIsBot: true,
      },
    });
    return repo.id;
  };
  const rowOf = (repoId: string) => db.fleetRepoCiCredential.findUnique({ where: { repoId } });
  const remove = (repoId: string) =>
    asTestActor(app.get(FleetReposService), { type: 'USER', id: 'user-1' }).remove('user-1', repoId);

  it('saves the token in the store and only metadata in the row', async () => {
    const repoId = await createRepo();

    await service.save('user-1', repoId, 'sentinel-sync-token-first');

    const row = await rowOf(repoId);
    expect(row).toMatchObject({ storeId: 'bao', username: 'sync-bot', invalidAt: null, updatedById: 'user-1' });
    expect(JSON.stringify(row)).not.toContain('sentinel-sync-token');
    expect(store.keys()).toEqual([row?.storeKey]);
    await expect(service.resolve(repoId)).resolves.toEqual({ token: 'sentinel-sync-token-first', storeKey: row?.storeKey });
  });

  it('replaces the token, removes the old value and clears the invalid mark', async () => {
    const repoId = await createRepo();
    await service.save('user-1', repoId, 'sentinel-sync-token-first');
    const before = (await rowOf(repoId))?.storeKey;
    const savedAt = (await rowOf(repoId))?.savedAt;
    await service.markInvalid(repoId, before as string);
    await expect(service.status(repoId)).resolves.toMatchObject({ invalid: true, savedAt });

    await service.save('user-1', repoId, 'sentinel-sync-token-second');

    const row = await rowOf(repoId);
    expect(row?.storeKey).not.toBe(before);
    expect(row?.invalidAt).toBeNull();
    expect(store.keys()).toEqual([row?.storeKey]);
    await expect(service.resolve(repoId)).resolves.toEqual({ token: 'sentinel-sync-token-second', storeKey: row?.storeKey });

    // A refusal of the replaced token arriving late says nothing about the new one.
    await service.markInvalid(repoId, before as string);
    await expect(service.status(repoId)).resolves.toMatchObject({ invalid: false });
  });

  it.each(['first', 'replacing'])('leaves exactly one value when two %s saves run at once', async (kind) => {
    for (let round = 0; round < 10; round += 1) {
      const repoId = await createRepo();
      if (kind === 'replacing') await service.save('user-1', repoId, 'sentinel-sync-token-before');
      const earlier = store.keys().length - (kind === 'replacing' ? 1 : 0);
      store.pairNextPuts();

      await Promise.all(['sentinel-sync-token-left', 'sentinel-sync-token-right'].map((token) => service.save('user-1', repoId, token)));

      const own = store.keys().filter((key) => key.includes(repoId));
      expect(own).toEqual([(await rowOf(repoId))?.storeKey]);
      expect(store.keys()).toHaveLength(earlier + 1);
    }
  }, 60_000);

  it('removes the token and its row on remove', async () => {
    const repoId = await createRepo();
    await service.save('user-1', repoId, 'sentinel-sync-token-first');

    await service.remove(repoId);

    expect(await rowOf(repoId)).toBeNull();
    expect(store.keys()).toEqual([]);
    await expect(service.status(repoId)).resolves.toBeNull();
  });

  it('removes the value of a deleted repo', async () => {
    const repoId = await createRepo();
    const other = await createRepo();
    await service.save('user-1', repoId, 'sentinel-sync-token-first');
    await service.save('user-1', other, 'sentinel-sync-token-other');

    await remove(repoId);

    expect(await rowOf(repoId)).toBeNull();
    expect(store.keys()).toEqual([(await rowOf(other))?.storeKey]);
  });

  /** True once another session waits for a lock while writing the credential table. */
  const awaitsCredentialLock = async (): Promise<boolean> => {
    const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"FleetRepoCiCredential"%'`;
    return waiting > 0;
  };

  it.each(['first', 'replacing'])('leaves no value when a %s save races the repo deletion', async (kind) => {
    const repoId = await createRepo();
    if (kind === 'replacing') await service.save('user-1', repoId, 'sentinel-sync-token-before');
    const repos = app.get<IFleetRepoRepository>(FLEET_REPO_REPOSITORY);
    const deleteRow = repos.delete.bind(repos);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    vi.spyOn(repos, 'delete').mockImplementation(async (id) => {
      held = true;
      await gate;
      await deleteRow(id);
    });
    try {
      const deletion = remove(repoId);
      await vi.waitFor(() => expect(held).toBe(true));
      // The deletion holds the repo row; the save has passed its checks and waits to write.
      const save = service.save('user-1', repoId, 'sentinel-sync-token-late')
        .then(() => 'saved', (error: { prefix?: string }) => error.prefix);
      await vi.waitFor(async () => expect(await awaitsCredentialLock()).toBe(true), { timeout: 5_000 });
      release();

      await deletion;
      expect(await save).toBe('fleet.repos');
    } finally {
      release();
    }

    expect(await rowOf(repoId)).toBeNull();
    expect(store.keys()).toEqual([]);
  });

  it.each(['first', 'replacing'])('leaves no value when the repo deletion arrives during a %s save', async (kind) => {
    const repoId = await createRepo();
    if (kind === 'replacing') await service.save('user-1', repoId, 'sentinel-sync-token-before');
    const upsert = repository.upsertCredential.bind(repository);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let holdingPid: number | undefined;
    vi.spyOn(repository, 'upsertCredential').mockImplementation(async (data) => {
      const row = await upsert(data);
      // Read through the save's own transaction: this is the backend the deletion has to wait for.
      holdingPid = await backendPid(app.get<PrismaService<PrismaClient>>(PrismaService).client);
      await gate;
      return row;
    });
    try {
      const save = service.save('user-1', repoId, 'sentinel-sync-token-late');
      await vi.waitFor(() => expect(holdingPid).toBeDefined());
      const deletion = remove(repoId);
      await waitForBlockedWrite(db, holdingPid as number, deletion, 'the repo delete');
      release();

      await save;
      await deletion;
    } finally {
      release();
    }

    expect(await db.fleetRepo.count({ where: { id: repoId } })).toBe(0);
    expect(await rowOf(repoId)).toBeNull();
    expect(store.keys()).toEqual([]);
  });
});
