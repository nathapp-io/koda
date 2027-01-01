import { describe, expect, test } from 'bun:test';
import { RUNNER_LOG_MAX_BYTES } from '../service/log-rotate';
import { TUNING } from './tuning';

describe('TUNING (D42, slice 3 design)', () => {
  test('carries the design constants', () => {
    expect(TUNING).toEqual({
      statusPollMs: 2_000, killGraceMs: 30_000, syncMinGapMs: 250, syncTimeoutMs: 35_000,
      capacityRefreshMs: 300_000, pruneIntervalMs: 86_400_000, readoptHeartbeatMs: 120_000,
      ackPollMs: 250, uploadAckWaitMs: 60_000,
      tokenRefreshMarginMs: 240_000, tokenCooldownMs: 30_000, tokenWaitMs: 120_000, tokenServeWaitMs: 30_000, tokenPollMs: 250,
      providerKeyServeWaitMs: 55_000, providerKeyRefreshMarginMs: 60_000, providerOAuthKeyWaitMs: 15_000,
      capabilityProbeMs: 600_000, naxCallTimeoutMs: 30_000, jobCheckTimeoutMs: 10_000,
      jobCheckRetries: 2, jobCheckRetryBackoffMs: 2_000,
      logChunkBytes: 1_048_576, logMaxInFlight: 2, logPutTimeoutMs: 30_000, logBackoffMaxMs: 30_000, logDrainTimeoutMs: 120_000,
      configJobTimeoutMs: 600_000, configHeartbeatMs: 30_000,
      threadIdleMs: 900_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 250, threadSearchTimeoutMs: 10_000,
      threadSkillFetchTimeoutMs: 120_000, threadCloseTimeoutMs: 10_000,
      projectCodeFetchTimeoutMs: 120_000, projectCodeMirrorTtlMs: 1_209_600_000,
      threadWorktreeIdleTtlMs: 1_209_600_000,
      threadRunningAckPollMs: 250, threadRunningAckWaitMs: 30_000,
      runnerLogMaxBytes: 10_485_760, runnerLogCheckMs: 300_000,
      leftoverLookMs: 60_000,
    });
    // US-008 AC-6: the 14-day thread-worktree idle TTL lives beside the other tuning constants.
    expect(TUNING.threadWorktreeIdleTtlMs).toBe(1_209_600_000);
    expect(Object.isFrozen(TUNING)).toBe(true);
  });
  // OPS-1: the rotation ceiling is the log helper's own constant, and the check runs every 5 minutes — a daily
  // check (pruneIntervalMs) would let a chatty runner.log grow to gigabytes.
  test('AC-12: the log rotation follows the helper constant and checks every 5 minutes', () => {
    expect(TUNING.runnerLogMaxBytes).toBe(RUNNER_LOG_MAX_BYTES);
    expect(TUNING.runnerLogCheckMs).toBe(300_000);
  });
});
