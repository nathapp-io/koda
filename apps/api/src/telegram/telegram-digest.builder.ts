import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { EmailAvailability } from '../email/email-availability';
import type { AttentionKind } from '../fleet/dashboard/dashboard.types';
import { HomeService } from '../home/home.service';
import type { HomeMissionView } from '../home/home.types';
import { PermissionService } from '../permissions/permission.service';
import type { PrincipalRef } from '../permissions/permissions.types';
import { truncate } from '../notifications/notification.types';

/**
 * operator-telegram US-009: what one digest says. `TelegramModule` provides the builder beside the
 * read repository it asks; the dispatcher hands it the link and the period of a `DIGEST` row.
 */

/** The finished states a jobs line names, in the order it names them (spec §What a digest says). */
export const DIGEST_JOB_STATES = ['completed', 'failed', 'escalated', 'crashed', 'cancelled'] as const;
export type DigestJobState = (typeof DIGEST_JOB_STATES)[number];

/** Where a jobs or missions read looks: the projects a user holds the key in, or every live project. */
export type TelegramDigestProjectScope = readonly string[] | 'all';

export interface TelegramDigestLink {
  userId: string;
  timezone: string;
  minimalText: boolean;
}

/** The rows a digest covers: `start` included, `end` not; "now" is `end`. */
export interface TelegramDigestPeriod {
  start: Date;
  end: Date;
}

/** The jobs line: how many jobs of every finished state, and what they spent. */
export interface TelegramDigestJobTotals {
  counts: Record<DigestJobState, number>;
  /** `costSpentUsd` plus `costCarriedUsd`, as a decimal string. */
  costUsd: string;
}

/** One mission whose phases ran in the period. */
export interface TelegramDigestMissionRun {
  missionId: string;
  name: string;
  projectSlug: string;
  phases: number;
  spentUsd: string;
  costCapUsd: string;
}

/** The missions of the period, capped, and how many there are in all. */
export interface TelegramDigestMissionRuns {
  missions: TelegramDigestMissionRun[];
  total: number;
}

/** The Operator counts: open now (with the errors among them), and opened and closed in the period. */
export interface TelegramDigestFindingCounts {
  open: number;
  errors: number;
  opened: number;
  closed: number;
}

/** Actions that finished in the digest period. */
export interface TelegramDigestActionCounts {
  stopped: number;
  restarted: number;
  ciPassed: number;
  failed: number;
}

/** One open finding, as a line of the Operator section names it. */
export interface TelegramDigestOpenFinding {
  checkId: AttentionKind;
  subjectName: string;
  severity: 'error' | 'warning';
}

/** The user's due reminders: the oldest `dueAt` first, at most `limit` texts and how many are due. */
export interface TelegramDigestDueReminders {
  texts: string[];
  total: number;
}

/**
 * operator-telegram US-009: the reads of a digest, over jobs, missions, findings and the membership
 * that scopes them. Like `PrismaHomeRepository` a deliberate read model over several tables instead of
 * a repository of one, and private to `TelegramModule`.
 */
export interface ITelegramDigestRepository {
  /** The live projects the user has an access source in, ascending. The keys themselves are asked elsewhere. */
  accessibleProjectIds(userId: string): Promise<string[]>;
  /** The jobs that finished in the period, THREAD jobs and jobs of a mission left out. */
  finishedJobs(
    scope: TelegramDigestProjectScope,
    start: Date,
    end: Date,
  ): Promise<TelegramDigestJobTotals>;
  /** The missions with a phase job that finished in the period, at most `limit` of them and the total. */
  missionRuns(
    scope: TelegramDigestProjectScope,
    start: Date,
    end: Date,
    limit: number,
  ): Promise<TelegramDigestMissionRuns>;
  /** The findings of the live projects: open now, the errors among them, and opened and closed in the period. */
  findingCounts(start: Date, end: Date): Promise<TelegramDigestFindingCounts>;
  /** Up to `limit` open findings of the live projects: errors first, then the oldest. */
  openFindings(limit: number): Promise<TelegramDigestOpenFinding[]>;
  /** Actions that finished in the period, excluding ended actions. */
  actionCounts(start: Date, end: Date): Promise<TelegramDigestActionCounts>;
  /** The user's own reminders that are due, the oldest `dueAt` first, at most `limit` of them. */
  dueReminders(userId: string, limit: number): Promise<TelegramDigestDueReminders>;
}

/** Private to `TelegramModule`: a repository token is never exported. */
export const TELEGRAM_DIGEST_REPOSITORY = Symbol('TELEGRAM_DIGEST_REPOSITORY');

/** Lines a list of missions or findings shows before `- and <n> more` (spec §What a digest says). */
const LIST_LIMIT = 5;

/** A reminder's text in a digest is one line of at most this many characters (spec §The digest). */
const REMINDER_TEXT_MAX = 120;

