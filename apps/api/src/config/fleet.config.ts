import { validateUtil } from '@nathapp/nestjs-common';
import { registerAs } from '@nestjs/config';
import { IsOptional, IsString } from 'class-validator';
import { resolve } from 'path';

export const FLEET_CFG = 'fleet';

export interface IFleetConfig {
  githubAppId: string | undefined;
  githubAppPrivateKeyFile: string | undefined;
  githubAppSlug: string | undefined;
  enrollmentTtlSec: number;
  httpTimeoutMs: number;
  /** A runner is offline after this many seconds without a sync (spec §4, §5.3). */
  runnerOfflineSec: number;
  /** An active job of a silent runner becomes CRASHED after this many seconds (spec §5.3). */
  jobCrashSec: number;
  /** Long-poll wait when a sync has nothing to return (spec §3.2); 0 answers at once. */
  syncWaitMs: number;
  /** In-process silence sweep (plan D11). */
  sweepEnabled: boolean;
  /** Spec §2.4: approval-expiry sweep interval (ms); e2e shortens it (FLEET_APPROVAL_SWEEP_MS). */
  approvalSweepMs: number;
  bundleMaxBytes: number;
  /** S2a §7: per stream per attempt cap. */
  logMaxBytes: number;
  /** S2a §7: max body per log upload. */
  logChunkMaxBytes: number;
  /** S2a §2.2.1: per-runner upload rate. */
  logRunnerBytesPerSec: number;
  /** S2a §3.3 / R11: max bytes one entries request scans. */
  logScanBytes: number;
  /** S2a §5: days after a job ends before its logs, bundles and `log` events are deleted; null disables. */
  logRetentionDays: number | null;
  /** Absolute root of LocalDiskArtifactStore (spec §8). */
  artifactDir: string;
  gitlabBotName: string;
  gitlabBotEmail: string;
  /** Days a consumed or expired enrollment row survives (#162); null disables the purge. */
  enrollmentRetentionDays: number | null;
  /** Seconds before a cached GitHub App installation token's expiry that we still hand it out (review 2b DOC-5). */
  gitTokenReuseMarginSec: number;
  /** Seconds a freshly minted GitLab token is considered valid for; the broker never lets it outlive this. */
  gitlabTokenTtlSec: number;
  /** Test-only HTTP hooks (S1b 3b D213): FLEET_TEST_HOOKS=true, and never under NODE_ENV=production. */
  testHooksEnabled: boolean;
  /** S3 plan C11: serve repo nax files from FakeFleetRepoFilesReader (E2E only; needs testHooksEnabled). */
  testFakeNaxFiles: boolean;
  /** S2b (c) §2.1: RUNNING job heartbeat age (s) before a dashboard warning; nax beats every 60 s (D404). */
  jobSilentSec: number;
  /** S2b (c) §2.1: heartbeat age (s) before the warning becomes an error; read as max(this, jobSilentSec). */
  jobSilentErrorSec: number;
  /** S2b (c) §2.1: ASSIGNED job age (s) before a "not started" warning. */
  jobStartSec: number;
  /** S2b (c) §2.3: QUEUED job age (s) before the dashboard dry-run reports it. */
  jobQueuedWarnSec: number;
  /** US-001: how long an AGENT, PLAN, REVIEW or FIX job runs (s) before `job_long` reports it. */
  jobLongSec: number;
  /** Operator actions US-004: how long a heartbeating job may stay silent (s) before the operator stops it. */
  jobStopSilentSec: number;
  /** operator-leftovers US-013: how long after a job ended the operator stops what it left behind (s). */
  leftoverStopSec: number;
  /** US-002: how long a cancel may go unanswered on a held job (s) before the runner is `unresponsive`. */
  runnerCancelSec: number;
  /** C9 §3.4 (D456): fleet PR-state refresher interval (ms); min 60 000 enforced at boot. */
  prRefreshMs: number;
  /** S3 §4.4 (D473): an OAuth credential expiring within this many days shows as `expiring` on the board and dashboard. */
  credentialExpiryWarnDays: number;
  /** S5a kill switch: FLEET_THREADS_ENABLED=true turns chat threads on; any other value keeps them off. */
  threadsEnabled: boolean;
  /** S5b 1c-c-D1 kill switch: KNOWLEDGE_INDEX_ENABLED=true turns repository knowledge indexing on; any other value keeps it off. */
  knowledgeIndexEnabled: boolean;
  /** S5b 1c-c-D1: repository knowledge poll interval (ms); non-numeric falls back to 1 800 000, min 60 000. */
  knowledgePollMs: number;
  prReviewEnabled: boolean;
  prReviewTickMs: number;
  prReviewClaimStaleMs: number;
  prReviewLegacyPollMsSet: boolean;
  githubAppWebhookSecret: string | null;
  webhookPublicUrl: string | null;
  reviewMintPollMs: number;
  prReviewMaxDispatch: number;
  /**
   * US-003: how far back a dispatch attempt counts against the shared budget (ms). #584 hardcoded a minute;
   * the setting restores the pre-#584 ceiling of `prReviewMaxDispatch` attempts per five minutes.
   */
  prReviewDispatchWindowMs: number;
  flowTickMs: number;
  flowMergePollMs: number;
  flowPrWaitMs: number;
  flowReviewAgent: string;
  missionTickMs: number;
  /** operator-ci-rerun US-004: how often the CI watch reads the watched repositories (s). */
  ciPollSec: number;
  /** How often the release watch reads repositories and environments (s). */
  releasePollSec: number;
}

