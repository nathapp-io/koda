import { Inject, Injectable, Logger } from '@nestjs/common';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';
import {
  DELIVERABLE_ROWS_MAX,
  JOB_VARIABLE_LIMITS,
  JOB_VARIABLE_SCOPES_MAX,
  jobVariableNameProblem,
  SECRET_REPOSITORY,
  type ISecretRepository,
  type JobVariableScope,
  type Secret,
  type SecretScope,
} from './secret.domain';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from './store/secret-store-registry';
import { describeStoreError } from './store/secret-value-store';

export interface ResolvedJobVariable {
  secretId: string;
  name: string;
  version: number;
  scope: SecretScope;
  value: string;
}

export type JobVariableResolution =
  | { ok: true; variables: ResolvedJobVariable[] }
  | { ok: false; reason: 'store_unavailable' | 'limit_exceeded' };

/** One row's read. `failed` carries what may be logged of it, never a value. */
type ValueRead =
  | { kind: 'value'; variable: ResolvedJobVariable }
  | { kind: 'dropped' }
  | { kind: 'failed'; secretId: string; storeId: string; detail: string };

/** How many values are read from the stores at once. */
const READ_CONCURRENCY = 8;

/**
 * The most one resolution may take, both passes together. It runs inside a runner's sync request, so a slow
 * store must not hold up that runner's other answers.
 */
const RESOLVE_BUDGET_MS = 15_000;

/** How far one resolution got: whether its time is spent, and how many values it still has to read. */
interface Budget {
  expired: boolean;
  unread: number;
}

/** A listed row was gone or had changed when it was read, so another row may now apply to its name. */
const OUTDATED = 'outdated';

const UNAVAILABLE: JobVariableResolution = { ok: false, reason: 'store_unavailable' };

/** Which of two rows of one name wins: the narrower scope. */
const PRECEDENCE: Readonly<Record<SecretScope, number>> = { GLOBAL: 0, PROJECT: 1, REPO: 2 };

function pickByName(rows: readonly Secret[]): Secret[] {
  const byName = new Map<string, Secret>();
  for (const row of rows) {
    const held = byName.get(row.name);
    if (!held || PRECEDENCE[row.scope] > PRECEDENCE[held.scope]) byName.set(row.name, row);
  }
  return [...byName.values()];
}

/** Whether a row read again may still be handed to a job of `scope`. */
function isStillDeliverable(row: Secret, scope: JobVariableScope): boolean {
  if (row.disabledAt !== null || row.level !== 'LOW' || !row.deliveries.includes('JOB_VARIABLE')) return false;
  if (row.scope === 'PROJECT') return row.projectId === scope.projectId;
  if (row.scope === 'REPO') return scope.repoId !== null && row.repoId === scope.repoId;
  return true;
}

function toVariable({ id, name, version, scope }: Secret, value: string): ValueRead {
  return { kind: 'value', variable: { secretId: id, name, version, scope, value } };
}

/**
 * The job variables of a scope. A value is only ever in `ResolvedJobVariable.value`: it is neither logged
 * nor kept here. Store calls can be slow, so no transaction is opened here and no method may be called
 * inside one.
 */
@Injectable()
export class JobVariableReader {
  private readonly logger = new Logger(JobVariableReader.name);

  constructor(
    @Inject(SECRET_REPOSITORY) private readonly repository: ISecretRepository,
    @Inject(SECRET_STORE_REGISTRY) private readonly registry: SecretStoreRegistry,
  ) {}

