import type { CiTimeout } from '../ci-runs/ci-run.domain';
import type { CiFailedTarget } from '../ci-sync/ci-target.domain';
import type { HeartbeatRecord } from '../heartbeats/domain/heartbeat.domain';
import { heartbeatItems } from './attention-heartbeats';
import { ciSyncFailureItems } from './attention-ci-targets';
import { ciTimeoutItems } from './attention-ci-timeouts';
import { jobApprovalItems, jobLongItems, jobSilentItems } from './attention-jobs';
import { leftoverItems } from './attention-leftovers';
import { ReleaseWatchInput, releaseUndeployedItems, workUnreleasedItems } from './attention-releases';
import { runnerUnhealthyItems } from './attention-runners';
import { SecretStoreAttentionInput, secretStoreItems } from './attention-secret-stores';
import { DryRunInput, jobUnplaceableItems } from './attention-unplaceable';
import {
  AttentionItem, AttentionThresholds, DashboardJobRow, DashboardRunnerRow, DashboardScope, IgnoredCancelSummary, JobLeftover, PendingSummary,
  RunnerCondition, Severity,
} from './dashboard.types';

export interface AttentionInput {
  scope: DashboardScope;
  /** Every runner (both scopes). */
  runners: readonly DashboardRunnerRow[];
  /** Runner-held job count per runner, across all projects. */
  heldByRunner: ReadonlyMap<string, number>;
  /** Active jobs in scope (the fetched list, at most 200; D403). */
  activeJobs: readonly DashboardJobRow[];
  pending: ReadonlyMap<string, PendingSummary>;
  /** Global dry-run inputs (the window is not scoped; items are filtered after). */
  dryRun: Omit<DryRunInput, 'runners'>;
  /** Read for the global scope only; ignored in project scope. */
  secretStores: SecretStoreAttentionInput;
  /** The failed CI copies read for this scope. */
  ciFailures: readonly CiFailedTarget[];
  /** US-004: the heartbeats, empty for a project — a heartbeat belongs to no project. */
  heartbeats: readonly HeartbeatRecord[];
  /** US-006: the CI runs that ran out of time, already narrowed to the scope of this check. */
  ciTimeouts: readonly CiTimeout[];
  /** US-002: cancels that a runner has not answered, counted per runner id. */
  ignoredCancels: IgnoredCancelSummary;
  /** US-008: the waiting work of the watched repositories, already narrowed to the scope of this check. */
  releaseWatch: ReleaseWatchInput;
  /** operator-leftovers US-010: the finished jobs with leftovers, already narrowed to the scope of this check. */
  leftovers: readonly JobLeftover[];
}

const RANK: Record<Severity, number> = { error: 0, warning: 1 };

const compareSince = (a: string | null, b: string | null): number => {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b);
};

/** Spec §1.2: errors first, then oldest `since` (unknown last), then `key`. */
export function sortAttention(items: readonly AttentionItem[]): AttentionItem[] {
  return [...items].sort((a, b) => RANK[a.severity] - RANK[b.severity] || compareSince(a.since, b.since) || a.key.localeCompare(b.key));
}

/**
 * Spec §2.4 / §1.5 (B5): in project scope a runner item keeps only `offline`; credential, interaction and stale_nax
 * collapse into one `configuration`; the credential and interaction error escalation is admin-only.
 */
export function forProjectScope(item: AttentionItem): AttentionItem {
  if (item.kind !== 'runner_unhealthy' || !item.conditions) return item;
  const offline = item.conditions.filter((c) => c.type === 'offline');
  const configuration: RunnerCondition[] = item.conditions.some((c) => c.type !== 'offline') ? [{ type: 'configuration' }] : [];
  const severity: Severity = offline.some((c) => (c.jobsHeld ?? 0) > 0) ? 'error' : 'warning';
  // US-002: the time of an ignored cancel can belong to a job of another project, so only an offline item
  // keeps its `since`; every other item's `since` describes a condition the project does not see.
  const since = offline.length > 0 ? item.since : null;
  return { ...item, severity, since, conditions: [...offline, ...configuration] };
}

export function buildAttention(input: AttentionInput, now: Date, t: AttentionThresholds): AttentionItem[] {
  const runnersById = new Map(input.runners.map((r) => [r.id, r] as const));
  const dry = jobUnplaceableItems({ ...input.dryRun, runners: input.runners }, now, t);
  const projectId = input.scope.kind === 'project' ? input.scope.projectId : null;
  const unplaceable = dry.items.filter((s) => projectId === null || s.projectId === projectId).map((s) => s.item);
  const runnerItems = runnerUnhealthyItems(input.runners, input.heldByRunner, dry.fixableBlockedRunnerIds, now, t, input.ignoredCancels);
  return sortAttention([
    ...jobSilentItems(input.activeJobs, runnersById, now, t),
    ...jobLongItems(input.activeJobs, runnersById, now, t),
    ...jobApprovalItems(input.activeJobs, input.pending, now),
    ...unplaceable,
    ...(projectId === null ? runnerItems : runnerItems.map(forProjectScope)),
    ...(projectId === null ? secretStoreItems(input.secretStores.health, input.secretStores.bindings) : []),
    ...(projectId === null ? heartbeatItems(input.heartbeats, now) : []),
    ...ciSyncFailureItems(input.ciFailures, input.scope, now),
    ...ciTimeoutItems(input.ciTimeouts),
    ...workUnreleasedItems(input.releaseWatch.unreleased),
    ...releaseUndeployedItems(input.releaseWatch.undeployed),
    ...leftoverItems(input.leftovers),
  ]);
}
