import { Command } from 'commander';
import {
  fleetDashboardControllerGet,
  projectFleetDashboardControllerGet,
  type AttentionItemDto,
  type FleetDashboardDto,
  type RunnerConditionDto,
} from '../generated';
import { unwrap } from '../utils/api';
import { withContext } from '../utils/context';
import { handleApiError } from '../utils/error';
import { finishSuccess, table } from '../utils/output';
import { escapeControls } from './fleet-job-logs';
import { ADMIN_TOKEN_HINT, ago, handleFleetValidation } from './fleet-shared';

interface StatusOptions { project?: string; allProjects?: boolean; json?: boolean }

/** 42s, 3m 10s, 2h 1m. */
export function secText(sec = 0): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

function unplaceableText(a: AttentionItemDto): string {
  const shown = a.reasons ?? [];
  const reasons = shown.map((r) => `${r.runnerName} ${r.reason}`).join(', ');
  const more = (a.reasonsTotal ?? 0) > shown.length ? ` (+${(a.reasonsTotal ?? 0) - shown.length} more)` : '';
  switch (a.verdict) {
    case 'never': return `No runner can ever run this: ${reasons}${more}`;
    case 'budget_paused': return 'Budget paused; this job will be cancelled';
    case 'runners_paused': return 'Every runner is budget-paused';
    case 'waiting_capacity': return 'Waiting for a free runner';
    case 'no_runners': return 'No runner can take this job';
    case 'fits_not_placed': return 'A runner fits but the job has not been placed';
    default: return `No runner fits: ${reasons}${more}`;
  }
}

function conditionText(c: RunnerConditionDto): string {
  switch (c.type) {
    case 'offline': return c.jobsHeld ? `offline, holding ${c.jobsHeld} job(s)` : 'offline';
    case 'credential': return `credential ${c.providerId ?? '?'} ${c.why ?? ''}`.trim();
    case 'stale_nax': return `nax ${c.version ?? '?'} behind ${c.latest ?? '?'}`;
    case 'interaction':
      return `interaction ${c.plugin ?? '?'} ${c.code ?? 'failed'} (${c.profile ? `profile ${c.profile}` : 'base config'})`;
    case 'unresponsive': return `connected, but ${c.ignoredCancels ?? 0} job(s) ignore their cancel`;
    default: return 'configuration problem';
  }
}

/** A failed CI copy's reason word, in words; the API sends the word only. */
const CI_FAILURE_WORDS: Readonly<Record<NonNullable<AttentionItemDto['failure']>, string>> = {
  store_unavailable: 'the secret store could not be reached',
  provider_unreachable: 'the forge could not be reached',
  provider_error: 'the forge answered with an error',
  permission_missing: 'koda may not write there',
  token_missing: 'there is no CI sync token',
  token_invalid: "koda's access was refused",
  destination_missing: 'the destination does not exist',
  already_exists: 'a value koda did not write is there',
  value_not_maskable: 'GitLab cannot mask the value',
  value_too_long: 'the value is too long',
  hiding_unsupported: 'GitLab cannot hide variables',
  value_refused: 'GitLab did not accept the variable',
  name_reserved: 'the name can change how CI jobs run',
  project_deleted: 'the project of the repository was deleted',
  token_scope_missing: 'the CI sync token does not have the api scope',
};

function ciTimeoutText(a: AttentionItemDto): string {
  const ciRun = a.ciRun;
  if (!ciRun) return '';
  if (ciRun.state === 'rerunning') return `CI is running again after a time limit: ${ciRun.jobs.join(', ')}`;
  if (ciRun.state === 'failed_again') return `CI failed again after a rerun: ${ciRun.jobs.join(', ')}`;
  const blockedBy = ciRun.blockedBy as string | null | undefined;
  const blocked = blockedBy === 'failure'
    ? '; not rerun, another job failed'
    : blockedBy === 'cancelled'
      ? '; not rerun, a person cancelled the run'
      : '';
  return `CI hit its time limit: ${ciRun.jobs.join(', ')}${blocked}`;
}

function ciSyncText(a: AttentionItemDto): string {
  const copies = `${a.failedTargets ?? 0} ${a.failedTargets === 1 ? 'copy' : 'copies'}`;
  // A target on its own is one whose secret is gone.
  const leftOver = a.subjectType === 'ci_target' ? ' left over from a deleted secret' : '';
  // A newer API may send a word this CLI does not know.
  const reason = (a.failure && CI_FAILURE_WORDS[a.failure]) ?? 'the reason is not known';
  return `CI sync failed for ${copies}${leftOver} (${reason}): ${(a.repos ?? []).join(', ')}`;
}

