import type { RunnerCapabilities, RunnerCredential } from '@nathapp/fleet-protocol';
import type { JobRow } from '../journal/types';
import { parseNaxJson, type NaxCli } from '../nax/nax-cli';
import { checkTrust } from '../nax/trust';
import { interactionReason, parseAllowWrite, parseAuthList, parseDenyRead, parseInteraction, parseRequirements, unavailableCredential, type Requirements } from './nax-json';

/** #406: lets a retrying check stop asking once the job is cancelled. */
export interface JobCheckOptions {
  readonly isCancelled?: () => boolean;
}

/**
 * ok: the machine meets the job's needs, and `denyRead` and `allowWrite` hold the sandbox's read denies and writable
 * paths of the job's resolved config, null only from a runner with no job check configured. Otherwise `reason` is the
 * job's stateReason.
 */
export type JobVerdict =
  /** `timedOut`: nax gave no answer in time and `reason` does not say so; worth asking again. */
  | { readonly ok: false; readonly reason: string; readonly timedOut?: true }
  | { readonly ok: true; readonly denyRead: readonly string[] | null; readonly allowWrite: readonly string[] | null };

const UNRESOLVED: JobVerdict = { ok: true, denyRead: null, allowWrite: null };
const refused = (reason: string): JobVerdict => ({ ok: false, reason });
const RULES_UNREADABLE = 'sandbox rules not readable';

/** The lists the job's profile takes over from the resolved config, or null when one cannot be read. */
function sandboxLists(report: unknown): { readonly denyRead: readonly string[]; readonly allowWrite: readonly string[] } | null {
  const denyRead = parseDenyRead(report);
  const allowWrite = parseAllowWrite(report);
  return denyRead === null || allowWrite === null ? null : { denyRead, allowWrite };
}

/** The job's chain as nax resolves it in the clone. */
function resolveConfig(nax: NaxCli, job: JobRow, repoDir: string, timeoutMs: number | undefined): Promise<ReturnType<typeof parseNaxJson>> {
  const { profiles } = job.assign;
  const chain = profiles.length > 0 ? ['--profile', profiles.join(',')] : [];
  return nax.run(['config', '-d', repoDir, ...chain, '--json'], { cwd: repoDir, timeoutMs }).then(parseNaxJson);
}

/** D104: can this machine run the job? Asked in the clone, after checkout, before nax spawns. */
export interface JobCheck {
  /**
   * The whole row, not just `assign`: C10 resolves a provider through this job epoch's provider-key socket, which is keyed by the job and its lease epoch.
   */
  check(job: JobRow, repoDir: string, options?: JobCheckOptions): Promise<JobVerdict>;
}

/** Static capabilities (D95) and unit specs: no post-checkout check. */
export const NO_JOB_CHECK: JobCheck = { check: async () => UNRESOLVED };

/**
 * The kinds whose job profile forces nax's OS sandbox on (spec ruling 3, US-001). `jobProfileContent` writes
 * `execution.sandbox.enabled: true` for exactly these, so only these require a working sandbox probe.
 */
export const FORCED_SANDBOX_COMMANDS: readonly string[] = ['RUN', 'REVIEW', 'FIX', 'AGENT', 'PHASE'];

/** Is `command` one of the kinds `jobProfileContent` sandboxes? */
export function requiresSandbox(command: string): boolean {
  return FORCED_SANDBOX_COMMANDS.includes(command);
}

/** Placement's order (apps/api/src/fleet/jobs/placement-rules.ts `capabilityMisfit`): protocol, providers, sandbox. */
export function firstMismatch(
  requirements: Requirements,
  caps: Pick<RunnerCapabilities, 'nax' | 'sandbox'>,
  credentials: readonly RunnerCredential[],
): string | null {
  if (!caps.nax.protocols.includes(requirements.transport)) return `capability mismatch: protocol ${requirements.transport}`;
  for (const id of requirements.providers) {
    const credential = credentials.find((c) => c.providerId === id);
    if (!credential) return `capability mismatch: provider ${id} missing`;
    if (!credential.available) return `capability mismatch: provider ${id} unavailable`;
  }
  if (requirements.sandbox && !caps.sandbox.available) return 'capability mismatch: sandbox';
  return null;
}

