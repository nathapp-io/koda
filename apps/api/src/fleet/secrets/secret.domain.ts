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
  /** How many rows of `level` are held by a store other than `boundStoreId`. */
  countOffBoundStore(level: SecretLevel, boundStoreId: string): Promise<number>;
}