/** A finding's line of a check, in the words of the operator page. */
const CHECK_NAMES: Record<AttentionKind, string> = {
  job_silent: 'Silent jobs',
  job_waiting_approval: 'Waiting approvals',
  job_unplaceable: 'Jobs without a runner',
  runner_unhealthy: 'Runner health',
  secret_store_unavailable: 'Secret stores',
  ci_sync_failed: 'CI secret copies',
  heartbeat_late: 'Heartbeats',
  job_long: 'Long jobs',
  ci_timed_out: 'CI time limits',
  work_unreleased: 'Unreleased work',
  release_undeployed: 'Undeployed releases',
};

const NOTHING_TO_REPORT = 'Nothing to report.';

/** `0.4200` as `0.42`, with no float in the way. */
const usd = (value: string): string => new Prisma.Decimal(value).toFixed(2);

/** `2026-12-30`: the date of `at` in `timezone`. */
function dateIn(timezone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const part = (type: string): string => parts.find((one) => one.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

const missionLabel = (name: string, projectSlug: string): string => `Mission ${name} (${projectSlug})`;

/**
 * operator-telegram US-009: the text of a user's digest. One `build` reads what the user may be told,
 * and a failed read rejects the whole build, so the dispatcher tries the message again instead of
 * sending a digest with a section missing (spec §Failure Handling).
 */
@Injectable()
export class TelegramDigestBuilder {
  constructor(
    @Inject(TELEGRAM_DIGEST_REPOSITORY) private readonly repo: ITelegramDigestRepository,
    private readonly home: HomeService,
    private readonly permissions: PermissionService,
    private readonly email: EmailAvailability,
  ) {}

  async build(link: TelegramDigestLink, period: TelegramDigestPeriod): Promise<string> {
    const principal: PrincipalRef = { type: 'USER', id: link.userId };
    const globalKeys = await this.permissions.effectiveKeys(principal, 'global');
    // `project.read` held globally is what the home dashboard calls a global admin.
    const snapshot = await this.home.snapshot(
      { id: link.userId, globalAdmin: globalKeys.has('project.read') },
      period.end,
    );

    if (link.minimalText) {
      const { approvalsTotal, missionsTotal, jobsTotal } = snapshot.needsYou;
      return `koda digest: ${approvalsTotal + missionsTotal + jobsTotal} need you\n${this.email.webUrl('/')}`;
    }

    const [jobScope, missionScope] = await this.projectScopes(principal, globalKeys);
    const readsOperator = globalKeys.has('fleet.operator.read');
    const [jobTotals, missionRuns, findingCounts, actionCounts, dueReminders] = await Promise.all([
      this.repo.finishedJobs(jobScope, period.start, period.end),
      this.repo.missionRuns(missionScope, period.start, period.end, LIST_LIMIT),
      readsOperator ? this.repo.findingCounts(period.start, period.end) : Promise.resolve(null),
      readsOperator ? this.repo.actionCounts(period.start, period.end) : Promise.resolve(null),
      this.repo.dueReminders(link.userId, LIST_LIMIT),
    ]);
    const openFindings = findingCounts !== null && findingCounts.open > 0
      ? await this.repo.openFindings(LIST_LIMIT)
      : [];

    const sections: Array<[string, string[]]> = [
      ['Needs you', this.needsYouLines(snapshot.needsYou)],
      ['What ran', this.whatRanLines(jobTotals, missionRuns)],
      ['Operator', findingCounts === null || actionCounts === null
        ? []
        : this.operatorLines(findingCounts, openFindings, actionCounts)],
      ['Reminders due', this.reminderLines(dueReminders)],
    ];
    const body = sections
      .filter(([, lines]) => lines.length > 0)
      .map(([title, lines]) => `${title}\n${lines.join('\n')}`)
      .join('\n\n');
    const head = `koda digest, ${dateIn(link.timezone, period.end)}`;
    const last = this.email.webUrl('/');

    return body === ''
      ? `${head}\n\n${NOTHING_TO_REPORT}\n\n${last}`
      : `${head}\n\n${body}\n\n${last}`;
  }

  /**
   * The projects each of the two What ran reads looks in. A key held globally reaches every project
   * without a read of the memberships; otherwise the user's projects are asked one by one, the way
   * `HomeService` asks for the missions it lists.
   */
  private async projectScopes(
    principal: PrincipalRef,
    globalKeys: ReadonlySet<string>,
  ): Promise<[TelegramDigestProjectScope, TelegramDigestProjectScope]> {
    const jobsEverywhere = globalKeys.has('fleet.job.read');
    const missionsEverywhere = globalKeys.has('fleet.mission.read');
    if (jobsEverywhere && missionsEverywhere) return ['all', 'all'];

    const candidates = await this.repo.accessibleProjectIds(principal.id);
    const held = await Promise.all(candidates.map(async (projectId) => ({
      projectId,
      keys: await this.permissions.effectiveKeys(principal, { projectId }),
    })));
    const inProjects = (key: string): string[] => held
      .filter(({ keys }) => keys.has(key))
      .map(({ projectId }) => projectId);

    return [
      jobsEverywhere ? 'all' : inProjects('fleet.job.read'),
      missionsEverywhere ? 'all' : inProjects('fleet.mission.read'),
    ];
  }

  /** Approvals, the missions that need the user and the failed or blocked jobs; tickets are left out. */
  private needsYouLines(needsYou: Awaited<ReturnType<HomeService['snapshot']>>['needsYou']): string[] {
    const lines: string[] = [];
    if (needsYou.approvalsTotal > 0) lines.push(`- Approvals: ${needsYou.approvalsTotal}`);

    const shown = Math.min(needsYou.missions.length, LIST_LIMIT);
    for (const mission of needsYou.missions.slice(0, shown)) lines.push(`- ${this.needLine(mission)}`);
    const more = needsYou.missionsTotal - shown;
    if (more > 0) lines.push(`- and ${more} more`);

    if (needsYou.jobsTotal > 0) lines.push(`- Failed or blocked jobs: ${needsYou.jobsTotal}`);
    return lines;
  }

  /** One mission that needs the user: its state, and why, or how many items wait for an answer. */
  private needLine(mission: HomeMissionView): string {
    const why = mission.reason ?? `${mission.openItems} open items`;
    return `${missionLabel(mission.name, mission.projectSlug)}: ${mission.state.toLowerCase()}, ${why}`;
  }

  private whatRanLines(
    jobTotals: TelegramDigestJobTotals,
    missionRuns: TelegramDigestMissionRuns,
  ): string[] {
    const lines: string[] = [];
    const total = DIGEST_JOB_STATES.reduce((sum, state) => sum + jobTotals.counts[state], 0);
    if (total > 0) {
      const states = DIGEST_JOB_STATES
        .filter((state) => jobTotals.counts[state] > 0)
        .map((state) => `${jobTotals.counts[state]} ${state}`);
      lines.push(`- Jobs: ${total}, ${states.join(', ')}, $${usd(jobTotals.costUsd)}`);
    }

    for (const run of missionRuns.missions) {
      const phases = run.phases === 1 ? '1 phase' : `${run.phases} phases`;
      lines.push(`- ${missionLabel(run.name, run.projectSlug)}: ${phases}, $${usd(run.spentUsd)} of $${usd(run.costCapUsd)}`);
    }
    const more = missionRuns.total - missionRuns.missions.length;
    if (more > 0) lines.push(`- and ${more} more`);
    return lines;
  }

  /**
   * One line per reminder that is due: the oldest first, at most `LIST_LIMIT` of them, then the rest
   * counted. A text is one line of at most `REMINDER_TEXT_MAX` characters, through `truncate`.
   */
  private reminderLines(due: TelegramDigestDueReminders): string[] {
    const lines = due.texts.map((text) => `- ${truncate(text, REMINDER_TEXT_MAX)}`);
    const more = due.total - due.texts.length;
    if (more > 0) lines.push(`- and ${more} more`);
    return lines;
  }

  private operatorLines(
    counts: TelegramDigestFindingCounts,
    openFindings: readonly TelegramDigestOpenFinding[],
    actions: TelegramDigestActionCounts,
  ): string[] {
    const lines: string[] = [];
    if (counts.open > 0 || counts.opened > 0 || counts.closed > 0) {
      const errors = counts.errors > 0 ? `, ${counts.errors} ${counts.errors === 1 ? 'error' : 'errors'}` : '';
      lines.push(`- Open findings: ${counts.open}${errors}. Opened: ${counts.opened}, closed: ${counts.closed}`);
    }
    for (const finding of openFindings) {
      lines.push(`- ${CHECK_NAMES[finding.checkId]}: ${finding.subjectName}`);
    }
    const more = counts.open - openFindings.length;
    if (more > 0) lines.push(`- and ${more} more`);

    const actionParts: string[] = [];
    if (actions.stopped > 0) {
      actionParts.push(`${actions.stopped} ${actions.stopped === 1 ? 'job' : 'jobs'} stopped`);
    }
    if (actions.restarted > 0) {
      actionParts.push(`${actions.restarted} ${actions.restarted === 1 ? 'runner' : 'runners'} restarted`);
    }
    if (actions.ciPassed > 0) {
      actionParts.push(`${actions.ciPassed} CI ${actions.ciPassed === 1 ? 'run' : 'runs'} passed after a rerun`);
    }
    if (actions.failed > 0) actionParts.push(`${actions.failed} failed`);
    if (actionParts.length > 0) lines.push(`- Actions: ${actionParts.join(', ')}`);
    return lines;
  }
}
