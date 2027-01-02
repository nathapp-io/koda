import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';

/** The repository token, wired in `OperatorModule` (US-003). */
export const OPERATOR_ACTION_REPOSITORY = Symbol('OPERATOR_ACTION_REPOSITORY');

/**
 * US-003: what the operator does, and the id of each action's switch. US-008 adds the CI rerun;
 * operator-leftovers US-013 adds the stop of a finished job's leftovers.
 */
export const OPERATOR_ACTION_KINDS = ['stop_job', 'restart_runner', 'rerun_ci', 'stop_leftovers'] as const;
export type OperatorActionKind = (typeof OPERATOR_ACTION_KINDS)[number];

/** US-011: whether the text names one of the operator's actions. */
export function isOperatorActionKind(id: string): id is OperatorActionKind {
  return (OPERATOR_ACTION_KINDS as readonly string[]).includes(id);
}

/**
 * US-003: how an action ended. `not_stopped`, `not_restarted`, `failed_again` and `not_rerun` are the
 * failures, and `pending` is the only outcome without a `finishedAt`. US-008 adds the CI rerun's four;
 * operator-leftovers US-013 adds the two of a stop of leftovers.
 */
export const OPERATOR_ACTION_OUTCOMES = [
  'pending', 'stopped', 'ended', 'not_stopped', 'restarted', 'not_restarted',
  'passed', 'failed_again', 'not_rerun', 'superseded', 'cleaned', 'not_cleaned',
] as const;
export type OperatorActionOutcome = (typeof OPERATOR_ACTION_OUTCOMES)[number];

/**
 * US-003: the outcomes that are failures; US-008 adds the two of a rerun that did not end in `passed`, and
 * US-013 the `not_cleaned` of a stop of leftovers.
 */
export const FAILED_OPERATOR_ACTION_OUTCOMES: readonly OperatorActionOutcome[] = [
  'not_stopped', 'not_restarted', 'failed_again', 'not_rerun', 'not_cleaned',
];

/** US-003: an outcome that settles an action — everything but `pending`. */
export type SettledOperatorActionOutcome = Exclude<OperatorActionOutcome, 'pending'>;

/** US-003: what a stop of a silent job recorded when it started. */
export interface StopJobEvidence {
  /** How long the job had been silent then. */
  silentSec: number;
  /** The job's lease epoch then; the key of the action names it too. */
  leaseEpoch: number;
  /** `<owner>/<name>` of the job's repo. */
  repo: string;
  /** Who asked for the job: the one the stop is reported to. */
  requestedById: string;
  requestedByType: 'USER' | 'AGENT';
}

/** US-003: what a restart of a runner recorded when it started. */
export interface RestartRunnerEvidence {
  /** How many cancels of that runner were ignored then. */
  ignoredCancels: number;
  /** The runner's boot id then: a different one after the restart is what settles it. */
  bootId: string;
}

/**
 * US-008: what the rerun of a CI run recorded when it started — the run it reruns and the jobs it
 * asked GitHub to try again. Nothing of the token: it is never stored.
 */
export interface RerunCiEvidence {
  /** `owner/name` of the repository. */
  repo: string;
  prNumber: number;
  /** The run's page on GitHub. */
  url: string;
  /** The names of the jobs that hit their time limit. */
  jobs: string[];
}

/**
 * operator-leftovers US-013: what a stop of a finished job's leftover processes recorded when it started —
 * the runner that reported them, the attempt the report belongs to, the repo, and what the report held.
 * Nothing of a process's own environment: the count and the program names alone.
 */
export interface StopLeftoversEvidence {
  /** The runner the stop was queued on; the one that reported the leftovers. */
  runnerId: string;
  runnerName: string;
  /** The job's lease epoch then; the key of the action names it too. */
  leaseEpoch: number;
  /** `<owner>/<name>` of the job's repo. */
  repo: string;
  /** How many leftover processes the report named. */
  processes: number;
  /** The programs of those processes, as the report named them. */
  programs: string[];
}

/**
 * stop_job: silentSec, leaseEpoch, repo, requestedById, requestedByType. restart_runner: ignoredCancels,
 * bootId. rerun_ci: repo, prNumber, url, jobs. stop_leftovers: runnerId, runnerName, leaseEpoch, repo,
 * processes, programs.
 */
export type OperatorActionEvidence =
  | StopJobEvidence
  | RestartRunnerEvidence
  | RerunCiEvidence
  | StopLeftoversEvidence;

/** US-003: one stored action as a read answers it. */
export interface OperatorActionRecord {
  id: string;
  kind: OperatorActionKind;
  /** The dedup key of the action: `<kind>:<subjectId>:<what>`, and `rerun_ci:<row id>` for a CI rerun. */
  key: string;
  subjectId: string;
  subjectName: string;
  projectId: string | null;
  /** The slug of the project of today; null for an action without a project. */
  projectSlug: string | null;
  evidence: OperatorActionEvidence;
  outcome: OperatorActionOutcome;
  startedAt: Date;
  finishedAt: Date | null;
}

/** US-003: what a started action stores. It is `pending` until it settles. */
export interface NewOperatorAction {
  kind: OperatorActionKind;
  key: string;
  subjectId: string;
  subjectName: string;
  projectId: string | null;
  evidence: OperatorActionEvidence;
  startedAt: Date;
}

/** US-003: which actions a page holds. */
export interface OperatorActionFilter {
  /** Only this project's actions; an action without a project is left out. */
  projectId?: string;
}

/** US-003: one action's switch. A kind without a row is on. */
export interface OperatorActionSwitchRecord {
  id: OperatorActionKind;
  enabled: boolean;
}

/**
 * US-003: the operator's actions and their switches. Deliberately not an `AbstractPrismaRepository`,
 * like `IOperatorRepository`: every method is a conditional write, a row lock or a filtered page.
 */
export interface IOperatorActionRepository {
  /** Both kinds in the order of `OPERATOR_ACTION_KINDS`; a kind without a row is on. */
  listSwitches(): Promise<OperatorActionSwitchRecord[]>;
  /**
   * Creates the row when it is missing, as bookkeeping, locks it until the transaction ends and answers
   * whether the switch is on.
   */
  lockSwitch(kind: OperatorActionKind): Promise<boolean>;
  setSwitch(kind: OperatorActionKind, enabled: boolean): Promise<void>;
  /** Inserts a pending action and answers its id, or null when an action with that key exists. */
  create(data: NewOperatorAction): Promise<string | null>;
  /** The pending actions, the oldest first. */
  findPending(limit: number): Promise<OperatorActionRecord[]>;
  /** Settles a pending action; answers false, changing nothing, when it is not pending. */
  finish(id: string, outcome: SettledOperatorActionOutcome, now: Date): Promise<boolean>;
  /** Removes a pending action that never took place, so its key is free again; false when it is not pending. */
  discard(id: string): Promise<boolean>;
  /** The newest start of a restart of that runner; null when the runner was never restarted. */
  lastRestartAt(runnerId: string): Promise<Date | null>;
  /** A page of actions, the newest first; a deleted project's actions are left out. */
  findPage(filter: OperatorActionFilter, page: IPageOption): Promise<IPageResult<OperatorActionRecord>>;
  /** Permanently removes actions finished strictly before the supplied cutoff. */
  purgeFinished(before: Date): Promise<number>;
}