  /**
   * Every variable of the scope or none: one value that cannot be read fails the whole resolution, and so does
   * running out of time. Reads in flight by then are left to finish and their results discarded.
   */
  async resolve(scope: JobVariableScope): Promise<JobVariableResolution> {
    const budget: Budget = { expired: false, unread: 0 };
    let timer: NodeJS.Timeout | undefined;
    const spent = new Promise<JobVariableResolution>((settle) => {
      timer = setTimeout(() => {
        budget.expired = true;
        this.logger.warn(`job variables not resolved: out of time with ${budget.unread} variables not read`);
        settle(UNAVAILABLE);
      }, RESOLVE_BUDGET_MS);
    });
    try {
      return await Promise.race([this.resolveWithin(scope, budget), spent]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Precedence is applied to the listed rows before any value is read, so a row that goes meanwhile may uncover
   * another of its name: the scope is listed and read once more, and only once.
   */
  private async resolveWithin(scope: JobVariableScope, budget: Budget): Promise<JobVariableResolution> {
    const first = await this.resolvePass(scope, budget);
    if (first !== OUTDATED) return first;
    const second = await this.resolvePass(scope, budget);
    if (second !== OUTDATED) return second;
    this.logger.warn('job variables not resolved: secrets changed during both reads');
    return UNAVAILABLE;
  }

  private async resolvePass(
    scope: JobVariableScope,
    budget: Budget,
  ): Promise<JobVariableResolution | typeof OUTDATED> {
    const listed = await this.repository.listDeliverable(scope);
    // A read cut off at its bound may miss rows, so it is never answered as a list.
    if (listed.length >= DELIVERABLE_ROWS_MAX) return { ok: false, reason: 'limit_exceeded' };

    const rows = pickByName(listed.filter((row) => this.hasUsableName(row)));
    if (rows.length > JOB_VARIABLE_LIMITS.perJob) return { ok: false, reason: 'limit_exceeded' };

    budget.unread = rows.length;
    const variables: ResolvedJobVariable[] = [];
    for (let start = 0; start < rows.length; start += READ_CONCURRENCY) {
      // The answer has already been given: nothing more is read for it.
      if (budget.expired) return UNAVAILABLE;
      const batch = rows.slice(start, start + READ_CONCURRENCY);
      const reads = await Promise.all(
        batch.map(async (row) => {
          const read = await this.readValue(row, scope);
          if (read.kind === 'value') budget.unread -= 1;
          return read;
        }),
      );
      if (budget.expired) return UNAVAILABLE;
      for (const read of reads) {
        if (read.kind === 'failed') {
          this.logger.warn(
            `job variables not resolved: secret ${read.secretId} on store ${read.storeId}: ${read.detail}`,
          );
          return UNAVAILABLE;
        }
        if (read.kind === 'value') variables.push(read.variable);
      }
      if (reads.some((read) => read.kind === 'dropped')) return OUTDATED;
    }

    const bytes = variables.reduce((total, variable) => total + Buffer.byteLength(variable.value, 'utf8'), 0);
    if (bytes > JOB_VARIABLE_LIMITS.totalBytes) return { ok: false, reason: 'limit_exceeded' };
    return { ok: true, variables };
  }

  /** Metadata only, no store call: the scopes holding a variable, as `providerScopeLookupKey` keys. */
  async hasAny(scopes: ReadonlyArray<JobVariableScope>): Promise<Set<string>> {
    if (scopes.length > JOB_VARIABLE_SCOPES_MAX) {
      throw new Error(`hasAny takes at most ${JOB_VARIABLE_SCOPES_MAX} scopes`);
    }
    const listed = await this.repository.listDeliverableNames(scopes);
    return new Set(
      listed
        .filter(({ names }) => names.some((name) => jobVariableNameProblem(name) === null))
        .map(({ scope }) => providerScopeLookupKey(scope)),
    );
  }

  private hasUsableName(row: Secret): boolean {
    if (jobVariableNameProblem(row.name) === null) return true;
    this.logger.warn(`secret ${row.id} is not delivered: its name may not be a job variable`);
    return false;
  }

  /** An absent value is a rotation, a change or a delete since the rows were listed: the row is read once more. */
  private async readValue(row: Secret, scope: JobVariableScope): Promise<ValueRead> {
    const first = await this.readStore(row);
    if (first !== null) return first;

    const current = await this.repository.findById(row.id);
    if (!current || !isStillDeliverable(current, scope)) return { kind: 'dropped' };

    const second = await this.readStore(current);
    return second ?? { kind: 'failed', secretId: current.id, storeId: current.storeId, detail: 'value absent' };
  }

  /** Null when the store holds no value under the row's key. */
  private async readStore(row: Secret): Promise<ValueRead | null> {
    const failed = (detail: string): ValueRead => ({
      kind: 'failed',
      secretId: row.id,
      storeId: row.storeId,
      detail,
    });
    const store = this.registry.storeById(row.storeId);
    if (!store) return failed('store not configured');
    try {
      const value = await store.get(row.storeKey);
      return value === null ? null : toVariable(row, value);
    } catch (error) {
      return failed(describeStoreError(error));
    }
  }
}
