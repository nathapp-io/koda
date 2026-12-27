/** `SecretsService` over in-memory collaborators, for its unit specs. */
import { Logger } from '@nestjs/common';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { AuditRecorder } from '../../src/audit/audit-recorder.service';
import type { FleetActivityService } from '../../src/fleet/activity/fleet-activity.service';
import type { CiSyncTokenRefReader } from '../../src/fleet/ci-sync/ci-sync-token-ref.reader';
import type { SecretTargetsService } from '../../src/fleet/ci-sync/secret-targets.service';
import { SecretValueCleaner } from '../../src/fleet/secrets/secret-value-cleaner';
import type { ISecretRepository, Secret } from '../../src/fleet/secrets/secret.domain';
import { SecretsService } from '../../src/fleet/secrets/secrets.service';
import { InMemorySecretValueStore } from '../../src/fleet/secrets/store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from '../../src/fleet/secrets/store/test-helpers/static-secret-store-registry';
import { StoredValueWriter } from '../../src/fleet/secrets/stored-value.writer';
import { FakeSecretRepository } from '../../src/fleet/secrets/test-helpers/fake-secret-repository';

export const SENTINEL = 'SENTINEL-7f3a9c';
export const VALUE = 'first-value';

export const validation = (property: string) => ({
  prefix: 'fleet.secrets.validation',
  args: { [property]: 'invalid', property },
});

export const refusal = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
};

/** A secret with no CI target. */
export const targets = {
  hasTargets: async () => false,
  hasTargetsOutside: async () => false,
  touch: async () => undefined,
  markForRemoval: async () => undefined,
  drop: async () => 0,
  counts: async () => new Map(),
};

/** Fresh collaborators. Call it inside `beforeEach`: it spies on the logger. */
export function secretsServiceHarness() {
  const store = new InMemorySecretValueStore('bao');
  const other = new InMemorySecretValueStore('bao-two');
  const repository = new FakeSecretRepository();
  const activity = { record: vi.fn().mockResolvedValue(undefined) };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const log = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
    vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
  );
  const syncTokens = { countOutsideStore: vi.fn().mockResolvedValue(0) };

  /** Puts the rows back when the work throws, as a rolled-back transaction would. */
  const rollingBack = async <T>(fn: () => Promise<T>): Promise<T> => {
    const before = [...repository.rows];
    try {
      return await fn();
    } catch (error) {
      repository.rows.clear();
      before.forEach(([id, row]) => repository.rows.set(id, row));
      throw error;
    }
  };
  /** `commitLost`: a connection that drops during COMMIT, so the work is applied and the caller sees an error. */
  const tx = { commitLost: false };
  const txManager = {
    run: async <T>(fn: () => Promise<T>) => {
      if (!tx.commitLost) return rollingBack(fn);
      await fn();
      throw new Error('connection lost');
    },
  } as unknown as ITransactionManager;

  let service: SecretsService;
  const build = (bindings: ConstructorParameters<typeof StaticSecretStoreRegistry>[1]): SecretsService => {
    const registry = new StaticSecretStoreRegistry([store, other], bindings);
    const secrets = repository as unknown as ISecretRepository;
    const cleaner = new SecretValueCleaner(registry, secrets);
    service = new SecretsService(
      secrets,
      registry,
      cleaner,
      activity as unknown as FleetActivityService,
      new StoredValueWriter(registry, cleaner, txManager),
      audit as unknown as AuditRecorder,
      targets as unknown as SecretTargetsService,
      syncTokens as unknown as CiSyncTokenRefReader,
    );
    return service;
  };
  build({ LOW: 'bao', STANDARD: 'bao' });

  /** A GLOBAL secret, made through the service built last. */
  const create = (overrides: Partial<Parameters<SecretsService['createGlobal']>[1]> = {}) =>
    service.createGlobal('user-1', { name: 'DEPLOY_VALUE', level: 'LOW', value: VALUE, ...overrides });
  const rowOf = (id: string): Secret => {
    const row = repository.rows.get(id);
    if (!row) throw new Error(`no row ${id}`);
    return row;
  };

  return {
    store, other, repository, activity, audit, log, warn: log[1], syncTokens, tx, txManager, build, create, rowOf,
    service: (): SecretsService => service,
  };
}
