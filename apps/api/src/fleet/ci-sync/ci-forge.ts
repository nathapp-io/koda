/**
 * What the two forge clients of CI sync share. A forge's answer can hold the value or a token, so a failure
 * leaves a client as one fixed word: no message, body or cause from below travels with it.
 */
import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import type { CiDestination, CiSyncFailure } from './ci-target.domain';

export interface CiForgeClient {
  exists(target: CiDestination, deadline: number): Promise<{ exists: boolean; updatedAt: Date | null }>;
  put(target: CiDestination, value: string, options: { replace: boolean }, deadline: number): Promise<{ updatedAt: Date | null }>;
  /** A missing copy is success. */
  remove(target: CiDestination, deadline: number): Promise<void>;
}

export class CiSyncError extends Error {
  constructor(
    readonly failure: CiSyncFailure,
    /** Of a failed `put`: false only when the forge holds nothing of this write. */
    readonly leftBehind = true,
    /** Of a failed `put`: false only when no request that changes the forge was sent. */
    readonly writeSent = true,
    /** A write was sent and the forge gave no clear answer to it: it may still apply it. */
    readonly unsettled = leftBehind && writeSent,
  ) {
    super(failure);
    this.name = 'CiSyncError';
  }
}

const REASON_FAILURES: Partial<Record<RepoCheckReason, CiSyncFailure>> = {
  app_permissions_insufficient: 'permission_missing',
  app_not_installed: 'permission_missing',
  provider_unreachable: 'provider_unreachable',
};

/** Runs one client operation; whatever it throws comes out as a `CiSyncError`. */
export async function asCiSync<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof CiSyncError) throw error;
    const failure = error instanceof RepoCheckException ? REASON_FAILURES[error.reason] : undefined;
    throw new CiSyncError(failure ?? 'provider_error');
  }
}

/** What a client notes of the writes of one operation, for the failure it may end in. */
export interface WriteLog {
  /** Whether anything of the writes may be on the forge. Once true, a write counts as sent. */
  left(behind: boolean): void;
  /** A write request is about to leave. Call the answer with the status the forge gave it. */
  sending(): (status: number) => void;
}

/** A status that says what became of a write. A 408 or a server error does not. */
const isClear = (status: number): boolean => status < 500 && status !== 408;

/** Runs one `put` or `remove` and says with its failure what its writes may have done. */
export function asCiWrite<T>(operation: (log: WriteLog) => Promise<T>): Promise<T> {
  let leftBehind = false;
  let writeSent = false;
  let unanswered = 0;
  const log: WriteLog = {
    left: (behind) => {
      leftBehind = behind;
      writeSent ||= behind;
    },
    sending: () => {
      unanswered += 1;
      return (status) => {
        if (isClear(status)) unanswered -= 1;
      };
    },
  };
  return asCiSync(() => operation(log)).catch((error: CiSyncError) => {
    throw new CiSyncError(error.failure, leftBehind, writeSent, unanswered > 0);
  });
}

/** An answer that says the forge took nothing. A 408 does not: the request may have arrived. */
export const isRefused = (status: number): boolean => status >= 400 && status < 500 && status !== 408;

/** What a request may still take of an absolute deadline. Nothing left means no request. */
export function remainingMs(deadline: number): number {
  const left = Math.floor(deadline - Date.now());
  if (left <= 0) throw new CiSyncError('provider_unreachable');
  return left;
}

/** Gives up on work that takes no timeout of its own. A late failure of that work is still handled. */
export async function beforeDeadline<T>(work: () => Promise<T>, deadline: number): Promise<T> {
  const left = remainingMs(deadline);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new CiSyncError('provider_unreachable')), left);
  });
  try {
    return await Promise.race([work(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export const isSuccess = (status: number): boolean => status >= 200 && status < 300;

const STATUS_FAILURES: Readonly<Record<number, CiSyncFailure>> = {
  401: 'token_invalid',
  403: 'permission_missing',
  404: 'destination_missing',
};

export function failForStatus(status: number): never {
  throw new CiSyncError(STATUS_FAILURES[status] ?? 'provider_error');
}

/** One path segment taken from data. A dot segment survives encoding and would rewrite the path. */
export function pathSegment(value: string): string {
  if (value === '.' || value === '..') throw new CiSyncError('destination_missing');
  return encodeURIComponent(value);
}