export interface NaxJobCheckDeps {
  readonly nax: NaxCli;
  /** The last probe report (`CapabilityReporter.latest`). */
  readonly capabilities: () => RunnerCapabilities | null;
  /**
   * D111: this check runs inside the per-repo mutex, so it is bounded well below the probe's `naxCallTimeoutMs`: a
   * wedged nax must not hold every other job on the same repo.
   */
  readonly timeoutMs?: number;
  /**
   * C10 US-009: is `providerId` grantable to this job through its provider-key socket? It is the same lookup the socket
   * answers with (`CredentialBroker.providerKeyGranted`), so a vault-only machine is not refused for a key koda holds.
   * Absent (a runner with no provider cache, a spec): only the machine's own `nax auth` listing counts.
   */
  readonly providerKey?: (job: JobRow, providerId: string) => Promise<boolean>;
}

/** Marks the wait when a caller injects no `timeoutMs`; the daemon always passes `tuning.jobCheckTimeoutMs`. */
const VAULT_LOOKUP_TIMEOUT_MS = 10_000;

/** D104, S1 spec §2.1: trust, the job's chain resolved in the clone, its interaction plugin (#207), then the machine's report and a fresh auth listing. */
export class NaxJobCheck implements JobCheck {
  constructor(private readonly deps: NaxJobCheckDeps) {}

  async check(job: JobRow, repoDir: string): Promise<JobVerdict> {
    const { nax, timeoutMs } = this.deps;
    const { assign } = job;
    // Both are local reads nax answers from its own config, so they go together rather than one timeout apart (D111).
    const [trust, json] = await Promise.all([
      checkTrust(nax, repoDir, timeoutMs),
      resolveConfig(nax, job, repoDir, timeoutMs),
    ]);
    if (!trust.trusted) return refused(trust.reason);
    if (!json.ok) return refused(`capability mismatch: profile resolve failed (${json.code})`);
    const parsedRequirements = parseRequirements(json.value);
    if (!parsedRequirements) return refused('capability mismatch: profile resolve failed (NAX_OUTPUT_UNPARSEABLE)');
    const lists = sandboxLists(json.value);
    if (!lists) return refused(RULES_UNREADABLE);
    const met: JobVerdict = { ok: true, ...lists };
    const forceSandbox = requiresSandbox(assign.command);
    const requirements = forceSandbox ? { ...parsedRequirements, sandbox: true } : parsedRequirements;
    // #207 spec §3.3: nax merged the job's real chain (repo config included), so this is the exact check; placement's
    // per-profile check is an approximation. An absent or unknown result (older nax) passes.
    const interaction = parseInteraction(json.value);
    if (interaction && !interaction.check.ok) return refused(`capability mismatch: ${interactionReason(interaction.check)}`);
    const caps = this.deps.capabilities();
    if (!caps) return met;   // the daemon does not start in nax mode without a first report
    const credentials = await this.credentials(job, repoDir, requirements.providers, caps.providerVault === true);
    const mismatch = typeof credentials === 'string' ? credentials : firstMismatch(requirements, caps, credentials);
    return mismatch === null ? met : refused(mismatch);
  }

