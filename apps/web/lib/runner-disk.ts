import type { FleetRunnerDiskUsage } from '~/lib/fleet-types'

/**
 * worktree-cleanup US-009: the admin runners page's Disk column.
 *
 * A runner reports two totals — how much its threads use and how much its shared workspace clones use — and never
 * per-clone or per-thread figures, so the page shows one number: their sum. The warning threshold is a fixed 20 GiB
 * (the feature spec rules a per-project or per-runner threshold out of scope), so it is a constant here rather than a
 * setting.
 */

/** 20 GiB in bytes; a runner at or above this total is shown with the warning tone. */
export const RUNNER_DISK_WARN_BYTES = 21_474_836_480

const BYTES_PER_GIB = 1_073_741_824

/** A reported usage pair, or a total the caller already summed in bytes. */
export type RunnerDiskInput = FleetRunnerDiskUsage | number | null | undefined

/**
 * The byte total of a measurement, or null when the runner has reported none. Both a usage pair and a pre-summed
 * total are accepted: the page passes the pair it holds, and a caller that already summed does not sum twice.
 */
function totalBytes(disk: RunnerDiskInput): number | null {
  if (disk === null || disk === undefined) return null
  if (typeof disk === 'number') return disk
  return disk.threadsBytes + disk.workspaceBytes
}

/**
 * The Disk column's text: the summed total in GiB with one decimal, or a dash when the runner has reported no
 * measurement yet (a runner that has not synced since the feature shipped, say).
 */
export function formatRunnerDisk(disk: RunnerDiskInput): string {
  const total = totalBytes(disk)
  if (total === null) return '-'
  return `${(total / BYTES_PER_GIB).toFixed(1)} GiB`
}

/** True when the reported total is at or above the 20 GiB warning threshold; a missing measurement never warns. */
export function isRunnerDiskWarning(disk: RunnerDiskInput): boolean {
  const total = totalBytes(disk)
  return total !== null && total >= RUNNER_DISK_WARN_BYTES
}
