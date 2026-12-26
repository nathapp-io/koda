import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RelayEndpoint } from '../approvals/approval-relay';
import { NAX_TRIGGER_NAMES } from '../approvals/nax-triggers';
import { PROVIDER_CRED_SOCKET_ENV } from '../credentials/provider-cred';
import { assertSegment } from '../paths/safe-segment';

/**
 * Design §2 step 5: `<owner>/<repo>` lowercased, every character outside [a-z0-9_-] replaced by `-`, leading
 * `-`, `_` and `.` stripped, truncated to 55, then `-` and the first 8 hex of SHA-256(`<owner>/<repo>`).
 * nax requires /^[a-z0-9_-]+$/, at most 64 characters, not starting with `.` or `_`.
 */
export function projectNameFor(owner: string, repo: string): string {
  const key = `${owner}/${repo}`;
  const base = key.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[-_.]+/, '').slice(0, 55);
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 8);
  return `${base === '' ? 'repo' : base}-${hash}`;
}

export const jobProfileName = (jobId: string): string => `koda-job-${assertSegment('jobId', jobId)}`;

export const jobProfilePath = (naxHome: string, jobId: string): string => join(naxHome, 'profiles', `${jobProfileName(jobId)}.json`);

export interface RelayOverlay {
  readonly bashMode: 'gated' | 'escalate';
  readonly approvalTimeoutSec: number;
  readonly endpoint: RelayEndpoint;
}

/**
 * fleet #370 (US-009): the repo's rule override, materialized into the job directory and named here. nax reads
 * the rules from `rules.overrideDir` (merged with the checkout's own rules, or replacing them) and the project
 * context from `projectContext.file`.
 */
export interface JobProfileContext {
  readonly rules: { readonly overrideDir: string; readonly overrideMode: 'merge' | 'replace' };
  readonly projectContext?: { readonly file: string; readonly mode: 'append' | 'replace' };
}

/** The overlay the profile gains when a job carries a rule override; absent, the profile is unchanged. */
const contextOverlay = (context?: JobProfileContext): Record<string, unknown> => context === undefined ? {} : {
  context: {
    rules: { overrideDir: context.rules.overrideDir, overrideMode: context.rules.overrideMode },
    ...(context.projectContext === undefined ? {} : { projectContext: { file: context.projectContext.file, mode: context.projectContext.mode } }),
  },
};

/**
 * flow-handoff US-007: a handoff RUN publishes the PR under koda's own forge identity. The job profile deep-merges
 * after the repo config, so this key wins whatever the repo's own `workflow.publish` says.
 */
const publishOverlay = (publishPr?: boolean): Record<string, unknown> => publishPr === true ? { workflow: { publish: 'pr' } } : {};

/** What a job's profile holds beside where it writes and what it may cost. */
export interface JobProfileOptions {
  /**
   * The paths no sandboxed command may read. It replaces the list of every earlier layer, so the caller passes the
   * repository's own entries with it.
   */
  readonly denyRead: readonly string[];
  readonly modelAliases?: Readonly<Record<string, string>>;
  readonly context?: JobProfileContext;
  readonly publishPr?: boolean;
  /** Forces the sandbox on. */
  readonly sandbox?: boolean;
}

export interface WriteJobProfileOptions extends JobProfileOptions {
  readonly relay?: RelayOverlay;
  readonly botCostLimitUsd?: number;
}

/**
 * Spec §4.1 / plan D275. Profiles deep-merge after the repo config, so these keys win; callbackPort 0 overrides a
 * pinned one. `quality.extraStripEnvVars` keeps the provider-key socket variable out of the repository and agent
 * commands nax runs (nax and its `provider-cred` helper still get it); it adds to the repo's `stripEnvVars` rather
 * than replacing it, and an older nax ignores it.
 */
export function jobProfileContent(outputDir: string, projectName: string, relay: RelayOverlay | undefined, botCostLimitUsd: number | undefined, options: JobProfileOptions): Record<string, unknown> {
  const { denyRead, modelAliases, context, publishPr, sandbox } = options;
  const bot = botCostLimitUsd === undefined ? {} : { bot: { costLimit: botCostLimitUsd } };
  // fleet-agent-job US-008: a flow passes `model: 'reviewer'` with `modelAliases: { reviewer: 'acp:claude' }`; nax
  // resolves the alias in this profile. An absent or empty map adds no key, so every other job's profile is unchanged.
  const agent = modelAliases === undefined || Object.keys(modelAliases).length === 0 ? {} : { agent: { modelAliases: { ...modelAliases } } };
  const execution = {
    sandbox: { ...(sandbox === true ? { enabled: true } : {}), filesystem: { denyRead: [...denyRead] } },
    ...(relay === undefined ? {} : { bashApproval: relay.bashMode, approvalTimeout: relay.approvalTimeoutSec * 1000 }),
  };
  const quality = { extraStripEnvVars: [PROVIDER_CRED_SOCKET_ENV] };
  const profile = { outputDir, name: projectName, quality, ...bot, ...agent, ...contextOverlay(context), ...publishOverlay(publishPr), execution };
  if (!relay) return profile;
  return {
    ...profile,
    interaction: {
      plugin: 'webhook',
      config: { url: relay.endpoint.url, secret: relay.endpoint.secret, requireSecret: true, callbackPort: 0 },
      triggers: Object.fromEntries(NAX_TRIGGER_NAMES.map((name) => [name, false])),
    },
  };
}

/** A raw overlay is appended last to the chain; it must exist until nax exits (SP-1). Mode 0600: it may hold the relay secret. */
export async function writeJobProfile(naxHome: string, jobId: string, outputDir: string, projectName: string, options: WriteJobProfileOptions): Promise<string> {
  const path = jobProfilePath(naxHome, jobId);
  await mkdir(join(naxHome, 'profiles'), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const content = jobProfileContent(outputDir, projectName, options.relay, options.botCostLimitUsd, options);
  await writeFile(tmp, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
  return path;
}

/** The read denies the job's profile holds; null when the profile or its list cannot be read. */
export async function readProfileDenyRead(naxHome: string, jobId: string): Promise<readonly string[] | null> {
  try {
    const profile = JSON.parse(await readFile(jobProfilePath(naxHome, jobId), 'utf8')) as { execution?: { sandbox?: { filesystem?: { denyRead?: unknown } } } } | null;
    const denyRead = profile?.execution?.sandbox?.filesystem?.denyRead;
    return Array.isArray(denyRead) && denyRead.every((entry) => typeof entry === 'string') ? (denyRead as string[]) : null;
  } catch {
    return null;
  }
}

export async function deleteJobProfile(naxHome: string, jobId: string): Promise<void> {
  await rm(jobProfilePath(naxHome, jobId), { force: true });
}

/** A crash can leave profiles of finished jobs behind; the daemon removes those at start. */
export async function sweepOrphanProfiles(naxHome: string, keepJobIds: ReadonlySet<string>): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(join(naxHome, 'profiles'));
  } catch {
    return [];
  }
  const orphans = names.filter((name) => {
    const m = /^koda-job-(.+)\.json$/.exec(name);
    return m !== null && !keepJobIds.has(m[1]);
  });
  await Promise.all(orphans.map((name) => rm(join(naxHome, 'profiles', name), { force: true })));
  return orphans;
}