  /**
   * A fresh listing: a credential may have expired, or been added, since the last probe. A string is the failure.
   * D99: a provider nax did not list (or listed as a row we cannot carry) is unavailable, the same answer the probe
   * gives — `missing` is permanent to placement, so it must not stand for "nax could not tell us".
   *
   * C10 US-009: on a vault runner (`providerVault`) `nax auth list` cannot see a koda key — its own process has no
   * `KODA_PROVIDER_CRED_SOCKET`, and the machine holds no file credential — so a provider the machine cannot serve
   * locally is asked of the job's provider-key socket before it is refused. A grant means the spawned nax will resolve
   * the key through the exec helper; no grant keeps today's refusal, which names the provider.
   */
  private async credentials(job: JobRow, repoDir: string, providers: readonly string[], vault: boolean): Promise<readonly RunnerCredential[] | string> {
    if (providers.length === 0) return [];
    const json = parseNaxJson(await this.deps.nax.run(['auth', 'list', '--json', ...providers], { cwd: repoDir, timeoutMs: this.deps.timeoutMs }));
    const parsed = json.ok ? parseAuthList(json.value) : null;
    if (!parsed) return `capability mismatch: auth list failed (${json.ok ? 'NAX_OUTPUT_UNPARSEABLE' : json.code})`;
    const byId = new Map(parsed.credentials.map((c) => [c.providerId, c] as const));
    const resolved = providers.map((id) => byId.get(id) ?? unavailableCredential(id));
    if (!vault) return resolved;
    const unmet = [...new Set(resolved.filter((c) => !c.available).map((c) => c.providerId))];
    if (unmet.length === 0) return resolved;
    // Asked together: the socket answers each provider from the same sync tick, so N lookups cost one round trip.
    const answers = await Promise.all(unmet.map((id) => this.vaultGranted(job, id)));
    const granted = new Set(unmet.filter((_id, index) => answers[index] === true));
    return resolved.map((credential) => (granted.has(credential.providerId) ? { ...credential, available: true } : credential));
  }

  /**
   * C10: one provider looked up through the job's provider-key socket, bounded like the nax calls beside it (D111): the
   * broker waits up to 55 s for a sync answer, and a job must not hold the repo mutex that long. A lookup that throws
   * is no grant — the job would otherwise start without a key, and the refusal names the provider instead.
   */
  private async vaultGranted(job: JobRow, providerId: string): Promise<boolean> {
    const lookup = this.deps.providerKey;
    if (!lookup) return false;
    const timeoutMs = this.deps.timeoutMs ?? VAULT_LOOKUP_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    try {
      return await Promise.race([lookup(job, providerId).catch(() => false), expired]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface StaticJobCheckDeps {
  /** Asked for the job's config alone: its sandbox read denies, never a capability. */
  readonly nax: NaxCli;
  readonly capabilities: () => RunnerCapabilities | null;
  readonly timeoutMs?: number;
}

/**
 * D95 static mode (`runner.json` carries the capabilities): nax is never probed, so trust and the job's needs are not
 * checked here. The one requirement this mode can still honour is the sandbox the job profile itself forces on
 * (review B2): placement does not require a sandbox for RUN, REVIEW, FIX, AGENT and PHASE, so without this check an otherwise
 * compatible job reaches a nax run on a host whose own report says there is no sandbox. The job's config is still
 * resolved, because the job profile must hold the repository's own read denies and writable paths.
 */
export class StaticJobCheck implements JobCheck {
  constructor(private readonly deps: StaticJobCheckDeps) {}

  async check(job: JobRow, repoDir: string): Promise<JobVerdict> {
    const caps = requiresSandbox(job.assign.command) ? this.deps.capabilities() : null;
    // No report yet: the check passes, as it does in nax mode.
    if (caps !== null && !caps.sandbox.available) return refused('capability mismatch: sandbox');
    const json = await resolveConfig(this.deps.nax, job, repoDir, this.deps.timeoutMs);
    if (!json.ok && json.code === 'NAX_TIMEOUT') return { ok: false, reason: RULES_UNREADABLE, timedOut: true };
    const lists = json.ok ? sandboxLists(json.value) : null;
    return lists ? { ok: true, ...lists } : refused(RULES_UNREADABLE);
  }
}
