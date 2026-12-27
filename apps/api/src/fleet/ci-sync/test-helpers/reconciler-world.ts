/**
 * The reconciler over in-memory collaborators, for specs: the target and secret rows, a repo of each
 * provider, the value store and two recorded fake forges whose calls can be held open.
 */
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { vi } from 'vitest';
import type { AuditRecordInput, AuditRecorder } from '../../../audit/audit-recorder.service';
import { FleetActivityService } from '../../activity/fleet-activity.service';
import type { FleetActivityEntry, IFleetActivityRepository } from '../../activity/domain/fleet-activity.domain';
import type { GitLabRepoCredentials } from '../../git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../../git-broker/repo-check.exception';
import type { FleetReposService, FlowRepo } from '../../repos/fleet-repos.service';
import type { ISecretRepository, Secret } from '../../secrets/secret.domain';
import { InMemorySecretValueStore } from '../../secrets/store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from '../../secrets/store/test-helpers/static-secret-store-registry';
import { CiSyncError, type CiForgeClient } from '../ci-forge';
import {
  environmentLookupFor,
  nameLookupFor,
  type CiCredential,
  type CiDestination,
  type CiTarget,
  type ICiTargetRepository,
} from '../ci-target.domain';
import { CiTargetReconciler } from '../ci-target.reconciler';
import type { GitHubCiSecretsClient } from '../github-ci-secrets.client';
import type { GitLabCiVariablesClient } from '../gitlab-ci-variables.client';
import type { GitLabSyncTokenService } from '../gitlab-sync-token.service';

export const VALUE = 'sentinel-value-0123456789';
export const SYNC_TOKEN = 'sentinel-sync-token-one';
export const PUSHED_AT = new Date('2027-01-02T03:04:05.000Z');
const CREATED_AT = new Date('2020-01-01T00:00:00.000Z');

type ForgeOperation = 'exists' | 'put' | 'remove';

export interface ForgeCall {
  op: ForgeOperation;
  target: CiDestination;
  value?: string;
  replace?: boolean;
  deadline: number;
}

/** A call held open: `entered` resolves when the forge is reached, and it answers once released. */
export interface Hold {
  entered: Promise<void>;
  release(): void;
}

/** Holds copies by destination name; fails or waits where a spec says so. */
export class FakeForgeClient implements CiForgeClient {
  readonly copies = new Map<string, string>();
  readonly calls: ForgeCall[] = [];
  private readonly failures = new Map<ForgeOperation, unknown[]>();
  private readonly holds = new Map<ForgeOperation, Array<() => Promise<void>>>();

  failNext(op: ForgeOperation, error: unknown): void {
    this.failures.set(op, [...(this.failures.get(op) ?? []), error]);
  }

  holdNext(op: ForgeOperation): Hold {
    let enter: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.holds.set(op, [...(this.holds.get(op) ?? []), () => { enter(); return released; }]);
    return { entered, release };
  }

  ops(): ForgeOperation[] {
    return this.calls.map((call) => call.op);
  }

  async exists(target: CiDestination, deadline: number) {
    await this.reach({ op: 'exists', target, deadline });
    return { exists: this.copies.has(target.name), updatedAt: null };
  }

  async put(target: CiDestination, value: string, { replace }: { replace: boolean }, deadline: number) {
    await this.reach({ op: 'put', target, value, replace, deadline });
    this.copies.set(target.name, value);
    return { updatedAt: target.kind === 'GITLAB_PROJECT' ? null : PUSHED_AT };
  }

  async remove(target: CiDestination, deadline: number) {
    await this.reach({ op: 'remove', target, deadline });
    this.copies.delete(target.name);
  }

  private async reach(call: ForgeCall): Promise<void> {
    this.calls.push(call);
    await this.holds.get(call.op)?.shift()?.();
    const failure = this.failures.get(call.op)?.shift();
    if (failure) throw failure;
  }
}

export class FakeCiTargetRepository {
  readonly rows = new Map<string, CiTarget>();
  readonly credentials = new Map<string, CiCredential>();

  async findById(id: string): Promise<CiTarget | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  lockById(id: string): Promise<CiTarget | null> {
    return this.findById(id);
  }

  async patch(id: string, patch: Partial<CiTarget>): Promise<CiTarget | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    this.rows.set(id, { ...row, ...patch, updatedAt: new Date() });
    return this.findById(id);
  }

  async remove(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async claimLease(id: string, now: Date, until: Date): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || (row.leaseUntil !== null && row.leaseUntil >= now)) return false;
    this.rows.set(id, { ...row, leaseUntil: until });
    return true;
  }

  async releaseLease(id: string, until: Date): Promise<void> {
    const row = this.rows.get(id);
    if (row && row.leaseUntil?.getTime() === until.getTime()) this.rows.set(id, { ...row, leaseUntil: null });
  }

  async findCredential(repoId: string): Promise<CiCredential | null> {
    return this.credentials.get(repoId) ?? null;
  }
}

export interface ReconcilerWorldOptions {
  /** A real GitLab client in place of the recorded fake, and the server it talks to. */
  gitlab?: { client: CiForgeClient; apiBase: string };
}

