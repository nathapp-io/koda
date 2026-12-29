import { ATTENTION_KINDS, type AttentionItem, type AttentionKind } from '../../dashboard/dashboard.types';

/** The repository token, wired in `OperatorModule` (US-003). */
export const OPERATOR_REPOSITORY = Symbol('OPERATOR_REPOSITORY');

/** US-002: a check is one attention kind; its id is the kind. */
export const OPERATOR_CHECK_IDS: readonly AttentionKind[] = ATTENTION_KINDS;

/** What a run ended with. */
export const CHECK_OUTCOMES = ['ok', 'partial', 'failed'] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

/** Why a finding closed: the condition ended, or the check was switched off. */
export const CLOSE_REASONS = ['cleared', 'check_off'] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];

/** One check's row. A check without a row is on and has never run. */
export interface OperatorCheckRecord {
  id: string;
  enabled: boolean;
  lastRunAt: Date | null;
  lastOutcome: CheckOutcome | null;
}

/**
 * US-002: the operator's stored findings. Deliberately not an `AbstractPrismaRepository`: every method
 * is a filtered write or raw SQL over the partial unique index that keeps one open finding per key.
 */
export interface IOperatorRepository {
  listChecks(): Promise<OperatorCheckRecord[]>;
  /** Creates the row when it is missing, as bookkeeping, locks it until the transaction ends, and answers it. */
  lockCheck(id: AttentionKind): Promise<OperatorCheckRecord>;
  /** Creates the row when it is missing. */
  saveRun(id: AttentionKind, now: Date, outcome: CheckOutcome): Promise<void>;
  setEnabled(id: AttentionKind, enabled: boolean): Promise<void>;
  findOpen(id: AttentionKind): Promise<Array<{ id: string; key: string }>>;
  /** Opens or refreshes one finding per item, in one statement. */
  saveSeen(id: AttentionKind, items: readonly AttentionItem[], now: Date): Promise<void>;
  /** Closes those of the ids that are still open and answers how many. */
  close(ids: readonly string[], now: Date, reason: CloseReason): Promise<number>;
}
