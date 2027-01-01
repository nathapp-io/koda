import * as Joi from 'joi';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { parseAllowedHosts } from './webhook.config';
import { AGENT_NAME_RE } from '../fleet/common/agent-jobs';

// Review E/SEC-3: the shipped examples carry `change-me...` secrets. Outside production they are fine
// (dev compose defaults); in a production image (ENV_NAME, set by the Dockerfile) or NODE_ENV=production
// they would sign tokens with a published string, so boot fails instead. The message never echoes the value.
const PLACEHOLDER_SECRET = /^change-me/i;
// Review US-004: a 32-character floor rides on the same production-only branch, so dev and test keep
// short secrets. The deployed koda-wk secrets are 64 characters.
const MIN_SECRET_LENGTH = 32;
const PRODUCTION = Joi.string().valid('production').insensitive().required();

function secret(base: Joi.StringSchema): Joi.AnySchema {
  const refuse = base
    .pattern(PLACEHOLDER_SECRET, { invert: true, name: 'placeholder' })
    .min(MIN_SECRET_LENGTH)
    .messages({
      'string.pattern.invert.name': '{{#label}} is a change-me placeholder; set a real secret',
      'string.min': '{{#label}} must be at least {{#limit}} characters; set a real secret',
    });
  return base
    .when('ENV_NAME', { is: PRODUCTION, then: refuse })
    .when('NODE_ENV', { is: PRODUCTION, then: refuse });
}

const envSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),
  API_PORT: Joi.number().integer().default(3100),
  GLOBAL_PREFIX: Joi.string().default('api'),
  DATABASE_URL: Joi.string().required(),
  JWT_SECRET: secret(Joi.string().required()),
  JWT_EXPIRES_IN: Joi.string().default('15m'),
  JWT_REFRESH_SECRET: secret(Joi.string().required().invalid(Joi.ref('JWT_SECRET'))),
  JWT_REFRESH_EXPIRES_IN: Joi.string().default('7d'),
  API_KEY_SECRET: secret(Joi.string().required()),
  VCS_ENCRYPTION_KEY: Joi.string().hex().length(64).optional(),
  // Provider credential vault (spec §"US-001"): 64 hex chars, deliberately separate from
  // VCS_ENCRYPTION_KEY so a compromised key is not shared with the forge token store.
  // Unset = the vault is off; the API still boots.
  PROVIDER_CREDENTIAL_ENCRYPTION_KEY: Joi.string().hex().length(64).optional(),
  // Account 2FA (spec §"US-001"): 64 hex characters sealing the stored TOTP secrets, deliberately
  // separate from the provider credential vault. Unset = 2FA off; the API still boots.
  TWO_FACTOR_ENCRYPTION_KEY: Joi.string().hex().length(64).optional(),
  VCS_DEFAULT_POLLING_INTERVAL_MS: Joi.number().integer().min(60000).optional(),
  GITHUB_API_URL: Joi.string().uri().optional(),
  RAG_IN_MEMORY_ONLY: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .optional(),
  OUTBOX_RELAY_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .optional(),
  WEBHOOK_SIGNATURE_V1_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .optional(),
  CI_WEBHOOK_REQUIRE_V2: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .optional(),
  OUTBOX_RETENTION_DAYS: Joi.number()
    .integer()
    .min(0)
    .optional(),
  WEBHOOK_DELIVERY_RETENTION_DAYS: Joi.number().integer().min(0).max(3_650).optional(),
  APPROVAL_RETENTION_DAYS: Joi.number().integer().min(0).max(3_650).optional(),
  AUDIT_RETENTION_DAYS: Joi.number().integer().min(0).max(3_650).optional(),
  // thread-images US-010: the attached-image window of the nightly thread-image purge.
  THREAD_IMAGE_RETENTION_DAYS: Joi.number().integer().min(0).max(3_650).optional(),
  NOTIFICATION_RETENTION_DAYS: Joi.number()
    .integer()
    .min(0)
    .optional(),
  // Fleet S4b §1 (email.config.ts enforces the SMTP_URL-dependent requirements).
  // Empty means "email off", so blanks from `${VAR:-}` compose interpolation must pass (review I1).
  SMTP_URL: Joi.string().allow('').optional(),
  EMAIL_FROM: Joi.string().allow('').optional(),
  WEB_PUBLIC_URL: Joi.string().uri({ scheme: ['http', 'https'] }).allow('').optional(),
  // operator-telegram US-001: blank means "Telegram off". The token's format is checked in
  // telegram.config.ts, not here: a failed Joi pattern prints the value, and this value is a credential.
  TELEGRAM_BOT_TOKEN: Joi.string().allow('').optional(),
  EMAIL_DELAY_SEC: Joi.number().integer().min(0).optional(),
  EMAIL_APPROVAL_DELAY_SEC: Joi.number().integer().min(0).optional(),
  EMAIL_MAX_ATTEMPTS: Joi.number().integer().min(1).optional(),
  INVITE_TTL_DAYS: Joi.number().integer().min(1).max(30).optional(),
  // Digits-only to match the class-validator `@Matches(/^\d+$/)` rule in
  // live.config.ts (`Joi.number()` would coerce '1e3' / '100.0' and diverge).
  LIVE_HEARTBEAT_MS: Joi.string()
    .pattern(/^\d+$/)
    .custom((value: string, helpers) => (Number(value) >= 100 ? value : helpers.error('number.min')))
    .optional(),
  // US-001: `WEBHOOK_ALLOWED_HOSTS` is parsed through `parseAllowedHosts` so a bad
  // entry refuses boot. The custom rule turns the parser's `Error` into a Joi
  // detail keyed on `WEBHOOK_ALLOWED_HOSTS`.
  WEBHOOK_ALLOWED_HOSTS: Joi.string()
    .allow('')
    .custom((value: string, helpers) => {
      try {
        parseAllowedHosts(value);
        return value;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'invalid value';
        return helpers.error('any.invalid', { message });
      }
    })
    .messages({ 'any.invalid': '{{#message}}' })
    .optional(),
  // Fleet S1: GitHub App used to broker runner git access (spec §7.1).
  GITHUB_APP_ID: Joi.string().pattern(/^\d+$/).optional(),
  GITHUB_APP_PRIVATE_KEY_FILE: Joi.string().optional(),
  GITHUB_APP_SLUG: Joi.string().pattern(/^[a-z0-9-]+$/).optional(),
  GITHUB_APP_WEBHOOK_SECRET: Joi.string().min(16).optional(),
  FLEET_WEBHOOK_PUBLIC_URL: Joi.string().uri({ scheme: ['http', 'https'] }).optional(),
  FLEET_ENROLLMENT_TTL_SEC: Joi.number().integer().min(60).max(604_800).optional(),
  FLEET_HTTP_TIMEOUT_MS: Joi.number().integer().min(1000).max(60_000).optional(),
  FLEET_RUNNER_OFFLINE_SEC: Joi.number().integer().min(10).max(3_600).optional(),
  FLEET_JOB_CRASH_SEC: Joi.number().integer().min(30).max(86_400).optional(),
  FLEET_SYNC_WAIT_MS: Joi.number().integer().min(0).max(60_000).optional(),
  FLEET_SWEEP_ENABLED: Joi.string().pattern(/^(true|false)$/i).optional(),
  FLEET_APPROVAL_SWEEP_MS: Joi.number().integer().min(100).max(60_000).optional(),
  FLEET_TEST_HOOKS: Joi.string().pattern(/^(true|false)$/i).optional(),
  FLEET_TEST_FAKE_NAX_FILES: Joi.string().pattern(/^(true|false)$/i).optional(),
  FLEET_BUNDLE_MAX_BYTES: Joi.number().integer().min(1_024).max(2_147_483_647).optional(),
  FLEET_ARTIFACT_DIR: Joi.string().optional(),
  FLEET_GITLAB_BOT_NAME: Joi.string().max(100).optional(),
  FLEET_GITLAB_BOT_EMAIL: Joi.string().email({ tlds: false }).optional(),
  FLEET_LOG_SCAN_BYTES: Joi.number().integer().min(65_536).max(16_777_216).optional(),
  FLEET_LOG_RETENTION_DAYS: Joi.number().integer().min(0).max(3_650).optional(),
  FLEET_ENROLLMENT_RETENTION_DAYS: Joi.number().integer().min(0).max(3_650).optional(),
  FLEET_GIT_TOKEN_REUSE_MARGIN_SEC: Joi.number().integer().min(1).max(3_600).optional(),
  FLEET_GITLAB_TOKEN_TTL_SEC: Joi.number().integer().min(60).max(86_400).optional(),
  FLEET_JOB_SILENT_SEC: Joi.number().integer().min(30).max(86_400).optional(),
  FLEET_JOB_SILENT_ERROR_SEC: Joi.number().integer().min(30).max(86_400).optional(),
  FLEET_JOB_START_SEC: Joi.number().integer().min(30).max(86_400).optional(),
  FLEET_JOB_QUEUED_WARN_SEC: Joi.number().integer().min(10).max(86_400).optional(),
  // US-001: how long a job that sends no heartbeat runs before the dashboard reports it.
  FLEET_JOB_LONG_SEC: Joi.number().integer().min(30).max(86_400).optional(),
  // Operator actions US-004: how long a heartbeating job may stay silent before the operator stops it.
  FLEET_JOB_STOP_SILENT_SEC: Joi.number().integer().min(30).max(86_400).optional(),
  // operator-leftovers US-013: how long after a job ended the operator stops what it left behind.
  FLEET_LEFTOVER_STOP_SEC: Joi.number().integer().min(120).max(86_400).optional(),
  // US-002: how long a cancel may go unanswered before the runner is reported as unresponsive.
  FLEET_RUNNER_CANCEL_SEC: Joi.number().integer().min(30).max(86_400).optional(),
  FLEET_PR_REFRESH_MS: Joi.number().integer().min(60_000).max(86_400_000).optional(),
  FLEET_PR_REVIEW_ENABLED: Joi.string().pattern(/^(true|false)$/i).optional(),
  FLEET_PR_REVIEW_POLL_MS: Joi.number().integer().min(60_000).max(86_400_000).optional(),
  FLEET_PR_REVIEW_TICK_MS: Joi.number().integer().min(10_000).max(3_600_000).optional(),
  FLEET_PR_REVIEW_CLAIM_STALE_MS: Joi.number().integer().min(60_000).max(86_400_000).optional(),
  FLEET_PR_REVIEW_MAX_DISPATCH: Joi.number().integer().min(1).max(100).optional(),
  // US-003: the span the dispatch budget is counted over; the default (300000) is the pre-#584 ceiling.
  FLEET_PR_REVIEW_DISPATCH_WINDOW_MS: Joi.number().integer().min(60_000).max(3_600_000).optional(),
  FLEET_FLOW_TICK_MS: Joi.number().integer().min(1_000).max(3_600_000).optional(),
  FLEET_MISSION_TICK_MS: Joi.number().integer().min(1_000).max(3_600_000).optional(),
  // operator-ci-rerun US-004: how often the CI watch reads the watched repositories (s).
  FLEET_CI_POLL_SEC: Joi.number().integer().min(60).max(3_600).optional(),
  FLEET_RELEASE_POLL_SEC: Joi.number().integer().min(300).max(21_600).optional(),
  FLEET_FLOW_MERGE_POLL_MS: Joi.number().integer().min(1_000).max(3_600_000).optional(),
  FLEET_FLOW_PR_WAIT_MS: Joi.number().integer().min(60_000).max(86_400_000).optional(),
  // DispatchAgentDto and normalizeDispatch also forbid '..' within an otherwise valid agent name.
  FLEET_FLOW_REVIEW_AGENT: Joi.string().pattern(AGENT_NAME_RE).pattern(/\.\./, { invert: true }).optional(),
  FLEET_CREDENTIAL_EXPIRY_WARN_DAYS: Joi.number().integer().min(1).max(90).optional(),
}).unknown(true);

export function validate(config: Record<string, unknown>): Record<string, unknown> {
  const { error, value } = envSchema.validate(config, { abortEarly: false });
  if (error) {
    // Preserve field-level detail (e.g. JWT_REFRESH_SECRET when it equals JWT_SECRET)
    // instead of dropping it into a bare ValidationAppException.
    const args: Record<string, string> = {};
    for (const detail of error.details) {
      const path = detail.path.join('.') || 'config';
      args[path] = detail.message;
    }
    // `args` is rendered into the HTTP body; a boot-time failure is read from the
    // process log, which only prints `message` — so name the variables there too.
    const failure = new ValidationAppException(args);
    failure.message = Object.values(args).join('; ');
    throw failure;
  }
  return value as Record<string, unknown>;
}