/** English wording of an attention item, built from its structured fields (the API sends no prose, spec §2). */
export function describeAttention(a: AttentionItemDto, now: Date = new Date()): string {
  switch (a.kind) {
    case 'heartbeat_late': {
      const heartbeat = a as AttentionItemDto & { heartbeat?: 'late' | 'failed'; lastPingAt?: string | null };
      if (heartbeat.heartbeat === 'failed') return 'Heartbeat reported a failure';
      return heartbeat.lastPingAt
        ? `Heartbeat is late, last ping ${ago(heartbeat.lastPingAt, now)} ago`
        : 'Heartbeat is late, never pinged';
    }
    case 'job_silent':
      return a.stage === 'starting'
        ? `Assigned to ${a.runnerName ?? '?'} ${secText(a.silentSec)} ago, not started`
        : `No heartbeat for ${secText(a.silentSec)} on ${a.runnerName ?? '?'}`;
    case 'job_long': return `Running for ${secText(a.runningSec)} on ${a.runnerName ?? '?'}`;
    case 'job_leftover': {
      const leftover = a.leftover;
      if (!leftover) return 'Processes left running';
      const count = leftover.processes;
      return `${count} ${count === 1 ? 'process' : 'processes'} left running on ${a.runnerName ?? '?'}: ${leftover.programs.join(', ')}`;
    }
    case 'job_waiting_approval': return `${a.pending ?? 0} approval(s) pending, oldest ${secText(a.oldestSec)}`;
    case 'job_unplaceable': return unplaceableText(a);
    case 'ci_sync_failed': return ciSyncText(a);
    case 'ci_timed_out': return ciTimeoutText(a);
    case 'work_unreleased': {
      const release = a.release;
      if (!release) return 'Unreleased work is waiting for a release';
      return `${release.commits} ${release.commits === 1 ? 'commit' : 'commits'} not included in release ${release.tag}`;
    }
    case 'release_undeployed': {
      const environment = a.environment;
      if (environment?.state === 'unread') return 'Could not read the environment version';
      if (!environment) return 'Could not read the environment version';
      return `Environment is running ${environment.version ?? '?'}; latest release is ${environment.tag ?? '?'}`;
    }
    default: return (a.conditions ?? []).map(conditionText).join('; ');
  }
}

export function printStatus(d: FleetDashboardDto, now: Date = new Date()): void {
  const c = d.counts;
  console.log(`runners ${c.runnersOnline}/${c.runnersTotal} online · queued ${c.queued} · running ${c.running} · attention ${c.attention}`);
  if (d.attention.length === 0) {
    console.log('All clear');
    return;
  }
  table(['Severity', 'Since', 'Subject', 'Project', 'Attention'], d.attention.map((a) => [
    a.severity, ago(a.since, now), escapeControls(a.subjectName), a.projectSlug ?? '-', escapeControls(describeAttention(a, now)),
  ]));
}

async function fetchDashboard(o: StatusOptions): Promise<FleetDashboardDto> {
  if (o.allProjects) {
    await withContext({}, { requireProject: false });
    return unwrap<FleetDashboardDto>(await fleetDashboardControllerGet());
  }
  const { projectSlug: slug } = await withContext({ projectSlug: o.project });
  return unwrap<FleetDashboardDto>(await projectFleetDashboardControllerGet({ path: { slug } }));
}

/** `koda fleet status` (S2b (c) §3, D409). */
export function registerFleetStatus(fleet: Command): void {
  fleet
    .command('status')
    .description('Fleet health: runner and job counts and what needs attention')
    .option('--project <slug>', 'Project slug (uses config if not provided)')
    .option('--all-projects', 'Across every project (global admin)')
    .option('--json', 'Output as JSON')
    .action(async (o: StatusOptions) => {
      if (o.allProjects && o.project) return handleFleetValidation('--all-projects and --project cannot be combined');
      try {
        const d = await fetchDashboard(o);
        if (o.json) console.log(JSON.stringify(d, null, 2));
        else printStatus(d);
        return finishSuccess();
      } catch (err: unknown) {
        handleApiError(err, o.allProjects ? { forbiddenHint: ADMIN_TOKEN_HINT } : undefined);
      }
    });
}
