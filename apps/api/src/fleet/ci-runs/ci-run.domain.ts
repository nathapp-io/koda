/**
 * The repository token, wired in `CiRunsCoreModule`. It is private to the module that provides it: the
 * core module exports services only, and `CiRunsModule` provides the repository again for itself.
 */
export const CI_RUN_REPOSITORY = Symbol('CI_RUN_REPOSITORY');

/** What stopped a run from being rerun. `failure` is a job that really failed, `cancelled` a person. */
export const CI_RUN_BLOCKED_BY = ['failure', 'cancelled'] as const;
export type CiRunBlockedBy = (typeof CI_RUN_BLOCKED_BY)[number];

/** The note GitHub leaves on a job that hit its own time limit. */
const TIMEOUT_NOTE = 'The job has exceeded the maximum execution time of';
/** The note GitHub leaves on a run a person stopped. */
const CANCELED_BY_PERSON_NOTE = 'The run was canceled by';

/** One job of a run as the classification reads it: what it concluded, when, and what its notes say. */
export interface CiRunJob {
  name: string;
  conclusion: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  /** The messages of the job's check-run annotations, in the order GitHub gave them. */
  notes: readonly string[];
}

/** What a run's jobs say about it: which jobs hit their time limit, and what else stopped the run. */
export interface CiRunClassification {
  /** The names of the timed-out jobs, in the order the jobs came. Empty when none ran out of time. */
  timedOutJobs: string[];
  blockedBy: CiRunBlockedBy | null;
}

/** One stored CI run as a read answers it. */
export interface CiRunRecord {
  id: string;
  repoId: string;
  /** The run's id on GitHub; unique within its repository. */
  runId: string;
  workflow: string;
  prNumber: number;
  headSha: string;
  url: string;
  /** The names of the jobs that hit their time limit; empty for a run that failed for another reason. */
  timedOutJobs: string[];
  blockedBy: CiRunBlockedBy | null;
  /** When the run last changed on GitHub. */
  endedAt: Date;
  attempt: number;
  status: string;
  conclusion: string | null;
  /** When koda asked GitHub to rerun the failed jobs; null until then, and it never goes back. */
  rerunRequestedAt: Date | null;
  /** When the row stopped being followed; null while it is open. */
  clearedAt: Date | null;
  createdAt: Date;
}

/** US-006: one stored CI run that ran out of time, as the dashboard's check reads it. */
export interface CiTimeout {
  id: string;
  projectId: string;
  projectSlug: string;
  /** `owner/name` of the repository. */
  repo: string;
  workflow: string;
  prNumber: number;
  url: string;
  /** The names of the jobs that hit their time limit; never empty. */
  jobs: string[];
  blockedBy: CiRunBlockedBy | null;
  /** When the run last changed on GitHub; the `since` of the item. */
  endedAt: Date;
  attempt: number;
  status: string;
  conclusion: string | null;
}

/** What the poller stores for a run that ended badly at its first attempt. */
export interface NewCiRun {
  repoId: string;
  runId: string;
  workflow: string;
  prNumber: number;
  headSha: string;
  url: string;
  timedOutJobs: readonly string[];
  blockedBy: CiRunBlockedBy | null;
  endedAt: Date;
  attempt: number;
  status: string;
  conclusion: string | null;
  /** Set when the run is stored only to be known: no job of it ran out of time, so nothing follows it. */
  clearedAt: Date | null;
}

/** What a later read of an open row's run stores about it. */
export interface CiRunSeenPatch {
  attempt: number;
  status: string;
  conclusion: string | null;
}

/** One row of a batched `updateSeenMany`: the row and what its run now says about it. */
export interface CiRunSeenUpdate extends CiRunSeenPatch {
  id: string;
}

/**
 * A run's own association on GitHub: the repository its head commit lives in, and the pull requests it
 * belongs to. A run list is keyed by the commit alone, so this is what tells two runs of one commit apart.
 */
export interface CiRunAssociation {
  /** `owner/name` of the run's head repository; null when GitHub names none. */
  headRepoFullName: string | null;
  /** The pull requests the run belongs to; empty when GitHub names none. */
  prNumbers: readonly number[];
}

