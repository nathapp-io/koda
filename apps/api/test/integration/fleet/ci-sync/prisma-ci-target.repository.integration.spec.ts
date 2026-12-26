/**
 * Persistence of CI targets and of a repo's sync credential. Neither table holds a value or a token.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-sync/prisma-ci-target.repository.integration.spec.ts
 */
import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { resetDb } from '../../../helpers/reset-db';
import { createTestPrismaClient } from '../../../helpers/test-prisma';
import { canRunDbTests } from '../../../helpers/test-environment';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { isUniqueViolation } from '../../../../src/common/utils/prisma-errors';
import { PrismaCiTargetRepository } from '../../../../src/fleet/ci-sync/prisma-ci-target.repository';
import {
  CI_TARGET_LIST_MAX,
  type CiCredential,
  type NewCiTarget,
} from '../../../../src/fleet/ci-sync/ci-target.domain';

const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('CI target repository (PG)', () => {
  let prisma: PrismaClient;
  let repository: PrismaCiTargetRepository;
  let repoId: string;
  let otherRepoId: string;
  let secretId: string;
  let sequence = 0;

  const createRepo = async (projectId: string, name: string): Promise<string> => {
    const repo = await prisma.fleetRepo.create({
      data: {
        projectId,
        provider: 'github',
        owner: 'example',
        name,
        defaultBranch: 'main',
        createdById: 'user-1',
      },
    });
    return repo.id;
  };
  const createSecret = async (): Promise<string> => {
    sequence += 1;
    const secret = await prisma.secret.create({
      data: {
        scope: 'GLOBAL',
        scopeKey: 'global',
        name: `DEPLOY_VALUE_${sequence}`,
        level: 'STANDARD',
        deliveries: ['CI_SECRET'],
        storeId: 'bao',
        storeKey: `key-${sequence}`,
        createdById: 'user-1',
        updatedById: 'user-1',
      },
    });
    return secret.id;
  };
  const target = (overrides: Partial<NewCiTarget> = {}): NewCiTarget => ({
    secretId,
    repoId,
    kind: 'GITHUB_REPO',
    environment: '',
    name: 'DEPLOY_VALUE',
    createdById: 'user-1',
    ...overrides,
  });
  const credential = (overrides: Partial<CiCredential> = {}): CiCredential => ({
    repoId,
    storeId: 'bao',
    storeKey: 'opaque-key',
    username: 'sync-user',
    expiresAt: null,
    invalidAt: null,
    savedAt: new Date('2027-01-01T00:00:00.000Z'),
    updatedById: 'user-1',
    ...overrides,
  });

  beforeAll(async () => {
    await resetDb();
    prisma = createTestPrismaClient();
    repository = new PrismaCiTargetRepository(
      {
        run: <T>(fn: () => Promise<T>) => fn(),
        getClient: () => prisma,
        isInTransaction: () => false,
      } as unknown as ITransactionManager,
      { client: prisma } as unknown as PrismaService<PrismaClient>,
    );
  }, 60000);

  beforeEach(async () => {
    const project = await prisma.project.create({ data: { name: 'CI sync', slug: 'ci-sync', key: 'CIS' } });
    repoId = await createRepo(project.id, 'app');
    otherRepoId = await createRepo(project.id, 'other');
    secretId = await createSecret();
  });

  afterEach(async () => {
    await prisma?.secretCiTarget.deleteMany();
    await prisma?.secret.deleteMany();
    await prisma?.project.deleteMany();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('inserts with the column defaults and reads the row back', async () => {
    const inserted = await repository.insert(target({ name: 'Deploy_Value' }));

    const expected = {
      id: expect.any(String),
      secretId,
      repoId,
      kind: 'GITHUB_REPO',
      environment: '',
      environmentLookup: '',
      name: 'Deploy_Value',
      nameLookup: 'DEPLOY_VALUE',
      protected: false,
      replaceExisting: false,
      managed: false,
      revision: 1,
      removing: false,
      syncedVersion: null,
      syncedRevision: null,
      syncedAt: null,
      forgeUpdatedAt: null,
      lastError: null,
      lastErrorAt: null,
      failedRevision: null,
      failingSince: null,
      globalSecret: false,
      leaseUntil: null,
      createdById: 'user-1',
      createdAt: expect.any(Date),
      updatedAt: expect.any(Date),
    };
    expect(inserted).toEqual(expected);
    expect(await repository.findById(inserted.id)).toEqual(expected);
    expect(await repository.lockById(inserted.id)).toEqual(expected);
  });

  it('stores the GitLab flags it is given', async () => {
    const inserted = await repository.insert(
      target({ kind: 'GITLAB_PROJECT', environment: '*', protected: true, replaceExisting: true }),
    );

    expect(inserted).toMatchObject({ environment: '*', protected: true, replaceExisting: true });
  });

  it('answers nothing for a row that does not exist', async () => {
    expect(await repository.findById('missing')).toBeNull();
    expect(await repository.lockById('missing')).toBeNull();
    expect(await repository.patch('missing', { removing: true })).toBeNull();
    expect(await repository.remove('missing')).toBe(false);
  });

  it('patches the sync state and leaves the destination alone', async () => {
    const { id } = await repository.insert(target({ replaceExisting: true }));
    const at = new Date('2027-01-01T00:00:00.000Z');

    const patched = await repository.patch(id, {
      replaceExisting: false,
      managed: true,
      revision: 2,
      removing: true,
      syncedVersion: 3,
      syncedAt: at,
      forgeUpdatedAt: at,
      lastError: 'already_exists',
      lastErrorAt: at,
    });

    expect(patched).toMatchObject({
      name: 'DEPLOY_VALUE',
      replaceExisting: false,
      managed: true,
      revision: 2,
      removing: true,
      syncedVersion: 3,
      syncedAt: at,
      forgeUpdatedAt: at,
      lastError: 'already_exists',
      lastErrorAt: at,
    });
    expect(await repository.patch(id, { lastError: null, lastErrorAt: null })).toMatchObject({
      lastError: null,
      lastErrorAt: null,
      syncedVersion: 3,
    });
  });

  it('removes one row', async () => {
    const { id } = await repository.insert(target());

    expect(await repository.remove(id)).toBe(true);
    expect(await repository.findById(id)).toBeNull();
  });

  it('lists the targets of one secret, at most the list bound', async () => {
    const otherSecretId = await createSecret();
    await repository.insert(target({ secretId: otherSecretId, name: 'ELSEWHERE' }));
    await prisma.secretCiTarget.createMany({
      data: Array.from({ length: CI_TARGET_LIST_MAX + 1 }, (_, index) => ({
        secretId,
        repoId,
        kind: 'GITHUB_REPO',
        name: `VALUE_${index}`,
        nameLookup: `VALUE_${index}`,
        createdById: 'user-1',
      })),
    });

    const listed = await repository.listBySecret(secretId);

    expect(listed).toHaveLength(CI_TARGET_LIST_MAX);
    expect(listed.every((row) => row.secretId === secretId)).toBe(true);
    expect(await repository.listBySecret(otherSecretId)).toEqual([expect.objectContaining({ name: 'ELSEWHERE' })]);
  });

  it('lists a secret\'s targets oldest first', async () => {
    const newer = await repository.insert(target({ name: 'NEWER' }));
    const older = await repository.insert(target({ name: 'OLDER' }));
    await prisma.secretCiTarget.update({
      where: { id: newer.id },
      data: { createdAt: new Date('2027-01-02T00:00:00.000Z') },
    });
    await prisma.secretCiTarget.update({
      where: { id: older.id },
      data: { createdAt: new Date('2027-01-01T00:00:00.000Z') },
    });

    expect((await repository.listBySecret(secretId)).map((row) => row.name)).toEqual(['OLDER', 'NEWER']);
  });

  it('refuses a second GitHub target whose name differs only in case', async () => {
    await repository.insert(target({ name: 'Foo' }));

    const error = await repository.insert(target({ name: 'FOO' })).catch((caught: unknown) => caught);

    expect(isUniqueViolation(error, 'nameLookup')).toBe(true);
  });

  it('keeps GitLab names that differ only in case apart', async () => {
    const gitlab = { kind: 'GITLAB_PROJECT', environment: '*' } as const;

    await repository.insert(target({ ...gitlab, name: 'Foo' }));
    await repository.insert(target({ ...gitlab, name: 'FOO' }));

    expect(await repository.listBySecret(secretId)).toHaveLength(2);
  });

  it('refuses a second target in a GitHub environment whose name differs only in case', async () => {
    const environment = { kind: 'GITHUB_ENVIRONMENT', name: 'FOO' } as const;
    const first = await repository.insert(target({ ...environment, environment: 'Prod' }));

    const error = await repository.insert(target({ ...environment, environment: 'prod' }))
      .catch((caught: unknown) => caught);

    expect(isUniqueViolation(error, 'environmentLookup')).toBe(true);
    expect(first).toMatchObject({ environment: 'Prod', environmentLookup: 'prod' });
    expect((await repository.findByDestination(repoId, 'GITHUB_ENVIRONMENT', 'PROD', 'foo'))?.id).toBe(first.id);
  });

  it('keeps the GitLab environment scope as written', async () => {
    const inserted = await repository.insert(target({ kind: 'GITLAB_PROJECT', environment: '*' }));

    expect(inserted).toMatchObject({ environment: '*', environmentLookup: '*' });
    expect((await repository.findByDestination(repoId, 'GITLAB_PROJECT', '*', 'DEPLOY_VALUE'))?.id).toBe(inserted.id);
  });

  it('takes live targets before those being removed, within its bound', async () => {
    await prisma.secretCiTarget.createMany({
      data: Array.from({ length: CI_TARGET_LIST_MAX }, (_, index) => ({
        secretId, repoId, kind: 'GITHUB_REPO', name: `OLD${index}`, nameLookup: `OLD${index}`, removing: true,
        createdAt: new Date('2020-01-01T00:00:00Z'), createdById: 'user-1',
      })),
    });
    const live = await repository.insert(target({ name: 'LIVE' }));

    const listed = await repository.listBySecret(secretId);

    expect(listed).toHaveLength(CI_TARGET_LIST_MAX);
    expect(listed[0]?.id).toBe(live.id);
  });

  it('finds a target by its whole destination', async () => {
    const inRepo = await repository.insert(target({ name: 'Foo' }));
    const inEnvironment = await repository.insert(
      target({ kind: 'GITHUB_ENVIRONMENT', environment: 'production', name: 'Foo' }),
    );
    await repository.insert(target({ repoId: otherRepoId, name: 'Foo' }));

    expect((await repository.findByDestination(repoId, 'GITHUB_REPO', '', 'FOO'))?.id).toBe(inRepo.id);
    expect((await repository.findByDestination(repoId, 'GITHUB_ENVIRONMENT', 'production', 'FOO'))?.id)
      .toBe(inEnvironment.id);
    expect(await repository.findByDestination(repoId, 'GITHUB_ENVIRONMENT', 'staging', 'FOO')).toBeNull();
    expect(await repository.findByDestination(repoId, 'GITLAB_PROJECT', '', 'FOO')).toBeNull();
  });

  it('keeps the targets of a deleted secret, with no secret', async () => {
    const { id } = await repository.insert(target());

    await prisma.secret.delete({ where: { id: secretId } });

    expect(await repository.findById(id)).toMatchObject({ secretId: null, repoId });
  });

  it('answers the project of a repo, and nothing for an unknown one', async () => {
    const repo = await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repoId } });

    expect(await repository.findRepoProject(repoId)).toBe(repo.projectId);
    expect(await repository.findRepoProject('missing')).toBeNull();
  });

  it('lists what the sweep has to queue again, the longest untouched first', async () => {
    const before = new Date('2027-01-01T00:10:00.000Z');
    const old = new Date('2027-01-01T00:00:00.000Z');
    const recent = new Date('2027-01-01T00:20:00.000Z');
    const at = (minute: number) => new Date(`2027-01-01T00:0${minute}:00.000Z`);
    const secretWith = async (data: Record<string, unknown>) => {
      const id = await createSecret();
      await prisma.secret.update({ where: { id }, data });
      return id;
    };
    const disabled = await secretWith({ disabledAt: old });
    const notDelivered = await secretWith({ deliveries: ['MASKED_VARIABLE'] });
    const low = await secretWith({ level: 'LOW' });
    const rotated = await secretWith({ version: 2 });
    const row = async (name: string, data: Record<string, unknown>, updatedAt: Date = old) => {
      const { id } = await repository.insert(target({ name }));
      await prisma.secretCiTarget.update({ where: { id }, data: { ...data, updatedAt } });
      return id;
    };
    const synced = { syncedVersion: 1, syncedRevision: 1 };
    const temporaryError = { lastError: 'store_unavailable', lastErrorAt: old, failedRevision: 1 };
    const ineligible = [['DISABLED', disabled], ['NOT_DELIVERED', notDelivered], ['LOW', low]] as const;

    // Queued: not up to date, or a temporary failure, or a removal not finished.
    const never = await row('NEVER', {}, at(1));
    const olderVersion = await row('OLDER_VERSION', { ...synced, secretId: rotated }, at(2));
    const olderRevision = await row('OLDER_REVISION', { ...synced, revision: 2 }, at(3));
    const temporary = await row('TEMPORARY', { ...synced, ...temporaryError }, at(4));
    const removing = await row('REMOVING', { ...synced, removing: true }, at(5));
    const orphaned = await row('ORPHANED', { ...synced, secretId: null }, at(6));
    const removingDisabled = await row('REMOVING_DISABLED', { removing: true, secretId: disabled }, at(7));
    // A withdrawal that could not finish: its copy is still on the forge.
    const withdrawing = await row('WITHDRAWING', { ...temporaryError, secretId: disabled }, at(8));

    // A withdrawal that died without recording anything.
    const silent: string[] = [];
    for (const [name, id] of ineligible) {
      silent.push(await row(`SILENT_${name}`, { ...synced, syncedVersion: null, secretId: id, managed: true }, at(9)));
    }

    // A disable or a change of delivery whose event was lost, on a row that last failed a write for good.
    const writeOnly = [
      'already_exists', 'value_not_maskable', 'value_too_long', 'hiding_unsupported', 'value_refused',
      'name_reserved', 'project_deleted',
    ];
    const refused = (lastError: string, id: string) => ({
      ...synced, secretId: id, managed: true, lastError, lastErrorAt: old, failedRevision: 1,
    });
    for (const lastError of writeOnly) {
      silent.push(await row(`REFUSED_${lastError}`, refused(lastError, disabled), at(9)));
    }
    silent.push(await row('REFUSED_NOT_DELIVERED', refused('project_deleted', notDelivered), at(9)));

    // Left alone.
    // A removal can fail with these too, so they wait for a person.
    for (const lastError of ['permission_missing', 'token_missing', 'token_invalid', 'destination_missing']) {
      await row(`STUCK_${lastError}`, refused(lastError, disabled));
    }
    await row('REFUSED_RECENT', refused('name_reserved', disabled), recent);
    await row('REFUSED_WITHDRAWN', { ...refused('name_reserved', disabled), managed: false });
    await row('REFUSED_DELIVERED', { ...refused('value_too_long', secretId), revision: 2 });
    await row('WITHDRAWN', { secretId: disabled, managed: false });
    await row('SILENT_RECENT', { secretId: disabled, managed: true }, recent);
    await row('UP_TO_DATE', synced);
    await row('NEVER_RECENT', {}, recent);
    await row('OLDER_RECENT', { ...synced, revision: 2 }, recent);
    await row('PERMANENT', { lastError: 'token_invalid', lastErrorAt: old, failedRevision: 1 });
    await row('PROJECT_DELETED', { ...synced, revision: 2, lastError: 'project_deleted', lastErrorAt: old });
    await row('PERMANENT_OLDER', { ...synced, revision: 2, lastError: 'already_exists', lastErrorAt: old });
    await row('TEMPORARY_RECENT', { ...synced, ...temporaryError, lastErrorAt: recent }, recent);
    await row('REMOVING_RECENT', { removing: true }, recent);
    for (const [name, id] of ineligible) {
      await row(`NEVER_${name}`, { secretId: id });
      await row(`OLDER_${name}`, { ...synced, secretId: id, revision: 2 });
    }

    const listed = await repository.listSweepable(before, 100);

    const expected = [
      never, olderVersion, olderRevision, temporary, removing, orphaned, removingDisabled, withdrawing,
    ];
    expect(listed.slice(0, expected.length)).toEqual(expected.map((id) => ({ id, repoId })));
    // The silent ones share one time of change, so only the set of them is fixed.
    expect(listed.slice(expected.length).map((entry) => entry.id).sort()).toEqual([...silent].sort());
    expect(await repository.listSweepable(before, 2)).toHaveLength(2);
  });

  it('gives a lease to one holder until it is released or has passed', async () => {
    const { id } = await repository.insert(target());
    const now = new Date('2027-01-01T00:00:00.000Z');
    const until = new Date('2027-01-01T00:01:00.000Z');
    const later = new Date('2027-01-01T00:02:00.000Z');

    expect(await repository.claimLease(id, now, until)).toBe(true);
    expect(await repository.claimLease(id, now, later)).toBe(false);
    expect((await repository.findById(id))?.leaseUntil).toEqual(until);

    await repository.releaseLease(id, until);
    expect((await repository.findById(id))?.leaseUntil).toBeNull();
    expect(await repository.claimLease(id, now, until)).toBe(true);
    expect(await repository.claimLease(id, later, new Date('2027-01-01T00:03:00.000Z'))).toBe(true);
  });

  it('does not release a lease another holder has taken since', async () => {
    const { id } = await repository.insert(target());
    const expired = new Date('2027-01-01T00:01:00.000Z');
    const current = new Date('2027-01-01T00:03:00.000Z');
    await repository.claimLease(id, new Date('2027-01-01T00:00:00.000Z'), expired);
    await repository.claimLease(id, new Date('2027-01-01T00:02:00.000Z'), current);

    await repository.releaseLease(id, expired);

    expect((await repository.findById(id))?.leaseUntil).toEqual(current);
  });

  it('claims no lease on a row that does not exist', async () => {
    expect(await repository.claimLease('missing', new Date(), new Date(Date.now() + 60_000))).toBe(false);
  });

  it('writes, replaces and removes the credential of a repo', async () => {
    expect(await repository.findCredential(repoId)).toBeNull();

    const written = await repository.upsertCredential(credential());
    expect(written).toEqual(credential());
    expect(await repository.findCredential(repoId)).toEqual(written);

    const replacement = credential({
      storeKey: 'next-key',
      username: 'next-user',
      expiresAt: new Date('2027-06-01T00:00:00.000Z'),
      invalidAt: new Date('2027-05-01T00:00:00.000Z'),
      updatedById: 'user-2',
    });
    await repository.upsertCredential(replacement);
    expect(await repository.findCredential(repoId)).toEqual(replacement);

    expect(await repository.removeCredential(repoId)).toBe(true);
    expect(await repository.removeCredential(repoId)).toBe(false);
    expect(await repository.findCredential(repoId)).toBeNull();
  });

  it('removes the targets and the credential of a deleted repo', async () => {
    const { id } = await repository.insert(target());
    await repository.upsertCredential(credential());

    await prisma.fleetRepo.delete({ where: { id: repoId } });

    expect(await repository.findById(id)).toBeNull();
    expect(await repository.findCredential(repoId)).toBeNull();
  });

  it('marks the credential holding the key invalid, and does nothing for a repo without one', async () => {
    await repository.upsertCredential(credential());
    const at = new Date('2026-03-04T05:06:07.000Z');

    await repository.markCredentialInvalid(repoId, 'another-key', at);
    expect(await repository.findCredential(repoId)).toMatchObject({ invalidAt: null });

    await repository.markCredentialInvalid(repoId, 'opaque-key', at);
    await repository.markCredentialInvalid(otherRepoId, 'opaque-key', at);

    expect(await repository.findCredential(repoId)).toMatchObject({ invalidAt: at });
    expect(await repository.findCredential(otherRepoId)).toBeNull();
  });

  it('counts the credentials a store other than the given one holds', async () => {
    await repository.upsertCredential(credential());
    await repository.upsertCredential(credential({ repoId: otherRepoId, storeId: 'old-store', storeKey: 'old-key' }));

    expect(await repository.countCredentialsOutsideStore('bao')).toBe(1);
    expect(await repository.countCredentialsOutsideStore('elsewhere')).toBe(2);
  });

  it('locks a credential and answers it, or null', async () => {
    await repository.upsertCredential(credential());

    await prisma.$transaction(async () => {
      await repository.serializeCredentialWrites(repoId);
      expect(await repository.lockCredential(repoId)).toMatchObject({ storeKey: 'opaque-key' });
      expect(await repository.lockCredential(otherRepoId)).toBeNull();
    });
  });
});