export class FleetConfigSchema {
  @IsOptional() @IsString() GITHUB_APP_ID: string;
  @IsOptional() @IsString() GITHUB_APP_PRIVATE_KEY_FILE: string;
  @IsOptional() @IsString() GITHUB_APP_SLUG: string;
  @IsOptional() @IsString() FLEET_ENROLLMENT_TTL_SEC: string;
  @IsOptional() @IsString() FLEET_HTTP_TIMEOUT_MS: string;
  @IsOptional() @IsString() FLEET_RUNNER_OFFLINE_SEC: string;
  @IsOptional() @IsString() FLEET_JOB_CRASH_SEC: string;
  @IsOptional() @IsString() FLEET_SYNC_WAIT_MS: string;
  @IsOptional() @IsString() FLEET_SWEEP_ENABLED: string;
  @IsOptional() @IsString() FLEET_APPROVAL_SWEEP_MS: string;
  @IsOptional() @IsString() FLEET_BUNDLE_MAX_BYTES: string;
  @IsOptional() @IsString() FLEET_LOG_MAX_BYTES: string;
  @IsOptional() @IsString() FLEET_LOG_CHUNK_MAX_BYTES: string;
  @IsOptional() @IsString() FLEET_LOG_RUNNER_BYTES_PER_SEC: string;
  @IsOptional() @IsString() FLEET_LOG_SCAN_BYTES: string;
  @IsOptional() @IsString() FLEET_LOG_RETENTION_DAYS: string;
  @IsOptional() @IsString() FLEET_ARTIFACT_DIR: string;
  @IsOptional() @IsString() FLEET_GITLAB_BOT_NAME: string;
  @IsOptional() @IsString() FLEET_GITLAB_BOT_EMAIL: string;
  @IsOptional() @IsString() FLEET_ENROLLMENT_RETENTION_DAYS: string;
  @IsOptional() @IsString() FLEET_GIT_TOKEN_REUSE_MARGIN_SEC: string;
  @IsOptional() @IsString() FLEET_GITLAB_TOKEN_TTL_SEC: string;
  @IsOptional() @IsString() FLEET_TEST_HOOKS: string;
  @IsOptional() @IsString() FLEET_TEST_FAKE_NAX_FILES: string;
  @IsOptional() @IsString() FLEET_JOB_SILENT_SEC: string;
  @IsOptional() @IsString() FLEET_JOB_SILENT_ERROR_SEC: string;
  @IsOptional() @IsString() FLEET_JOB_START_SEC: string;
  @IsOptional() @IsString() FLEET_JOB_QUEUED_WARN_SEC: string;
  @IsOptional() @IsString() FLEET_JOB_LONG_SEC: string;
  @IsOptional() @IsString() FLEET_JOB_STOP_SILENT_SEC: string;
  @IsOptional() @IsString() FLEET_LEFTOVER_STOP_SEC: string;
  @IsOptional() @IsString() FLEET_RUNNER_CANCEL_SEC: string;
  @IsOptional() @IsString() FLEET_PR_REFRESH_MS: string;
  @IsOptional() @IsString() FLEET_CREDENTIAL_EXPIRY_WARN_DAYS: string;
  @IsOptional() @IsString() FLEET_THREADS_ENABLED: string;
  @IsOptional() @IsString() KNOWLEDGE_INDEX_ENABLED: string;
  @IsOptional() @IsString() KNOWLEDGE_POLL_MS: string;
  @IsOptional() @IsString() FLEET_PR_REVIEW_ENABLED: string;
  @IsOptional() @IsString() FLEET_PR_REVIEW_POLL_MS: string;
  @IsOptional() @IsString() FLEET_PR_REVIEW_TICK_MS: string;
  @IsOptional() @IsString() FLEET_PR_REVIEW_CLAIM_STALE_MS: string;
  @IsOptional() @IsString() GITHUB_APP_WEBHOOK_SECRET: string;
  @IsOptional() @IsString() FLEET_WEBHOOK_PUBLIC_URL: string;
  @IsOptional() @IsString() FLEET_REVIEW_MINT_POLL_MS: string;
  @IsOptional() @IsString() FLEET_PR_REVIEW_MAX_DISPATCH: string;
  @IsOptional() @IsString() FLEET_PR_REVIEW_DISPATCH_WINDOW_MS: string;
  @IsOptional() @IsString() FLEET_FLOW_TICK_MS: string;
  @IsOptional() @IsString() FLEET_FLOW_MERGE_POLL_MS: string;
  @IsOptional() @IsString() FLEET_FLOW_PR_WAIT_MS: string;
  @IsOptional() @IsString() FLEET_FLOW_REVIEW_AGENT: string;
  @IsOptional() @IsString() FLEET_MISSION_TICK_MS: string;
  @IsOptional() @IsString() FLEET_CI_POLL_SEC: string;
  @IsOptional() @IsString() FLEET_RELEASE_POLL_SEC: string;
}