/**
 * US-004/US-007: whether a run is this pull request's run of this repository. A fork's pull request and a
 * closed pull request can share a head commit with the pull request being read, so the run's own head
 * repository and pull request association decide — never the commit it was found by. A run that names no
 * pull request, or more than one, is ambiguous and belongs to none of them.
 */
export function runBelongsToPullRequest(run: CiRunAssociation, repoFullName: string, prNumber: number): boolean {
  if (run.headRepoFullName === null) return false;
  if (run.headRepoFullName.toLowerCase() !== repoFullName.toLowerCase()) return false;
  const numbers = new Set(run.prNumbers);
  return numbers.size === 1 && numbers.has(prNumber);
}

/** One page of the watched repositories, by id: `afterId` is the last id of the page before, or null. */
export interface WatchedRepoPage {
  afterId: string | null;
  take: number;
}

/** One page of the open rows of a repository: `after` is the last row of the page before, or null. */
export interface OpenRowsPage {
  after: { endedAt: Date; id: string } | null;
  take: number;
}

/** The page a read answers when its caller does not choose one: every read is bounded either way. */
export const FIRST_WATCHED_REPO_PAGE: Readonly<WatchedRepoPage> = Object.freeze({ afterId: null, take: 100 });
export const FIRST_OPEN_ROWS_PAGE: Readonly<OpenRowsPage> = Object.freeze({ after: null, take: 200 });

/** A repository the poller watches: its switch for CI rerun is on, and it is a GitHub repository. */
export interface WatchedCiRepo {
  id: string;
  projectId: string;
  owner: string;
  name: string;
  /** The GitHub App installation of the repository; it always has one, or it is not watched. */
  githubInstallationId: bigint;
  /** When the switch was turned on; a run updated before it is not watched. */
  enabledAt: Date | null;
  /** When a pass last looked at this repository; null until the first one ends. */
  checkedAt: Date | null;
}

/** US-007: one stored run with the repository data its rerun needs to be prepared, claimed and sent. */
export interface CiRerunRow {
  id: string;
  projectId: string;
  owner: string;
  name: string;
  /** The GitHub App installation of the repository; null for a repository koda cannot mint a token for. */
  githubInstallationId: bigint | null;
  /** The repository's switch: off means no rerun, whatever the row says. */
  ciRerun: boolean;
  runId: string;
  workflow: string;
  prNumber: number;
  headSha: string;
  url: string;
  /** The names of the jobs that hit their time limit; empty for a run that failed for another reason. */
  timedOutJobs: string[];
  blockedBy: CiRunBlockedBy | null;
  attempt: number;
  /** When the run last changed on GitHub: a row is only reported while it ended after the switch was turned on. */
  endedAt: Date;
  /** When the repository's switch was last turned on; null while it is off. */
  ciRerunEnabledAt: Date | null;
  /** Whether the run's project was soft-deleted: a deleted project is not watched and nothing is rerun for it. */
  projectDeleted: boolean;
  /** When koda asked GitHub to rerun the failed jobs; null until then, and it never goes back. */
  rerunRequestedAt: Date | null;
  clearedAt: Date | null;
}

/**
 * US-007: whether a stored row may be claimed for a rerun. A row that was cleared, is at a second attempt,
 * has no timed-out job, carries a `blockedBy`, was claimed before, or whose repository has the switch off is
 * left alone. Nor may a row be claimed whose run ended before the switch was turned on (the enablement
 * window the dashboard reports), or whose project was deleted. The claim and the read that prepares it
 * apply this same rule.
 */
export function canClaimCiRerun(row: CiRerunRow): boolean {
  return row.clearedAt === null
    && row.attempt === 1
    && row.timedOutJobs.length > 0
    && row.blockedBy === null
    && row.rerunRequestedAt === null
    && row.ciRerun
    && row.ciRerunEnabledAt !== null
    && row.endedAt.getTime() > row.ciRerunEnabledAt.getTime()
    && !row.projectDeleted;
}

/** US-009: how a rerun ended, as what the poller stored says — never as a call to GitHub says. */
export type CiRerunOutcome = 'passed' | 'failed_again' | 'superseded' | 'not_rerun';

