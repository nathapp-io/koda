import { randomBytes } from 'node:crypto';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { SecretLevel } from '../../config/secret-stores.config';

/**
 * Secret metadata domain. A row says which store holds a secret's value and under what key; koda's
 * database holds no value and no ciphertext. The Prisma mapping lives in `prisma-secret.repository.ts`.
 */
export const SECRET_REPOSITORY = Symbol('SECRET_REPOSITORY');

/** `Secret.scope` values. A String column: Prisma enums are not used (common/enums.ts rule). */
export const SECRET_SCOPES = ['GLOBAL', 'PROJECT', 'REPO'] as const;
export type SecretScope = (typeof SECRET_SCOPES)[number];

/** How a secret's value may reach a job; stored as a JSON array of these names. */
export const SECRET_DELIVERIES = ['JOB_VARIABLE', 'MASKED_VARIABLE', 'CI_SECRET'] as const;
export type SecretDelivery = (typeof SECRET_DELIVERIES)[number];

export const SECRET_NAME_MAX_LENGTH = 128;
export const SECRET_VALUE_MAX_LENGTH = 16384;

/** One shape for every secret, so adding a job-variable delivery later never needs a rename. */
const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The deliveries that can be chosen now. */
export const AVAILABLE_DELIVERIES: readonly SecretDelivery[] = ['JOB_VARIABLE'];

const DELIVERIES_BY_LEVEL: Readonly<Record<SecretLevel, readonly SecretDelivery[]>> = {
  LOW: ['JOB_VARIABLE'],
  STANDARD: ['MASKED_VARIABLE', 'CI_SECRET'],
  HIGH: [],
};

export function deliveriesAllowedFor(level: SecretLevel): readonly SecretDelivery[] {
  return DELIVERIES_BY_LEVEL[level];
}

/**
 * Job variables a secret may not take, besides the `KODA_` and `NAX_` prefixes. The forge ones are the
 * runner's credential variables (`apps/runner/src/credentials/credential-env.ts`).
 */
export const RESERVED_JOB_VARIABLE_NAMES: readonly string[] = [
  'PATH',
  'HOME',
  'NODE_OPTIONS',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'GL_TOKEN',
];
const RESERVED_JOB_VARIABLE_PREFIXES: readonly string[] = ['KODA_', 'NAX_'];
/** The one prefixed name a job is meant to receive from a secret. */
const ALLOWED_PREFIXED_NAME = 'KODA_API_KEY';

/** `shape` for a name no secret may have; `reserved` for one a job variable may not use. */
export function jobVariableNameProblem(name: string): 'shape' | 'reserved' | null {
  if (name.length > SECRET_NAME_MAX_LENGTH || !SECRET_NAME_PATTERN.test(name)) return 'shape';
  if (name === ALLOWED_PREFIXED_NAME) return null;
  const reserved =
    RESERVED_JOB_VARIABLE_NAMES.includes(name) ||
    RESERVED_JOB_VARIABLE_PREFIXES.some((prefix) => name.startsWith(prefix));
  return reserved ? 'reserved' : null;
}

/** A new store key for one version of a value; the random part keeps two writers apart. */
export function newStoreKey(level: SecretLevel, secretId: string, version: number): string {
  return `${level.toLowerCase()}/${secretId}/${version}-${randomBytes(4).toString('hex')}`;
}

/** Where one value lives: what a best-effort delete needs, and nothing of the value. */
export interface SecretValueRef {
  secretId: string;
  storeId: string;
  storeKey: string;
}

/** Hard cap on one page of secrets (api-data rule: a management list is a bounded read). */
export const SECRET_PAGE_SIZE_MAX = 200;

export interface Secret {
  id: string;
  scope: SecretScope;
  /** Computed from `scope`: `global`, `project:<projectId>` or `repo:<repoId>`. */
  scopeKey: string;
  projectId: string | null;
  /** A REPO row carries its repo's project in `projectId` as well, which the project list reads. */
  repoId: string | null;
  name: string;
  /** Fixed at creation. */
  level: SecretLevel;
  deliveries: SecretDelivery[];
  /** The store that holds the current value. */
  storeId: string;
  /** Opaque key of the current value in that store. */
  storeKey: string;
  version: number;
  createdById: string;
  updatedById: string;
  disabledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewSecret {
  /** Supplied by the caller, so the store key can be built before the insert. */
  id: string;
  scope: SecretScope;
  projectId?: string | null;
  repoId?: string | null;
  name: string;
  level: SecretLevel;
  deliveries: SecretDelivery[];
  storeId: string;
  storeKey: string;
  createdById: string;
}

export interface SecretPatch {
  scope?: SecretScope;
  projectId?: string | null;
  repoId?: string | null;
  deliveries?: SecretDelivery[];
  storeId?: string;
  storeKey?: string;
  version?: number;
  updatedById?: string;
  disabledAt?: Date | null;
}

export interface ISecretRepository {
  findById(id: string): Promise<Secret | null>;
  /** Locks the row for the lifetime of the caller's transaction, then returns its current version. */
  lockById(id: string): Promise<Secret | null>;
  /** The project a fleet repo belongs to, or null when there is no such repo. */
  findRepoProject(repoId: string): Promise<string | null>;
  /** One bounded page of GLOBAL rows. */
  listGlobal(page: IPageOption): Promise<IPageResult<Secret>>;
  /** One bounded page of a project's own scopes: its PROJECT rows and the REPO rows of its repos. */
  listForProject(projectId: string, page: IPageOption): Promise<IPageResult<Secret>>;
  /** Throws P2002 on a duplicate (scopeKey, name). */
  insert(data: NewSecret): Promise<Secret>;
  /**
   * Answers the updated row, or null when the row no longer exists. A scope change recomputes
   * `scopeKey` and throws P2002 when the name is taken at the target scope.
   */
  patch(id: string, patch: SecretPatch): Promise<Secret | null>;
  /** Hard-deletes one row; true when a row was deleted. */
  remove(id: string): Promise<boolean>;
  /** The values of a repo's REPO rows, at most 1000 of them. */
  listValueRefsOfRepo(repoId: string): Promise<SecretValueRef[]>;
  /** How many rows of `level` are held by a store other than `boundStoreId`. */
  countOffBoundStore(level: SecretLevel, boundStoreId: string): Promise<number>;
}
