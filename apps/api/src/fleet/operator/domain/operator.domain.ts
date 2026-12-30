import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { ATTENTION_KINDS, type AttentionItem, type AttentionKind, type Severity } from '../../dashboard/dashboard.types';

/** The repository token, wired in `OperatorModule` (US-003). */
export const OPERATOR_REPOSITORY = Symbol('OPERATOR_REPOSITORY');

/** US-002: a check is one attention kind; its id is the kind. */
export const OPERATOR_CHECK_IDS: readonly AttentionKind[] = ATTENTION_KINDS;

/** US-005: whether an untrusted id names a check, and which one. */
export function isOperatorCheckId(id: string): id is AttentionKind {
  return (OPERATOR_CHECK_IDS as readonly string[]).includes(id);
}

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

/** US-004: which findings a read asks for — the ones still open, or the ones already closed. */
export const FINDING_STATES = ['open', 'closed'] as const;
export type FindingState = (typeof FINDING_STATES)[number];

/**
 * US-004: one finding as a read answers it. `projectSlug` is the project's slug of today, never the
 * one the check stored in the evidence; a finding without a project has none.
 */
export interface OperatorFindingRecord {
  id: string;
  checkId: AttentionKind;
  severity: Severity;
  openedAt: Date;
  lastSeenAt: Date;
  closedAt: Date | null;
  closeReason: CloseReason | null;
  projectId: string | null;
  projectSlug: string | null;
  /** The AttentionItem as the check last answered it. */
  evidence: AttentionItem;
}

/** US-004: which findings a page holds. */
export interface OperatorFindingFilter {
  state: FindingState;
  /** Only this project's findings; a finding without a project is left out. */
  projectId?: string;
}

/** US-004: a project that has a stored finding. */
export interface OperatorFindingProject {
  id: string;
  slug: string;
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
  /** Permanently removes findings closed strictly before the supplied cutoff. */
  purgeClosed(before: Date): Promise<number>;
  /** US-004: how many findings of each check are open; a check with none has no entry. */
  countOpenFindings(): Promise<Map<string, number>>;
  /** US-004: the projects that have a stored finding, by slug; a deleted project is left out. */
  listFindingProjects(): Promise<OperatorFindingProject[]>;
  /** US-004: a page of findings, in the order the state asks for; a deleted project's are left out. */
  findFindingPage(filter: OperatorFindingFilter, page: IPageOption): Promise<IPageResult<OperatorFindingRecord>>;
}