/** US-009: what a read of one stored run says about the rerun of it: the row, its repository and its project. */
export interface CiRerunOutcomeRow {
  attempt: number;
  status: string;
  conclusion: string | null;
  /** When the row stopped being followed; null while it is open. */
  clearedAt: Date | null;
  /** The repository's switch: off means the run is not followed any more. */
  ciRerun: boolean;
  /** When a pass last looked at the repository; null until one did. */
  ciCheckedAt: Date | null;
  /** Whether the run's project was soft-deleted. */
  projectDeleted: boolean;
}

/** US-009: how long after its start a repository must have been looked at again for `not_rerun`. */
const RERUN_SETTLE_MS = 5 * 60_000;
/** How long a pending rerun waits for a repository koda cannot read any more before it is given up. */
const RERUN_UNREAD_MS = 24 * 60 * 60_000;

/**
 * US-009: what the stored run makes of a pending rerun, the spec's rows applied in their order; null leaves
 * the action pending for a later run. A second attempt that finished decides first, so a rerun that passed or
 * failed is that answer whatever the poller did with the row afterwards; only then does the row no longer
 * being followed supersede it. A missing conclusion is not `cancelled`, so it counts as the second attempt
 * having failed.
 */
export function rerunOutcomeOf(row: CiRerunOutcomeRow | null, startedAt: Date): CiRerunOutcome | null {
  if (row !== null && row.attempt > 1 && row.status === 'completed' && row.conclusion === 'success') return 'passed';
  if (row !== null && row.attempt > 1 && row.status === 'completed' && row.conclusion !== 'cancelled') {
    return 'failed_again';
  }
  // Nothing of the run is followed any more: it is gone, it was cleared, or its repository opted out.
  if (row === null || row.clearedAt !== null || !row.ciRerun || row.projectDeleted) return 'superseded';
  // A second attempt that ran out of time again, or that a person stopped while the row was still followed.
  if (row.attempt > 1 && row.status === 'completed') return 'failed_again';
  // Still at the first attempt, and the repository was looked at five minutes on: the rerun never ran.
  if (row.attempt === 1 && row.ciCheckedAt !== null
    && row.ciCheckedAt.getTime() - startedAt.getTime() >= RERUN_SETTLE_MS) return 'not_rerun';
  return null;
}

/**
 * Whether the repository of a pending rerun was not read for a day, because the GitHub App was removed for example.
 * Also true right after koda itself was down for a day, so the caller waits for the poller before it gives up.
 */
export function isRerunUnread(row: CiRerunOutcomeRow | null, startedAt: Date, now: Date): boolean {
  const lastNews = Math.max(startedAt.getTime(), row?.ciCheckedAt?.getTime() ?? 0);
  return now.getTime() - lastNews >= RERUN_UNREAD_MS;
}

/**
 * The stored CI runs of the watched repositories. Deliberately not an `AbstractPrismaRepository`, like
 * `PrismaOperatorRepository`: every method is a filtered read, a conditional insert or a bookkeeping write.
 * The stories that read rows for the check, the claim and the outcome add their own methods to it.
 */