export function reconcilerWorld(options: ReconcilerWorldOptions = {}) {
  const targets = new FakeCiTargetRepository();
  const secrets = new Map<string, Secret>();
  const repos = new Map<string, FlowRepo>();
  const connected = new Set<string>();
  const github = new FakeForgeClient();
  const gitlab = new FakeForgeClient();
  const store = new InMemorySecretValueStore('bao');
  const registry = new StaticSecretStoreRegistry([store], { STANDARD: 'bao' });
  const activity: FleetActivityEntry[] = [];
  const audit: AuditRecordInput[] = [];

  const repo = (id: string, provider: 'github' | 'gitlab'): FlowRepo => ({
    id, projectId: 'project-1', owner: 'acme', name: id, defaultBranch: 'main', provider,
    githubInstallationId: provider === 'github' ? 7n : null,
    host: provider === 'github' ? 'https://github.com' : 'https://gitlab.example.com',
    fixAllowUnprotected: false, projectDeleted: false,
  });
  repos.set('app', repo('app', 'github'));
  repos.set('lab', repo('lab', 'gitlab'));
  connected.add('lab');
  targets.credentials.set('lab', {
    repoId: 'lab', storeId: 'bao', storeKey: 'sync-key-1', username: 'bot', expiresAt: null, invalidAt: null,
    savedAt: CREATED_AT, updatedById: 'user-1',
  });

  const syncTokens = {
    resolve: vi.fn(async (repoId: string) => {
      const row = targets.credentials.get(repoId);
      if (!row) throw new CiSyncError('token_missing');
      return { token: SYNC_TOKEN, storeKey: row.storeKey };
    }),
    markInvalid: vi.fn(async (_repoId: string, _storeKey: string) => undefined),
  };
  const gitlabCredentials = {
    targetOf: async ({ id }: { id: string }) => {
      if (!connected.has(id)) throw new RepoCheckException('gitlab_credentials_missing');
      return { apiBase: options.gitlab?.apiBase ?? 'https://gitlab.example.com/api/v4', projectId: 41 };
    },
  };
  const txManager = {
    run: <T>(fn: () => Promise<T>) => fn(),
    getClient: () => undefined,
    isInTransaction: () => true,
  } as ITransactionManager;

  const reconciler = new CiTargetReconciler(
    targets as unknown as ICiTargetRepository,
    { findById: async (id: string) => secrets.get(id) ?? null } as unknown as ISecretRepository,
    { findFlowRepo: async (id: string) => repos.get(id) ?? null } as unknown as FleetReposService,
    github as unknown as GitHubCiSecretsClient,
    (options.gitlab?.client ?? gitlab) as unknown as GitLabCiVariablesClient,
    gitlabCredentials as unknown as GitLabRepoCredentials,
    syncTokens as unknown as GitLabSyncTokenService,
    registry,
    txManager,
    new FleetActivityService({
      create: async (entry: FleetActivityEntry) => { activity.push(entry); },
    } as unknown as IFleetActivityRepository),
    { record: async (entry: AuditRecordInput) => { audit.push(entry); } } as unknown as AuditRecorder,
  );

  /** Stores the value of `version` and answers the secret row that points at it. */
  const putSecret = async (value: string, patch: Partial<Secret> = {}): Promise<Secret> => {
    const current = secrets.get(patch.id ?? 'secret-1');
    const version = patch.version ?? (current ? current.version + 1 : 1);
    const storeKey = `standard/${patch.id ?? 'secret-1'}/${version}`;
    await store.put(storeKey, value);
    const row: Secret = {
      id: 'secret-1', scope: 'GLOBAL', scopeKey: 'global', projectId: null, repoId: null, name: 'DEPLOY_VALUE',
      level: 'STANDARD', deliveries: ['CI_SECRET'], maskHosts: [], storeId: 'bao', storeKey, version,
      createdById: 'user-1', updatedById: 'user-1', disabledAt: null,
      createdAt: CREATED_AT, updatedAt: CREATED_AT,
      ...current,
      ...patch,
      ...{ version, storeKey },
    };
    secrets.set(row.id, row);
    return row;
  };

  const addTarget = (patch: Partial<CiTarget> = {}): CiTarget => {
    const kind = patch.kind ?? 'GITHUB_REPO';
    const environment = patch.environment ?? (kind === 'GITLAB_PROJECT' ? '*' : '');
    const name = patch.name ?? 'DEPLOY_VALUE';
    const row: CiTarget = {
      id: 'target-1', secretId: 'secret-1', repoId: kind === 'GITLAB_PROJECT' ? 'lab' : 'app',
      protected: false, replaceExisting: false, managed: false, revision: 1, removing: false,
      syncedVersion: null, syncedRevision: null, syncedAt: null, forgeUpdatedAt: null,
      lastError: null, lastErrorAt: null, failedRevision: null, failingSince: null, globalSecret: false,
      leaseUntil: null, createdById: 'user-1', createdAt: CREATED_AT, updatedAt: CREATED_AT,
      ...patch,
      kind, environment, name,
      environmentLookup: environmentLookupFor(kind, environment),
      nameLookup: nameLookupFor(kind, name),
    };
    targets.rows.set(row.id, row);
    return row;
  };

  /** The stored target, or null once its row is gone. */
  const target = (id = 'target-1'): CiTarget | null => targets.rows.get(id) ?? null;
  const change = (patch: Partial<CiTarget>, id = 'target-1'): void => {
    const row = targets.rows.get(id);
    if (row) targets.rows.set(id, { ...row, revision: row.revision + 1, ...patch });
  };

  return {
    reconciler, targets, secrets, repos, connected, github, gitlab, store, syncTokens, activity, audit,
    putSecret, addTarget, target, change,
  };
}

export type ReconcilerWorld = ReturnType<typeof reconcilerWorld>;