const int = (key: string, fallback: number): number => Number.parseInt(process.env[key] ?? String(fallback), 10);
const KNOWLEDGE_POLL_DEFAULT_MS = 1_800_000;
const KNOWLEDGE_POLL_MIN_MS = 60_000;

function knowledgePollMs(): number {
  const parsed = int('KNOWLEDGE_POLL_MS', KNOWLEDGE_POLL_DEFAULT_MS);
  return Math.max(Number.isFinite(parsed) ? parsed : KNOWLEDGE_POLL_DEFAULT_MS, KNOWLEDGE_POLL_MIN_MS);
}

function webhookPublicUrl(): string | null {
  const raw = process.env['FLEET_WEBHOOK_PUBLIC_URL']?.trim();
  if (!raw) return null;
  return raw.endsWith('/') ? raw.slice(0, -1) : raw;
}

const isTest = (): boolean => process.env['NODE_ENV'] === 'test';

/** Same default rule as OUTBOX_RETENTION_DAYS: 30 outside tests, off in tests, 0 is the kill switch. */
function retentionDays(key: string): number | null {
  const raw = process.env[key];
  if (raw === undefined) return isTest() ? null : 30;
  const days = Number.parseInt(raw, 10);
  return days > 0 ? days : null;
}

export const fleetConfig = registerAs(FLEET_CFG, (): IFleetConfig => {
  validateUtil(process.env, FleetConfigSchema);
  const sweep = process.env['FLEET_SWEEP_ENABLED'];
  return {
    githubAppId: process.env['GITHUB_APP_ID'] || undefined,
    githubAppPrivateKeyFile: process.env['GITHUB_APP_PRIVATE_KEY_FILE'] || undefined,
    githubAppSlug: process.env['GITHUB_APP_SLUG'] || undefined,
    enrollmentTtlSec: int('FLEET_ENROLLMENT_TTL_SEC', 86_400),
    httpTimeoutMs: int('FLEET_HTTP_TIMEOUT_MS', 10_000),
    runnerOfflineSec: int('FLEET_RUNNER_OFFLINE_SEC', 90),
    jobCrashSec: int('FLEET_JOB_CRASH_SEC', 300),
    syncWaitMs: int('FLEET_SYNC_WAIT_MS', 25_000),
    sweepEnabled: sweep !== undefined ? sweep.toLowerCase() === 'true' : !isTest(),
    approvalSweepMs: int('FLEET_APPROVAL_SWEEP_MS', 15_000),
    bundleMaxBytes: int('FLEET_BUNDLE_MAX_BYTES', 200 * 1024 * 1024),
    logMaxBytes: int('FLEET_LOG_MAX_BYTES', 256 * 1024 * 1024),
    logChunkMaxBytes: int('FLEET_LOG_CHUNK_MAX_BYTES', 1024 * 1024),
    logRunnerBytesPerSec: int('FLEET_LOG_RUNNER_BYTES_PER_SEC', 4 * 1024 * 1024),
    logScanBytes: int('FLEET_LOG_SCAN_BYTES', 2 * 1024 * 1024),
    logRetentionDays: retentionDays('FLEET_LOG_RETENTION_DAYS'),
    artifactDir: resolve(process.env['FLEET_ARTIFACT_DIR'] || './data/fleet-artifacts'),
    gitlabBotName: process.env['FLEET_GITLAB_BOT_NAME'] || 'koda-fleet',
    gitlabBotEmail: process.env['FLEET_GITLAB_BOT_EMAIL'] || 'koda-fleet@users.noreply.invalid',
    enrollmentRetentionDays: retentionDays('FLEET_ENROLLMENT_RETENTION_DAYS'),
    gitTokenReuseMarginSec: int('FLEET_GIT_TOKEN_REUSE_MARGIN_SEC', 300),
    gitlabTokenTtlSec: int('FLEET_GITLAB_TOKEN_TTL_SEC', 3_600),
    testHooksEnabled: (process.env['FLEET_TEST_HOOKS'] ?? '').toLowerCase() === 'true' && process.env['NODE_ENV'] !== 'production',
    testFakeNaxFiles: (process.env['FLEET_TEST_FAKE_NAX_FILES'] ?? '').toLowerCase() === 'true' && process.env['NODE_ENV'] !== 'production',
    jobSilentSec: int('FLEET_JOB_SILENT_SEC', 180),
    jobSilentErrorSec: int('FLEET_JOB_SILENT_ERROR_SEC', 600),
    jobStartSec: int('FLEET_JOB_START_SEC', 300),
    jobQueuedWarnSec: int('FLEET_JOB_QUEUED_WARN_SEC', 60),
    // Number, not `int`, for these four: Joi accepts 2e3 and parseInt would read it as 2.
    jobLongSec: Number(process.env['FLEET_JOB_LONG_SEC'] ?? 3_600),
    jobStopSilentSec: Number(process.env['FLEET_JOB_STOP_SILENT_SEC'] ?? 1_800),
    leftoverStopSec: Number(process.env['FLEET_LEFTOVER_STOP_SEC'] ?? 600),
    runnerCancelSec: Number(process.env['FLEET_RUNNER_CANCEL_SEC'] ?? 600),
    prRefreshMs: int('FLEET_PR_REFRESH_MS', 600_000),
    credentialExpiryWarnDays: int('FLEET_CREDENTIAL_EXPIRY_WARN_DAYS', 7),
    threadsEnabled: process.env['FLEET_THREADS_ENABLED'] === 'true',
    knowledgeIndexEnabled: process.env['KNOWLEDGE_INDEX_ENABLED'] === 'true',
    knowledgePollMs: knowledgePollMs(),
    prReviewEnabled: (process.env['FLEET_PR_REVIEW_ENABLED'] ?? 'true').toLowerCase() === 'true',
    // Joi accepts numeric notation such as 6e4; Number preserves the value Joi validated, where
    // parseInt would read only the prefix (6e4 → 6 and bypass the range the rule enforces).
    prReviewTickMs: Number(process.env['FLEET_PR_REVIEW_TICK_MS'] ?? 60_000),
    prReviewClaimStaleMs: Number(process.env['FLEET_PR_REVIEW_CLAIM_STALE_MS'] ?? 300_000),
    prReviewLegacyPollMsSet: process.env['FLEET_PR_REVIEW_POLL_MS'] !== undefined,
    githubAppWebhookSecret: process.env['GITHUB_APP_WEBHOOK_SECRET'] || null,
    webhookPublicUrl: webhookPublicUrl(),
    reviewMintPollMs: int('FLEET_REVIEW_MINT_POLL_MS', 300_000),
    prReviewMaxDispatch: int('FLEET_PR_REVIEW_MAX_DISPATCH', 10),
    // The window the dispatch budget is counted over. Joi accepts numeric notation such as 3e5, so Number
    // preserves the validated value (parseInt would read the bare prefix).
    prReviewDispatchWindowMs: Number(process.env['FLEET_PR_REVIEW_DISPATCH_WINDOW_MS'] ?? 300_000),
    // Joi accepts numeric notation such as 1e3; preserve that value rather than parseInt's prefix.
    flowTickMs: Number(process.env['FLEET_FLOW_TICK_MS'] ?? 30_000),
    flowMergePollMs: Number(process.env['FLEET_FLOW_MERGE_POLL_MS'] ?? 120_000),
    flowPrWaitMs: Number(process.env['FLEET_FLOW_PR_WAIT_MS'] ?? 1_800_000),
    flowReviewAgent: process.env['FLEET_FLOW_REVIEW_AGENT'] ?? 'explore',
    missionTickMs: Number(process.env['FLEET_MISSION_TICK_MS'] ?? 5_000),
    // Joi accepts numeric notation such as 6e1; Number keeps the value Joi validated, not just its prefix.
    ciPollSec: Number(process.env['FLEET_CI_POLL_SEC'] ?? 300),
    releasePollSec: Number(process.env['FLEET_RELEASE_POLL_SEC'] ?? 900),
  };
});

/**
 * The App's signing credentials: an App id and a private key file. Signing a JWT and listing what the App can see
 * need nothing more; the slug only builds an installation URL, so an instance without one still mints and lists
 * (US-010: the listing must answer `installUrl: null` instead of failing as unconfigured).
 */
export function hasGitHubAppCredentials(cfg: Pick<IFleetConfig, 'githubAppId' | 'githubAppPrivateKeyFile'>): boolean {
  return Boolean(cfg.githubAppId && cfg.githubAppPrivateKeyFile);
}

/** The whole App configuration, install URL included: what a caller that needs the slug to link an install needs. */
export function isGitHubAppConfigured(cfg: Pick<IFleetConfig, 'githubAppId' | 'githubAppPrivateKeyFile' | 'githubAppSlug'>): boolean {
  return hasGitHubAppCredentials(cfg) && Boolean(cfg.githubAppSlug);
}