export interface ICiRunRepository {
  /**
   * One page of the repositories to watch — `ciRerun` on, GitHub, an installation and a project that is
   * not deleted — by id, strictly after `page.afterId`, at most `page.take` of them.
   */
  listWatchedRepos(page?: WatchedRepoPage): Promise<WatchedCiRepo[]>;
  /**
   * US-006: whether a watched repository of the scope was last looked at strictly before `checkedBefore`
   * (`ciCheckedAt`, else `ciRerunEnabledAt`). `projectId: null` is the global dashboard. Bounded: one row.
   */
  staleWatchedRepoExists(projectId: string | null, checkedBefore: Date): Promise<boolean>;
  /**
   * The watched repository locked for the rest of the caller's transaction; null when it is no longer
   * watched (switch off, not GitHub, no installation, or its project deleted).
   */
  lockWatchedRepo(repoId: string): Promise<WatchedCiRepo | null>;
  /**
   * One page of the rows of one repository that are still followed — those without `clearedAt` — oldest
   * end first, at most `page.take` of them.
   */
  findOpen(repoId: string, page?: OpenRowsPage): Promise<CiRunRecord[]>;
  /** Which of the supplied run ids already have a row in that repository. */
  knownRunIds(repoId: string, runIds: readonly string[]): Promise<string[]>;
  /** Inserts a row; answers false, changing nothing, when the run already has one. */
  insert(row: NewCiRun): Promise<boolean>;
  /** Inserts a batch of rows in bounded statements; a run that already has one is skipped. */
  insertMany(rows: readonly NewCiRun[]): Promise<void>;
  /** Stores the attempt, status and conclusion of a run that was read again. */
  updateSeen(id: string, seen: CiRunSeenPatch): Promise<void>;
  /** Stores the attempt, status and conclusion of a batch of runs in bounded statements. */
  updateSeenMany(updates: readonly CiRunSeenUpdate[]): Promise<void>;
  /** Stops following those rows, stamping them with the same moment. */
  clear(ids: readonly string[], now: Date): Promise<void>;
  /** Stamps the repository as looked at, so a pass that stalled can be told apart. */
  markChecked(repoId: string, now: Date): Promise<void>;
  /** Permanently removes the rows cleared strictly before the supplied cutoff; answers how many went. */
  pruneCleared(before: Date): Promise<number>;
  /**
   * US-006: the open rows with a timed-out job whose repository has the switch on and a project that is
   * not deleted, whose `endedAt` is after the repository's `ciRerunEnabledAt`, oldest first, at most
   * `limit` of them. `projectId: null` is the global dashboard.
   */
  listTimeouts(projectId: string | null, limit: number): Promise<CiTimeout[]>;
  /** US-007: the row and its repository's rerun data; null when no such row exists. */
  findRerunRow(id: string): Promise<CiRerunRow | null>;
  /**
   * US-007: the same row locked for the rest of the caller's transaction, with its repository row locked
   * first — the order the switch write and a poll pass take — so a concurrent disable is serialised with the
   * claim and the repository data read here is the committed current one. Null when no such row exists.
   */
  lockRerunRow(id: string): Promise<CiRerunRow | null>;
  /** US-007: stores when koda asked GitHub to rerun the row's failed jobs. */
  markRerunRequested(id: string, now: Date): Promise<void>;
  /** Takes the stamp of `requestedAt` back, and only that one: GitHub did not take the request. */
  releaseRerunRequest(id: string, requestedAt: Date): Promise<void>;
  /** US-009: what the stored run says about the rerun of it; null when no such row exists. */
  findOutcomeRow(id: string): Promise<CiRerunOutcomeRow | null>;
}

const hasNoteStartingWith = (job: CiRunJob, prefix: string): boolean =>
  job.notes.some((note) => note.startsWith(prefix));

/** A job that passed its time limit is either `timed_out`, or `cancelled` with the time-limit note. */
const timedOut = (job: CiRunJob): boolean =>
  job.conclusion === 'timed_out'
  || (job.conclusion === 'cancelled' && hasNoteStartingWith(job, TIMEOUT_NOTE));

/** The latest end of the timed-out jobs; null when none of them says when it ended. */
function lastTimeoutEnd(jobs: readonly CiRunJob[]): Date | null {
  let last: Date | null = null;
  for (const job of jobs) {
    if (job.completedAt !== null && (last === null || job.completedAt.getTime() > last.getTime())) {
      last = job.completedAt;
    }
  }
  return last;
}

/**
 * US-003: what a run's jobs say about it. A job that ran out of time never failed by itself; the jobs that
 * depend on it fail afterwards, so a failure job is only another reason the run could not be rerun when it
 * started before the last of the timed-out jobs ended (or never started at all). A person who stopped the
 * run is reported ahead of it.
 */
export function classifyCiRun(jobs: readonly CiRunJob[]): CiRunClassification {
  const timedOutJobs = jobs.filter(timedOut);
  if (timedOutJobs.length === 0) return { timedOutJobs: [], blockedBy: null };
  const names = timedOutJobs.map((job) => job.name);
  if (jobs.some((job) => hasNoteStartingWith(job, CANCELED_BY_PERSON_NOTE))) {
    return { timedOutJobs: names, blockedBy: 'cancelled' };
  }
  const lastEnd = lastTimeoutEnd(timedOutJobs);
  const blocked = jobs.some((job) => job.conclusion === 'failure' && (
    job.startedAt === null
    || (lastEnd !== null && job.startedAt.getTime() < lastEnd.getTime())
  ));
  return { timedOutJobs: names, blockedBy: blocked ? 'failure' : null };
}
