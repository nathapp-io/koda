import { describe, expect, test } from '@jest/globals'
import { RUNNER_DISK_WARN_BYTES, formatRunnerDisk, isRunnerDiskWarning } from '~/lib/runner-disk'

/**
 * worktree-cleanup US-009: the runners page's Disk column reads its copy and its warning tone from these two
 * helpers. A runner reports two totals (threads and workspace bytes); the page shows their sum in GiB with one
 * decimal, a dash when the runner has reported nothing yet, and a warning once the sum reaches 20 GiB.
 */

const GIB = 1_073_741_824
const MEASURED_AT = '2026-10-14T00:00:00.000Z'
const disk = (threadsBytes: number, workspaceBytes: number): { threadsBytes: number; workspaceBytes: number; measuredAt: string } =>
  ({ threadsBytes, workspaceBytes, measuredAt: MEASURED_AT })

describe('worktree-cleanup US-009: runner disk helpers', () => {
  test('AC-1: formatRunnerDisk sums both totals into GiB with one decimal, and dashes a missing measurement', () => {
    expect(formatRunnerDisk(disk(GIB, 536_870_912))).toBe('1.5 GiB')
    expect(formatRunnerDisk(null)).toBe('-')
  })

  test('formatRunnerDisk reads the sum, not one field alone (threads 100 GiB, workspace 0)', () => {
    expect(formatRunnerDisk(disk(100 * GIB, 0))).toBe('100.0 GiB')
    expect(formatRunnerDisk(disk(0, 0))).toBe('0.0 GiB')
  })

  test('formatRunnerDisk rounds the sum to one decimal', () => {
    // 25.14 GiB — the second decimal is dropped, never carried.
    expect(formatRunnerDisk(disk(25 * GIB, 150_323_609))).toBe('25.1 GiB')
  })

  test('AC-2: isRunnerDiskWarning is true at the 20 GiB threshold and false one byte below', () => {
    expect(RUNNER_DISK_WARN_BYTES).toBe(21_474_836_480)
    expect(isRunnerDiskWarning(disk(RUNNER_DISK_WARN_BYTES, 0))).toBe(true)
    expect(isRunnerDiskWarning(disk(RUNNER_DISK_WARN_BYTES - 1, 0))).toBe(false)
  })

  test('isRunnerDiskWarning sums both totals before comparing against the threshold', () => {
    // Neither field alone reaches 20 GiB, the sum does.
    expect(isRunnerDiskWarning(disk(10 * GIB, 10 * GIB))).toBe(true)
    expect(isRunnerDiskWarning(disk(10 * GIB, 10 * GIB - 1))).toBe(false)
  })

  test('isRunnerDiskWarning is false when the runner has reported no measurement', () => {
    expect(isRunnerDiskWarning(null)).toBe(false)
  })
})
