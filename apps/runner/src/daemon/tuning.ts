import { RUNNER_LOG_MAX_BYTES } from '../service/log-rotate';

/** Poll marked processes during an operator leftover stop. */
export const LEFTOVER_STOP_POLL_MS = 250;
/** Escalate a leftover stop from TERM to KILL after this grace time. */
export const LEFTOVER_STOP_GRACE_MS = 5_000;
/** Bound the KILL phase even when a process survives or keeps forking. */
export const LEFTOVER_STOP_KILL_WAIT_MS = 2_000;

export interface Tuning {
  readonly statusPollMs: number;
  readonly killGraceMs: number;
  readonly syncMinGapMs: number;
  readonly syncTimeoutMs: number;
  readonly capacityRefreshMs: number;
  readonly pruneIntervalMs: number;
  readonly readoptHeartbeatMs: number;
  /** D60: how often and for how long a job waits for the server to ack its UPLOADING event before it uploads the bundle. */
  readonly ackPollMs: number;
  readonly uploadAckWaitMs: number;
  /** D92, design §3.1: ask for a new git token this long before the current one expires. */
  readonly tokenRefreshMarginMs: number;
  /** D81: pause after a token already inside the refresh margin, or a token error. */
  readonly tokenCooldownMs: number;
  /** D82: how long prepare waits for a job's first token. */
  readonly tokenWaitMs: number;
  /** D79: how long the socket holds a request open for a token that has not arrived. */
  readonly tokenServeWaitMs: number;
  readonly tokenPollMs: number;
  /** US-008: how long a provider-key socket holds a request open for a key that has not arrived (55 s). */
  readonly providerKeyServeWaitMs: number;
  /** OAuth MCP lookups have a shorter deadline than static keys and the provider-key socket. */
  readonly providerOAuthKeyWaitMs: number;
  /** US-008: a cached provider grant is served only while more than this is left before its expiry (60 s). */
  readonly providerKeyRefreshMarginMs: number;
  /** D102, design §3.2: how often the capability probe runs (it also runs at start and on SIGHUP). */
  readonly capabilityProbeMs: number;
  /** D96: the timeout of one nax call. */
  readonly naxCallTimeoutMs: number;
  /** D111: the timeout of one nax call in the post-checkout job check, which holds the per-repo mutex. */
  readonly jobCheckTimeoutMs: number;
  /**
   * #406: a job check that only timed out is asked again this many times, waiting `jobCheckRetryBackoffMs`, then
   * double that. Worst case under the repo mutex: 3 checks of 10 s plus 2 s + 4 s.
   */
  readonly jobCheckRetries: number;
  readonly jobCheckRetryBackoffMs: number;
  /** S2a §7: the largest log window one PUT carries. */
  readonly logChunkBytes: number;
  /** S2a R4: log PUTs in flight at once, across every job of the runner. */
  readonly logMaxInFlight: number;
  /** S2a R4: a log PUT is aborted after this long. */
  readonly logPutTimeoutMs: number;
  /** S2a §2.4: the ceiling of the log upload backoff. */
  readonly logBackoffMaxMs: number;
  /** S2a R5: how long a finished job waits for its logs before UPLOADING. */
  readonly logDrainTimeoutMs: number;
  /** S3 §5 lifecycle, D483: a config job's hard timeout. */
  readonly configJobTimeoutMs: number;
  /** S3 §3, D483: the RUNNING config job's heartbeat snapshot interval. */
  readonly configHeartbeatMs: number;
  readonly threadIdleMs: number;
  readonly threadHeartbeatMs: number;
  readonly threadWakeGapMs: number;
  readonly threadSearchTimeoutMs: number;
  readonly threadSkillFetchTimeoutMs: number;
  readonly projectCodeFetchTimeoutMs: number;
  readonly projectCodeMirrorTtlMs: number;
  /** US-008: how long a PROJECT thread worktree no session used may sit before the idle prune removes it (14 days). */
  readonly threadWorktreeIdleTtlMs: number;
  /** B3b: how long an abandon waits for a hung `session.close()` before it gives up on it. */
  readonly threadCloseTimeoutMs: number;
  /**
   * Fleet S5b US-006: how often, and for how long, a proxied koda tool call waits for the server to ack the
   * job's RUNNING event before it calls the API. 0 waits for nothing.
   */
  readonly threadRunningAckPollMs: number;
  readonly threadRunningAckWaitMs: number;
  /**
   * OPS-1: the ceiling of the daemon's own runner.log (launchd appends to it forever) and how often the daemon
   * checks it. `pruneIntervalMs` is a day, which a chatty runner.log would outgrow.
   */
  readonly runnerLogMaxBytes: number;
  readonly runnerLogCheckMs: number;
  /**
   * operator-leftovers US-005: how often the daemon looks again for what finished jobs left running (it also looks
   * once at its start). A minute is short enough for a finding to reach koda with the next syncs, and long enough
   * that one listing costs nothing.
   */
  readonly leftoverLookMs: number;
}

/** D42: the design's constants in one place; only `startDaemon` options (tests) override them, runner.json cannot. */
export const TUNING: Tuning = Object.freeze({
  statusPollMs: 2_000,
  killGraceMs: 30_000,
  syncMinGapMs: 250,
  syncTimeoutMs: 35_000,
  capacityRefreshMs: 300_000,
  pruneIntervalMs: 86_400_000,
  readoptHeartbeatMs: 120_000,
  ackPollMs: 250,
  uploadAckWaitMs: 60_000,
  tokenRefreshMarginMs: 240_000,
  tokenCooldownMs: 30_000,
  tokenWaitMs: 120_000,
  tokenServeWaitMs: 30_000,
  tokenPollMs: 250,
  providerKeyServeWaitMs: 55_000,
  providerOAuthKeyWaitMs: 15_000,
  providerKeyRefreshMarginMs: 60_000,
  capabilityProbeMs: 600_000,
  naxCallTimeoutMs: 30_000,
  jobCheckTimeoutMs: 10_000,
  jobCheckRetries: 2,
  jobCheckRetryBackoffMs: 2_000,
  logChunkBytes: 1_048_576,
  logMaxInFlight: 2,
  logPutTimeoutMs: 30_000,
  logBackoffMaxMs: 30_000,
  logDrainTimeoutMs: 120_000,
  configJobTimeoutMs: 600_000,
  configHeartbeatMs: 30_000,
  threadIdleMs: 900_000,
  threadHeartbeatMs: 30_000,
  threadWakeGapMs: 250,
  threadSearchTimeoutMs: 10_000,
  threadSkillFetchTimeoutMs: 120_000,
  projectCodeFetchTimeoutMs: 120_000,
  projectCodeMirrorTtlMs: 1_209_600_000,
  threadWorktreeIdleTtlMs: 1_209_600_000,
  threadCloseTimeoutMs: 10_000,
  threadRunningAckPollMs: 250,
  threadRunningAckWaitMs: 30_000,
  runnerLogMaxBytes: RUNNER_LOG_MAX_BYTES,
  runnerLogCheckMs: 300_000,
  leftoverLookMs: 60_000,
});
