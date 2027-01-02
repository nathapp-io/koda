import { fleetConfig, isGitHubAppConfigured } from './fleet.config';
import { validate } from './env.validation';

const BASE = {
  DATABASE_URL: 'postgresql://x', JWT_SECRET: 'a', JWT_REFRESH_SECRET: 'b', API_KEY_SECRET: 'c',
};

describe('fleet config', () => {
  it('release watch AC-12: defaults releasePollSec to 900 without an environment override', () => {
    delete process.env.FLEET_RELEASE_POLL_SEC;
    expect(fleetConfig()).toMatchObject({ releasePollSec: 900 });
    process.env.FLEET_RELEASE_POLL_SEC = '1.8e3';
    expect(fleetConfig()).toMatchObject({ releasePollSec: 1800 });
  });

  it.each(['299', '21601', '300.5', 'abc'])(
    'release watch AC-13: refuses FLEET_RELEASE_POLL_SEC=%s', (value) => {
      expect(() => validate({ ...BASE, FLEET_RELEASE_POLL_SEC: value })).toThrow();
    },
  );

  it.each(['300', '21600'])(
    'release watch accepts FLEET_RELEASE_POLL_SEC=%s', (value) => {
      expect(validate({ ...BASE, FLEET_RELEASE_POLL_SEC: value }).FLEET_RELEASE_POLL_SEC).toBe(Number(value));
    },
  );
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('AC-1: defaults merge polling to two minutes', () => {
    delete process.env.FLEET_FLOW_MERGE_POLL_MS;
    expect(fleetConfig().flowMergePollMs).toBe(120_000);
  });

  it('AC-2: reads the merge poll override', () => {
    process.env.FLEET_FLOW_MERGE_POLL_MS = '60000';
    expect(fleetConfig().flowMergePollMs).toBe(60_000);
    delete process.env.FLEET_FLOW_MERGE_POLL_MS;
  });

  it('flow AC-1: defaults the flow ticker, PR wait and review agent', () => {
    delete process.env.FLEET_FLOW_TICK_MS;
    delete process.env.FLEET_FLOW_PR_WAIT_MS;
    delete process.env.FLEET_FLOW_REVIEW_AGENT;
    expect(fleetConfig()).toMatchObject({ flowTickMs: 30_000, flowPrWaitMs: 1_800_000, flowReviewAgent: 'explore' });
  });

  it('flow AC-2: reads flow overrides including a plugin review agent', () => {
    process.env.FLEET_FLOW_TICK_MS = '1000';
    process.env.FLEET_FLOW_PR_WAIT_MS = '60000';
    process.env.FLEET_FLOW_REVIEW_AGENT = 'plugin:reviewer';
    expect(fleetConfig()).toMatchObject({ flowTickMs: 1000, flowPrWaitMs: 60000, flowReviewAgent: 'plugin:reviewer' });
  });

  it.each([
    ['FLEET_FLOW_TICK_MS', 'flowTickMs', '1e3', 1000],
    ['FLEET_FLOW_TICK_MS', 'flowTickMs', '3.6e6', 3_600_000],
    ['FLEET_FLOW_PR_WAIT_MS', 'flowPrWaitMs', '6e4', 60_000],
    ['FLEET_FLOW_PR_WAIT_MS', 'flowPrWaitMs', '8.64e7', 86_400_000],
    ['FLEET_FLOW_TICK_MS', 'flowTickMs', '1000.0', 1000],
    ['FLEET_FLOW_PR_WAIT_MS', 'flowPrWaitMs', '60000.0', 60_000],
  ] as const)('F1: validates %s and resolves %s from %s', (key, field, raw, expected) => {
    process.env[key] = raw;
    expect(validate({ ...BASE, [key]: raw })[key]).toBe(expected);
    expect(fleetConfig()[field]).toBe(expected);
  });

  it.each([
    ['FLEET_FLOW_REVIEW_AGENT', '../x'],
    ['FLEET_FLOW_REVIEW_AGENT', 'review..agent'],
    ['FLEET_FLOW_REVIEW_AGENT', 'review...agent'],
    ['FLEET_FLOW_REVIEW_AGENT', 'review..'],
    ['FLEET_FLOW_REVIEW_AGENT', 'x'.repeat(129)],
    ['FLEET_FLOW_TICK_MS', '0'],
    ['FLEET_FLOW_TICK_MS', '3600001'],
    ['FLEET_FLOW_MERGE_POLL_MS', '999'],
    ['FLEET_FLOW_MERGE_POLL_MS', '3600001'],
    ['FLEET_FLOW_TICK_MS', '1.5'],
    ['FLEET_FLOW_PR_WAIT_MS', '59999'],
    ['FLEET_FLOW_PR_WAIT_MS', '86400001'],
    ['FLEET_FLOW_PR_WAIT_MS', 'abc'],
  ])('flow AC-3/4: refuses boot on %s=%s', (key, value) => {
    expect(() => validate({ ...BASE, [key]: value })).toThrow();
  });

  it.each([
    ['FLEET_FLOW_TICK_MS', '1000'], ['FLEET_FLOW_TICK_MS', '3600000'],
    ['FLEET_FLOW_PR_WAIT_MS', '60000'], ['FLEET_FLOW_PR_WAIT_MS', '86400000'],
    ['FLEET_FLOW_REVIEW_AGENT', 'plugin:reviewer'],
    ['FLEET_FLOW_REVIEW_AGENT', 'review.agent'],
    ['FLEET_FLOW_REVIEW_AGENT', 'review-agent_1'],
  ])('accepts the flow bounds %s=%s', (key, value) => {
    expect(() => validate({ ...BASE, [key]: value })).not.toThrow();
  });

  it('AC-7/8: defaults and reads review event mint polling interval', () => {
    delete process.env.FLEET_REVIEW_MINT_POLL_MS;
    expect(fleetConfig().reviewMintPollMs).toBe(300_000);
    process.env.FLEET_REVIEW_MINT_POLL_MS = '60000';
    expect(fleetConfig().reviewMintPollMs).toBe(60_000);
    delete process.env.FLEET_REVIEW_MINT_POLL_MS;
  });

  /**
   * US-003: #584 shrank the dispatch window to a hardcoded minute; the window is a setting again, defaulting
   * to the five minutes that hold `FLEET_PR_REVIEW_MAX_DISPATCH`.
   */
  it('US-003 AC-10: defaults the PR review dispatch window to five minutes', () => {
    delete process.env.FLEET_PR_REVIEW_DISPATCH_WINDOW_MS;
    expect(fleetConfig().prReviewDispatchWindowMs).toBe(300_000);
  });

  it('US-003 AC-11: reads the PR review dispatch window override', () => {
    process.env.FLEET_PR_REVIEW_DISPATCH_WINDOW_MS = '120000';
    expect(fleetConfig().prReviewDispatchWindowMs).toBe(120_000);
    delete process.env.FLEET_PR_REVIEW_DISPATCH_WINDOW_MS;
  });

  it('AC-5: defaults the PR review tick to 60 seconds', () => {
    delete process.env.FLEET_PR_REVIEW_TICK_MS;
    expect(fleetConfig().prReviewTickMs).toBe(60_000);
  });

  it('AC-6: defaults the PR review claim stale window to five minutes', () => {
    delete process.env.FLEET_PR_REVIEW_CLAIM_STALE_MS;
    expect(fleetConfig().prReviewClaimStaleMs).toBe(300_000);
  });

  it('AC-7: reports when the ignored legacy review poll key is set', () => {
    process.env.FLEET_PR_REVIEW_POLL_MS = '300000';
    expect(fleetConfig().prReviewLegacyPollMsSet).toBe(true);
  });

  /**
   * B4: Joi accepts numeric notation (`6e4` is 60000 and passes the 10000..3600000 rule), so the reader has
   * to keep the value Joi validated. `parseInt` read only the prefix, loading 6 ms — a value below both
   * bounds that no validation refused.
   */
  it.each([
    ['FLEET_PR_REVIEW_TICK_MS', 'prReviewTickMs', '6e4', 60_000],
    ['FLEET_PR_REVIEW_TICK_MS', 'prReviewTickMs', '3.6e6', 3_600_000],
    ['FLEET_PR_REVIEW_TICK_MS', 'prReviewTickMs', '10000.0', 10_000],
    ['FLEET_PR_REVIEW_CLAIM_STALE_MS', 'prReviewClaimStaleMs', '6e5', 600_000],
    ['FLEET_PR_REVIEW_CLAIM_STALE_MS', 'prReviewClaimStaleMs', '8.64e7', 86_400_000],
  ] as const)('B4: validates %s and resolves %s from %s (numeric notation)', (key, field, raw, expected) => {
    process.env[key] = raw;
    expect(validate({ ...BASE, [key]: raw })[key]).toBe(expected);
    expect(fleetConfig()[field]).toBe(expected);
  });

  it('AC-10: strips a trailing slash from the public webhook base URL', () => {
    process.env.FLEET_WEBHOOK_PUBLIC_URL = 'https://koda.example/api/';
    expect(fleetConfig().webhookPublicUrl).toBe('https://koda.example/api');
  });

  it('defaults PR review configuration and accepts a case-insensitive disable flag', () => {
    delete process.env.FLEET_PR_REVIEW_ENABLED;
    delete process.env.FLEET_PR_REVIEW_POLL_MS;
    delete process.env.FLEET_PR_REVIEW_MAX_DISPATCH;
    expect(fleetConfig()).toEqual(expect.objectContaining({ prReviewEnabled: true, prReviewMaxDispatch: 10 }));
    process.env.FLEET_PR_REVIEW_ENABLED = 'FALSE';
    expect(fleetConfig().prReviewEnabled).toBe(false);
  });

  it('defaults the enrollment TTL to 24h and the HTTP timeout to 10s', () => {
    delete process.env.FLEET_ENROLLMENT_TTL_SEC;
    delete process.env.FLEET_HTTP_TIMEOUT_MS;
    const cfg = fleetConfig();
    expect(cfg.enrollmentTtlSec).toBe(86_400);
    expect(cfg.httpTimeoutMs).toBe(10_000);
  });

  it('is GitHub-App-configured only when id, key file and slug are all set', () => {
    process.env.GITHUB_APP_ID = '123';
    process.env.GITHUB_APP_PRIVATE_KEY_FILE = '/k.pem';
    delete process.env.GITHUB_APP_SLUG;
    expect(isGitHubAppConfigured(fleetConfig())).toBe(false);
    process.env.GITHUB_APP_SLUG = 'koda-fleet';
    expect(isGitHubAppConfigured(fleetConfig())).toBe(true);
  });

  it.each([
    ['GITHUB_APP_ID', 'abc'],
    ['FLEET_ENROLLMENT_TTL_SEC', '30'],
    ['FLEET_HTTP_TIMEOUT_MS', '0'],
  ])('refuses boot on a bad %s', (key, value) => {
    expect(() => validate({ ...BASE, [key]: value })).toThrow();
  });

  it('defaults the slice 2 settings outside tests', () => {
    process.env.NODE_ENV = 'production';
    for (const k of ['FLEET_RUNNER_OFFLINE_SEC', 'FLEET_JOB_CRASH_SEC', 'FLEET_SYNC_WAIT_MS', 'FLEET_SWEEP_ENABLED',
      'FLEET_BUNDLE_MAX_BYTES', 'FLEET_ARTIFACT_DIR', 'FLEET_GITLAB_BOT_NAME', 'FLEET_GITLAB_BOT_EMAIL',
      'FLEET_ENROLLMENT_RETENTION_DAYS', 'FLEET_LOG_MAX_BYTES', 'FLEET_LOG_CHUNK_MAX_BYTES',
      'FLEET_LOG_RUNNER_BYTES_PER_SEC', 'FLEET_LOG_SCAN_BYTES', 'FLEET_LOG_RETENTION_DAYS']) delete process.env[k];
    const cfg = fleetConfig();
    expect(cfg).toEqual(expect.objectContaining({
      runnerOfflineSec: 90, jobCrashSec: 300, syncWaitMs: 25_000, sweepEnabled: true,
      bundleMaxBytes: 200 * 1024 * 1024, logMaxBytes: 268435456, logChunkMaxBytes: 1048576,
      logRunnerBytesPerSec: 4194304, gitlabBotName: 'koda-fleet', enrollmentRetentionDays: 30,
      logScanBytes: 2097152, logRetentionDays: 30,
    }));
    expect(cfg.artifactDir).toMatch(/data[/\\]fleet-artifacts$/);
    expect(cfg.artifactDir.startsWith('/') || /^[A-Z]:/i.test(cfg.artifactDir)).toBe(true);
  });

  it('turns the sweep and the enrollment purge off under NODE_ENV=test unless overridden', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.FLEET_SWEEP_ENABLED;
    delete process.env.FLEET_ENROLLMENT_RETENTION_DAYS;
    expect(fleetConfig()).toEqual(expect.objectContaining({ sweepEnabled: false, enrollmentRetentionDays: null }));
    process.env.FLEET_SWEEP_ENABLED = 'TRUE';
    process.env.FLEET_ENROLLMENT_RETENTION_DAYS = '7';
    expect(fleetConfig()).toEqual(expect.objectContaining({ sweepEnabled: true, enrollmentRetentionDays: 7 }));
    process.env.FLEET_ENROLLMENT_RETENTION_DAYS = '0';
    expect(fleetConfig().enrollmentRetentionDays).toBeNull();
  });

  it('turns log retention off under NODE_ENV=test unless set; 0 disables (S2a §5)', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.FLEET_LOG_RETENTION_DAYS;
    expect(fleetConfig().logRetentionDays).toBeNull();
    process.env.FLEET_LOG_RETENTION_DAYS = '14';
    expect(fleetConfig().logRetentionDays).toBe(14);
    process.env.FLEET_LOG_RETENTION_DAYS = '0';
    expect(fleetConfig().logRetentionDays).toBeNull();
  });

  it('enables the test hooks only for FLEET_TEST_HOOKS=true outside production (3b D213)', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.FLEET_TEST_HOOKS;
    expect(fleetConfig().testHooksEnabled).toBe(false);
    process.env.FLEET_TEST_HOOKS = 'TRUE';
    expect(fleetConfig().testHooksEnabled).toBe(true);
    process.env.FLEET_TEST_HOOKS = 'false';
    expect(fleetConfig().testHooksEnabled).toBe(false);
    process.env.NODE_ENV = 'production';
    process.env.FLEET_TEST_HOOKS = 'true';
    expect(fleetConfig().testHooksEnabled).toBe(false);
  });

  it('refuses boot on a FLEET_TEST_HOOKS that is not true or false', () => {
    expect(() => validate({ ...BASE, FLEET_TEST_HOOKS: 'yes' })).toThrow();
    expect(() => validate({ ...BASE, FLEET_TEST_HOOKS: 'true' })).not.toThrow();
  });

  it.each([
    ['FLEET_RUNNER_OFFLINE_SEC', '5'],
    ['FLEET_JOB_CRASH_SEC', '10'],
    ['FLEET_SYNC_WAIT_MS', '-1'],
    ['FLEET_SWEEP_ENABLED', 'yes'],
    ['FLEET_BUNDLE_MAX_BYTES', '10'],
    ['FLEET_GITLAB_BOT_EMAIL', 'not-an-email'],
    ['FLEET_ENROLLMENT_RETENTION_DAYS', '-3'],
    ['FLEET_LOG_SCAN_BYTES', '1024'],
    ['FLEET_LOG_RETENTION_DAYS', '-1'],
  ])('refuses boot on a bad slice 2 value %s=%s', (key, value) => {
    expect(() => validate({ ...BASE, [key]: value })).toThrow();
  });

  it('defaults the dashboard thresholds (S2b (c) §2, D404) and reads overrides', () => {
    delete process.env.FLEET_JOB_SILENT_SEC;
    delete process.env.FLEET_JOB_SILENT_ERROR_SEC;
    delete process.env.FLEET_JOB_START_SEC;
    delete process.env.FLEET_JOB_QUEUED_WARN_SEC;
    expect(fleetConfig()).toEqual(expect.objectContaining({ jobSilentSec: 180, jobSilentErrorSec: 600, jobStartSec: 300, jobQueuedWarnSec: 60 }));
    process.env.FLEET_JOB_SILENT_SEC = '240';
    expect(fleetConfig().jobSilentSec).toBe(240);
  });

  it('US-001 AC-10: defaults the long job threshold to 3600 and reads FLEET_JOB_LONG_SEC', () => {
    delete process.env.FLEET_JOB_LONG_SEC;
    expect(fleetConfig().jobLongSec).toBe(3600);
    process.env.FLEET_JOB_LONG_SEC = '900';
    expect(fleetConfig().jobLongSec).toBe(900);
    delete process.env.FLEET_JOB_LONG_SEC;
  });

  it.each([
    ['FLEET_JOB_SILENT_SEC', 'abc'],
    ['FLEET_JOB_SILENT_ERROR_SEC', '5'],
    ['FLEET_JOB_START_SEC', '-1'],
    ['FLEET_JOB_QUEUED_WARN_SEC', '1.5'],
    ['FLEET_JOB_LONG_SEC', 'abc'],
  ])('refuses boot on a bad dashboard threshold %s', (key, value) => {
    expect(() => validate({ ...BASE, [key]: value })).toThrow();
  });

  it('US-002 AC-9: defaults the runner cancel threshold to 600 and reads FLEET_RUNNER_CANCEL_SEC', () => {
    delete process.env.FLEET_RUNNER_CANCEL_SEC;
    expect(fleetConfig().runnerCancelSec).toBe(600);
    process.env.FLEET_RUNNER_CANCEL_SEC = '300';
    expect(fleetConfig().runnerCancelSec).toBe(300);
    delete process.env.FLEET_RUNNER_CANCEL_SEC;
  });

  it('US-002 AC-9: refuses boot on FLEET_RUNNER_CANCEL_SEC=abc', () => {
    expect(() => validate({ ...BASE, FLEET_RUNNER_CANCEL_SEC: 'abc' })).toThrow();
  });

  it('US-004 AC-12: defaults jobStopSilentSec to 1800 and reads FLEET_JOB_STOP_SILENT_SEC', () => {
    delete process.env.FLEET_JOB_STOP_SILENT_SEC;
    expect(fleetConfig().jobStopSilentSec).toBe(1800);
    process.env.FLEET_JOB_STOP_SILENT_SEC = '2400';
    expect(fleetConfig().jobStopSilentSec).toBe(2400);
    delete process.env.FLEET_JOB_STOP_SILENT_SEC;
  });

  it.each([
    ['FLEET_JOB_LONG_SEC', 'jobLongSec'],
    ['FLEET_JOB_STOP_SILENT_SEC', 'jobStopSilentSec'],
    ['FLEET_LEFTOVER_STOP_SEC', 'leftoverStopSec'],
    ['FLEET_RUNNER_CANCEL_SEC', 'runnerCancelSec'],
  ] as const)('reads %s=2e3 as the 2000 the validation accepted', (key, field) => {
    process.env[key] = '2e3';
    try {
      expect(fleetConfig()[field]).toBe(2_000);
    } finally {
      delete process.env[key];
    }
  });

  it('US-004 AC-13: refuses boot on FLEET_JOB_STOP_SILENT_SEC=abc', () => {
    expect(() => validate({ ...BASE, FLEET_JOB_STOP_SILENT_SEC: 'abc' })).toThrow();
  });

  it('defaults the fleet PR refresh to 10 minutes and reads an override (C9 D456)', () => {
    delete process.env.FLEET_PR_REFRESH_MS;
    expect(fleetConfig().prRefreshMs).toBe(600_000);
    process.env.FLEET_PR_REFRESH_MS = '120000';
    expect(fleetConfig().prRefreshMs).toBe(120_000);
    delete process.env.FLEET_PR_REFRESH_MS;
  });

  it.each(['59999', '1.5', 'abc'])('refuses boot on FLEET_PR_REFRESH_MS=%s', (value) => {
    expect(() => validate({ ...BASE, FLEET_PR_REFRESH_MS: value })).toThrow();
  });

  it('defaults the credential expiry warning to 7 days and reads an override (S3 D473)', () => {
    delete process.env.FLEET_CREDENTIAL_EXPIRY_WARN_DAYS;
    expect(fleetConfig().credentialExpiryWarnDays).toBe(7);
    process.env.FLEET_CREDENTIAL_EXPIRY_WARN_DAYS = '14';
    expect(fleetConfig().credentialExpiryWarnDays).toBe(14);
    delete process.env.FLEET_CREDENTIAL_EXPIRY_WARN_DAYS;
  });

  it.each(['0', '91', '1.5', 'abc'])('refuses boot on FLEET_CREDENTIAL_EXPIRY_WARN_DAYS=%s', (value) => {
    expect(() => validate({ ...BASE, FLEET_CREDENTIAL_EXPIRY_WARN_DAYS: value })).toThrow();
  });

  it('turns threads off when FLEET_THREADS_ENABLED is unset (US-002 AC1)', () => {
    delete process.env.FLEET_THREADS_ENABLED;
    expect(fleetConfig().threadsEnabled).toBe(false);
  });

  it('turns threads on only for FLEET_THREADS_ENABLED=true (US-002 AC2)', () => {
    process.env.FLEET_THREADS_ENABLED = 'true';
    expect(fleetConfig().threadsEnabled).toBe(true);
    delete process.env.FLEET_THREADS_ENABLED;
  });

  it('treats any other FLEET_THREADS_ENABLED value as off (US-002 AC3)', () => {
    process.env.FLEET_THREADS_ENABLED = 'yes';
    expect(fleetConfig().threadsEnabled).toBe(false);
    delete process.env.FLEET_THREADS_ENABLED;
  });
  it.each([
    { enabled: undefined, poll: undefined, expectedEnabled: false, expectedPoll: 1_800_000 },
    { enabled: undefined, poll: 'abc', expectedEnabled: false, expectedPoll: 1_800_000 },
  ])('defaults knowledge index config (enabled=$enabled poll=$poll)', ({ enabled, poll, expectedEnabled, expectedPoll }) => {
    delete process.env.KNOWLEDGE_INDEX_ENABLED;
    delete process.env.KNOWLEDGE_POLL_MS;
    if (enabled !== undefined) process.env.KNOWLEDGE_INDEX_ENABLED = enabled;
    if (poll !== undefined) process.env.KNOWLEDGE_POLL_MS = poll;
    const cfg = fleetConfig();
    expect(cfg.knowledgeIndexEnabled).toBe(expectedEnabled);
    expect(cfg.knowledgePollMs).toBe(expectedPoll);
  });

  it('enables the knowledge index and raises a low poll interval to 60000', () => {
    process.env.KNOWLEDGE_INDEX_ENABLED = 'true';
    process.env.KNOWLEDGE_POLL_MS = '5000';
    const cfg = fleetConfig();
    expect(cfg.knowledgeIndexEnabled).toBe(true);
    expect(cfg.knowledgePollMs).toBe(60_000);
  });

  it('US-004 AC-13: answers ciPollSec 300 without FLEET_CI_POLL_SEC, and reads an override', () => {
    delete process.env.FLEET_CI_POLL_SEC;
    expect(fleetConfig().ciPollSec).toBe(300);
    process.env.FLEET_CI_POLL_SEC = '600';
    expect(fleetConfig().ciPollSec).toBe(600);
    delete process.env.FLEET_CI_POLL_SEC;
  });

  it.each(['30', '3601', '1.5', 'abc'])('US-004 AC-14: refuses boot on FLEET_CI_POLL_SEC=%s', (value) => {
    expect(() => validate({ ...BASE, FLEET_CI_POLL_SEC: value })).toThrow();
  });

  it.each(['60', '3600'])('US-004 AC-14: accepts the bounds FLEET_CI_POLL_SEC=%s', (value) => {
    expect(() => validate({ ...BASE, FLEET_CI_POLL_SEC: value })).not.toThrow();
  });

  it('US-013 AC-10: answers leftoverStopSec 600 without FLEET_LEFTOVER_STOP_SEC and reads an override', () => {
    delete process.env.FLEET_LEFTOVER_STOP_SEC;
    expect(fleetConfig().leftoverStopSec).toBe(600);
    process.env.FLEET_LEFTOVER_STOP_SEC = '900';
    expect(fleetConfig().leftoverStopSec).toBe(900);
    delete process.env.FLEET_LEFTOVER_STOP_SEC;
  });

  it.each(['119', '86401', '1.5', 'abc'])('US-013 AC-11: refuses boot on FLEET_LEFTOVER_STOP_SEC=%s', (value) => {
    expect(() => validate({ ...BASE, FLEET_LEFTOVER_STOP_SEC: value })).toThrow();
  });

  it.each(['120', '600', '86400'])('US-013: accepts the bounds FLEET_LEFTOVER_STOP_SEC=%s', (value) => {
    expect(validate({ ...BASE, FLEET_LEFTOVER_STOP_SEC: value }).FLEET_LEFTOVER_STOP_SEC).toBe(Number(value));
  });
});
