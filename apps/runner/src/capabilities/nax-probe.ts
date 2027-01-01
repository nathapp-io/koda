import type { Dirent } from 'node:fs';
import { canListProcesses } from '../executor/phase-job/leftover-processes';
import type { Catalog } from '@nathapp/nax-ai';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  InteractionCheck, NaxProtocol, ProfileNeeds, RunnerCapabilities, RunnerCredential, ThreadAcpModelEfforts, ThreadAcpOffer, ThreadAgent,
} from '@nathapp/fleet-protocol';
import { withoutCredentialVars } from '../credentials/credential-env';
import { sanitizeDiagnostic } from '../diagnostics';
import { errorMessage } from '../errors';
import { PROFILE_NAME, RESERVED_PREFIX } from '../executor/nax-process';
import { parseNaxJson, parseNaxVersion, readNaxVersion, relaySupported, versionAtLeast, type NaxCli } from '../nax/nax-cli';
import type { Now } from '../time';
import type { AcpAgentProbe } from './acp-agent-probe';
import type { AcpModelVariantStore } from './acp-model-variant-store';
import type { CapabilityProbe, ProbeResult } from './capability-probe';
import { mapLimit } from './map-limit';
import { readProfileDescription } from './profile-description';
import { nativeModelsForProviders, readNativeModelConfig, tierProvidersFor } from '../thread/native-models';
import { loadBundledCatalog } from '../thread/cost-estimate';
import {
  MAX_PROVIDERS_PER_PROFILE, parseAuthList, parseInteraction, parseRequirements, parseSandboxProbe, toProfileNeeds, unavailableCredential,
  type Interaction,
} from './nax-json';

/** The server validator's limits (apps/api/src/fleet/common/capabilities.ts). */
export const MAX_PROFILES = 64;
export const MAX_CREDENTIALS = 64;
/** D113: the same validator rejects a report over this many bytes, whole, which disables placement for this runner. */
export const MAX_REPORT_BYTES = 65_536;
const PROFILE_CONCURRENCY = 4;
const TOOL_TIMEOUT_MS = 10_000;
/** Missions: this runner takes a phase through to its push, so it may report `missions`. */
export const MISSIONS_READY = true;
/** Missions: the oldest nax a mission phase runs on. */
const MISSIONS_MIN_NAX_VERSION: readonly [number, number, number] = [0, 96, 26];

/** #207 spec §3.2: one wording for the base config and for a profile. */
function interactionWarning(subject: string, interaction: Interaction): string {
  const { plugin, code } = interaction.check;
  const detail = interaction.message === null ? '' : ` (${sanitizeDiagnostic(interaction.message)})`;
  return `interaction ${plugin ?? 'unknown'} failed for ${subject}: ${code ?? 'INTERACTION_INIT_FAILED'}${detail}`;
}

/**
 * US-004: why one ACP agent is not usable right now, in the runner's own words — the agent's stderr never leaves this
 * host, so only the code and the time are reported. A kept offer (`loggedIn: true`, from the offer memory) is
 * launchable and stays in `acp`, so its wording says the agent is still offered and when it was last confirmed.
 */
function acpWarning(offer: ThreadAcpOffer): string[] {
  const error = offer.lastError;
  if (error === undefined) return [];
  if (offer.loggedIn === true && offer.checkedAt !== undefined) {
    return [`ACP agent ${offer.agent} probe failed (${error.code}); reporting the offer confirmed at ${offer.checkedAt}`];
  }
  return [`ACP agent ${offer.agent} is not ready: probe ${error.code}`];
}

/**
 * cursor-reasoning-efforts US-006: the per-agent model/effort map the report carries, restricted to the agents this
 * report itself confirms (launchable and logged in). A table the store still holds for an agent the probe just missed
 * is not reported: the API may place a keyed pair only against a confirmed offer, and the age-out of a confirmed offer
 * is `createAcpOfferMemory`'s, so an agent's entry lives exactly as long as its offer.
 */
function reportedModelEfforts(confirmed: readonly ThreadAgent[], store: AcpModelVariantStore | undefined): ThreadAcpModelEfforts | undefined {
  if (store === undefined) return undefined;
  const efforts = store.efforts();
  const reported: ThreadAcpModelEfforts = {};
  for (const agent of confirmed) {
    const models = efforts[agent];
    if (models !== undefined && Object.keys(models).length > 0) reported[agent] = models;
  }
  return Object.keys(reported).length === 0 ? undefined : reported;
}

export interface EmptyDir {
  readonly dir: string;
  remove(): Promise<void>;
}

export interface NaxProbeDeps {
  readonly nax: NaxCli;
  readonly naxHome: string;
  readonly now: Now;
  /** D101: true when `<command> --version` exits 0. */
  readonly toolWorks: (command: string) => Promise<boolean>;
  /** D98: machine profiles are resolved from a directory with no project config. */
  readonly makeEmptyDir?: () => Promise<EmptyDir>;
  /**
   * thread-agents-modes US-002: the ACP agents this machine can start and run, probed beside the nax calls. Absent on
   * a caller that does not probe them (every daemon test but the ACP one), which reports `acp: []`.
   */
  readonly acpProbe?: AcpAgentProbe;
  /**
   * C10 US-010: true exactly when this machine's global nax config names koda's `provider-cred` helper. Absent on a
   * caller that does not check (every test but the vault ones), which reports no `providerVault`.
   */
  readonly vaultHelper?: () => Promise<boolean>;
  /**
   * cursor-reasoning-efforts US-006: the table the ACP probe records (US-005) and a session open resolves a Cursor
   * pair against. Read only after `acpProbe()` resolves, because the probe writes it inside the same `Promise.all`;
   * absent on a caller that does not probe ACP agents, which reports no `threadAcpModelEfforts`.
   */
  readonly acpModelVariants?: AcpModelVariantStore;
  /** US-004: normalized native model catalog; defaults to nax-ai's bundled catalog. */
  readonly loadCatalog?: () => Promise<Catalog>;
  /** Default `MISSIONS_READY`; a spec sets it to see what the report will say. */
  readonly missionsReady?: boolean;
  /** Default `canListProcesses`: a phase ends what it left, which needs a process listing. */
  readonly listsProcesses?: () => Promise<boolean>;
  /** operator-leftovers US-008: true when marked job processes can be listed on this host. */
  readonly listsMarkedProcesses?: () => Promise<boolean>;
  /**
   * operator-actions US-008: true when a service manager starts this runner again after it exits. A runner started
   * by hand (or under a unit written before the supervisor variable) would stay down, so it reports no `restart`.
   */
  readonly supervised?: boolean;
}

export async function makeEmptyDir(): Promise<EmptyDir> {
  const dir = await mkdtemp(join(tmpdir(), 'koda-runner-probe-'));
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}

/** D101: `Bun.which` first, then `<command> --version` with a 10 s timeout and no forge token in its environment. */
export async function toolWorks(command: string): Promise<boolean> {
  const path = Bun.which(command);
  if (!path) return false;
  try {
    const proc = Bun.spawn([path, '--version'], {
      stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: TOOL_TIMEOUT_MS, killSignal: 'SIGKILL', env: { ...withoutCredentialVars(process.env) },
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

/** D98: `<naxHome>/profiles/*.json` names without koda's job overlays, sorted by code unit. */
export interface ProfileListing {
  readonly names: readonly string[];
  /** D112: the directory exists but could not be read, so this machine's profile list is unknown, not empty. */
  readonly warning: string | null;
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export async function listProfileNames(naxHome: string): Promise<ProfileListing> {
  const dir = join(naxHome, 'profiles');
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // ENOENT/ENOTDIR: nax has no profiles here, which is an answer. Anything else is a failure we must not answer "none" for.
    if (code === 'ENOENT' || code === 'ENOTDIR') return { names: [], warning: null };
    return { names: [], warning: `cannot read ${dir} (${code ?? 'unknown error'}): this machine reports no profiles` };
  }
  const names = entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.json'))
    .map((entry) => entry.name.slice(0, -'.json'.length))
    .filter((name) => !name.startsWith(RESERVED_PREFIX))
    .sort(byCodeUnit);
  return { names, warning: null };
}

type Resolved =
  | { readonly name: string; readonly needs: ProfileNeeds; readonly warning?: string }
  | { readonly name: string; readonly error: string };

interface ProfileScan {
  readonly profiles: Record<string, ProfileNeeds>;
  readonly providers: readonly string[];
  readonly warnings: readonly string[];
}

const byProviderId = (a: RunnerCredential, b: RunnerCredential): number => (a.providerId < b.providerId ? -1 : a.providerId > b.providerId ? 1 : 0);

const reportBytes = (caps: RunnerCapabilities): number => Buffer.byteLength(JSON.stringify(caps), 'utf8');
const neededProviders = (profiles: RunnerCapabilities['profiles']): ReadonlySet<string> => new Set(Object.values(profiles).flatMap((needs) => needs.providers));

/**
 * D113: the per-item limits are not enough — the server also rejects a report over `MAX_REPORT_BYTES` whole, which
 * disables placement for this runner, so the probe sheds entries instead of sending one. Least load-bearing first:
 * credentials no kept profile needs, then profiles from the end (placement already reads a name it does not report as
 * unknowable, so the kept set stays a stable prefix), then whatever is still over.
 *
 * C10 US-010 (AC-10): the caller passes an optional boolean flag (`providerVault`) that it may strip afterwards, so
 * that flag is always part of the object measured here — a runner without it reserves the same bytes and sheds the
 * same entries. The cost is that such a runner may drop one entry it could have kept; the gain is that enabling the
 * vault never changes which other capabilities this machine reports.
 */
export function boundReport(caps: RunnerCapabilities): { readonly capabilities: RunnerCapabilities; readonly warnings: readonly string[] } {
  if (reportBytes(caps) <= MAX_REPORT_BYTES) return { capabilities: caps, warnings: [] };
  const warnings: string[] = [];
  const over = `the report would exceed the server's ${MAX_REPORT_BYTES}-byte cap`;
  let bounded = caps;
  const totalCatalog = bounded.threadNativeCatalog?.length ?? 0;
  let shedCatalog = 0;
  while (bounded.threadNativeCatalog !== undefined && bounded.threadNativeCatalog.length > 0 && reportBytes(bounded) > MAX_REPORT_BYTES) {
    const retained = bounded.threadNativeCatalog.slice(0, -1);
    bounded = retained.length === 0
      ? Object.fromEntries(Object.entries(bounded).filter(([key]) => key !== 'threadNativeCatalog')) as RunnerCapabilities
      : { ...bounded, threadNativeCatalog: retained };
    shedCatalog += 1;
  }
  if (shedCatalog > 0) warnings.push(`reported ${totalCatalog - shedCatalog} of ${totalCatalog} native catalog models: ${over}`);
  // B1: only while the report is still over. Shedding enough catalog entries can make it fit on its own, and a
  // credential no profile needs is exactly the thread-only provider whose catalog models the report just kept: the API
  // places a thread on them, and `threadNativeModels` reads the credential to decide the provider is eligible, so
  // dropping it here would make an admitted thread answer `model_unknown`.
  if (reportBytes(bounded) > MAX_REPORT_BYTES) {
    const needed = neededProviders(bounded.profiles);
    const extras = bounded.credentials.filter((c) => !needed.has(c.providerId)).length;
    if (extras > 0) {
      bounded = { ...bounded, credentials: bounded.credentials.filter((c) => needed.has(c.providerId)) };
      warnings.push(`dropped ${extras} credential(s) no reported profile needs: ${over}`);
    }
  }
  const profileCount = Object.keys(bounded.profiles).length;
  let shedProfiles = 0;
  while (shedProfiles < profileCount && reportBytes(bounded) > MAX_REPORT_BYTES) {
    bounded = { ...bounded, profiles: Object.fromEntries(Object.entries(bounded.profiles).slice(0, -1)) };
    shedProfiles += 1;
  }
  if (shedProfiles > 0) warnings.push(`reported ${profileCount - shedProfiles} of ${profileCount} profiles: ${over}`);
  let shedCredentials = 0;
  while (bounded.credentials.length > 0 && reportBytes(bounded) > MAX_REPORT_BYTES) {
    bounded = { ...bounded, credentials: bounded.credentials.slice(0, -1) };
    shedCredentials += 1;
  }
  if (shedCredentials > 0) warnings.push(`dropped ${shedCredentials} more credential(s): ${over}`);
  return { capabilities: bounded, warnings };
}

/** C10 US-010 (AC-10): the flag is a reserved byte in every report, and a runner that has no vault does not report it. */
function withoutProviderVault(caps: RunnerCapabilities): RunnerCapabilities {
  const { providerVault: _reserved, ...rest } = caps;
  return rest;
}

/** Design §3.2 over nax's JSON commands (D98-D101). Throws NaxUnavailableError when nax is missing or older than 0.83.1. */
export class NaxCapabilityProbe implements CapabilityProbe {
  constructor(private readonly deps: NaxProbeDeps) {}

  async probe(): Promise<ProbeResult> {
    const empty = await (this.deps.makeEmptyDir ?? makeEmptyDir)();
    try {
      const version = await readNaxVersion(this.deps.nax, empty.dir);
      const [scan, base, sandbox, protocols, tools, botReview, agentsRun, acp, vault] = await Promise.all([
        this.scanProfiles(empty.dir), this.baseInteraction(empty.dir), this.sandbox(empty.dir), this.protocols(), this.tools(), this.botReview(empty.dir),
        this.agentsRun(empty.dir), this.acpAgents(), this.vault(),
      ]);
      const builtinExplore = agentsRun && await this.builtinExplore(empty.dir);
      const missions = (this.deps.missionsReady ?? MISSIONS_READY) && agentsRun && await this.missions(empty.dir, version)
        && await (this.deps.listsProcesses ?? canListProcesses)();
      const botFix = botReview && await this.botFix(empty.dir);
      const botRulings = botReview && await this.botRulings(empty.dir);
      const nativeConfig = await readNativeModelConfig(this.deps.naxHome);
      const providers = [...new Set([...scan.providers, ...nativeConfig.providers])].sort();
      const credentials = await this.credentials(empty.dir, providers);
      const availableProviders = new Set(credentials.list.filter((credential) => credential.available).map((credential) => credential.providerId));
      let catalog: Catalog | null = null;
      let catalogWarning: string | undefined;
      try {
        catalog = await (this.deps.loadCatalog ?? loadBundledCatalog)();
      } catch (error) {
        catalogWarning = `native model catalog unavailable: ${sanitizeDiagnostic(errorMessage(error))}`;
      }
      // US-011 (round 1, F2): with the vault enabled, a configured tier is offered for a provider koda may serve even
      // when this machine has no credential for it; the flag is exactly what tells the API this runner's keys can come
      // from koda. Without a vault the advertised list stays what this machine can actually use.
      const threadModels = nativeModelsForProviders(nativeConfig, tierProvidersFor(nativeConfig, availableProviders, vault.enabled), catalog);
      // thread-agents-modes US-002: only an agent that is both launchable and logged in may host a thread; every
      // offer (a logged-out or absent agent included) rides along so the web can say why it is unusable.
      const confirmedAcpAgents = acp.offers.filter((offer) => offer.launchable && offer.loggedIn === true).map((offer) => offer.agent);
      const acpModelEfforts = reportedModelEfforts(confirmedAcpAgents, this.deps.acpModelVariants);
      const bounded = boundReport({
        nax: { version, protocols },
        sandbox: { ...sandbox, probedAt: this.deps.now().toISOString() },
        profiles: scan.profiles,
        credentials: credentials.list,
        threadBackends: {
          native: threadModels.configured ?? threadModels.models,
          acp: confirmedAcpAgents,
          ...(acp.offers.length === 0 ? {} : { acpOffers: acp.offers }),
        },
        // cursor-reasoning-efforts US-006: `acpModelEfforts` was read after `acpAgents()` resolved inside the same
        // `Promise.all`, because that probe is what wrote the Cursor table. It counts in `boundReport`'s byte budget
        // like every other field; only a confirmed agent's entry is reported, and no entry at all omits the key.
        ...(acpModelEfforts === undefined ? {} : { threadAcpModelEfforts: acpModelEfforts }),
        ...(threadModels.models.length === (threadModels.configured ?? threadModels.models).length ? {} : { threadNativeCatalog: threadModels.models }),
        tools,
        executors: ['host'],
        configJobs: true,
        // This runner sets a job's variables on the nax process it starts, so the API may place such a job here.
        jobVariables: true,
        // operator-actions US-008: a service manager starts this runner again after it exits, so the API may ask it
        // to restart. A runner started by hand reports no `restart` and is never asked.
        ...(this.deps.supervised === true ? { restart: true as const } : {}),
        ...(await this.canListMarkedProcesses() ? { leftovers: true as const } : {}),
        // And it opens an ask or full thread session with that thread's variables.
        threadVariables: true,
        threadWrite: true,
        threadModes: true,
        projectThreads: true,
        // Fleet S5b 1d: a WORKSPACE thread runs on the same no-checkout path as a PROJECT one, so the runner
        // advertises it and the API places a WORKSPACE ASSIGN nowhere else.
        workspaceThreads: true,
        // US-011: a PROJECT session prepares its own worktrees on this runner, so the API may attach them (and a
        // worktree-capable PROJECT session a non-`read` mode) to an ASSIGN placed here.
        threadWorktrees: true,
        // US-008: this runner prunes done and idle thread worktrees and reports their removals over sync, so the
        // API may list them in `doneWorktrees` and leave `worktreeCleanup` on its runner row.
        worktreeCleanup: true,
        // Fleet S5b §1: the runner proxies the API's koda tools into a THREAD session, so the API may attach
        // descriptors to the ASSIGN. The tools themselves are defined and executed on the server.
        kodaTools: true,
        projectCode: true,
        // thread-web-tools US-006: this runner serves native threads' web tools through nax-agent's public web
        // entry, so the API may send a `web` block with a native SESSION ASSIGN.
        threadWeb: true,
        threadImages: true,
        threadMcp: true,
        threadMcpComposer: true,
        threadMcpOAuth: true,
        threadPublishPr: true,
        // mock-publish: this runner writes a thread's approved mocks into the worktree on PUBLISH.
        threadMocks: true,
        threadSteer: true,
        // US-004: this runner uploads each worktree's drafted spec to the API, so a thread may show the draft.
        threadSpecVersions: true,
        // C10 US-010: this machine's nax asks koda for provider keys, so a job here needs no `nax auth` per provider.
        // The key is always present while `boundReport` measures, so the byte budget (and therefore every trimming
        // decision) is the same with and without a helper; it is stripped again below when there is none.
        providerVault: true,
        ...(botReview ? { botReview: true as const } : {}),
        ...(botRulings ? { botRulings: true as const } : {}),
        ...(botFix ? { botFix: true as const } : {}),
        // fleet-agent-job US-007: this machine's nax can run an unattended agent, so the API may place an AGENT job here.
        ...(builtinExplore ? { builtinExplore: true as const } : {}),
        ...(agentsRun ? { agentsRun: true as const } : {}),
        // US-002: a runner with missions owns and isolates the mission reviewer, so it reports missionReview too.
        ...(missions ? { missions: true as const, missionReview: true as const } : {}),
        ...(relaySupported(version) ? { approvals: { relay: true as const } } : {}),
        ...(base.check ? { interaction: base.check } : {}),
      });
      return {
        capabilities: vault.enabled ? bounded.capabilities : withoutProviderVault(bounded.capabilities),
        warnings: [
          ...base.warnings, ...scan.warnings, ...credentials.warnings, ...acp.warnings, ...bounded.warnings,
          ...(catalogWarning === undefined ? [] : [catalogWarning]),
          ...(vault.warning === undefined ? [] : [vault.warning]),
        ],
      };
    } finally {
      await empty.remove();
    }
  }

  /**
   * thread-agents-modes US-002: a failed ACP probe reports no agents rather than stopping the report — the runner's
   * other capabilities (and its threads) stay available, and the warning says why no agent is offered.
   *
   * US-004: a failed agent's offer carries a code, and the offer memory may have kept the last confirmed one. One
   * warning per such offer: a kept offer says when it was confirmed, an unusable one says it is not ready. Only the
   * code travels — never the agent's own error text, which stays on this host. The texts change only when the state
   * changes, so `CapabilityReporter` logs each state once.
   */
  private async acpAgents(): Promise<{ offers: ThreadAcpOffer[]; warnings: string[] }> {
    if (this.deps.acpProbe === undefined) return { offers: [], warnings: [] };
    try {
      const offers = await this.deps.acpProbe();
      return { offers, warnings: offers.flatMap(acpWarning) };
    } catch (error) {
      return { offers: [], warnings: [`ACP agent probe failed (${sanitizeDiagnostic(errorMessage(error))}); no ACP agents reported`] };
    }
  }

  /**
   * C10 US-010: `providerVault` is a claim about this machine's global nax config, so a check that cannot read it is a
   * warning and no claim — never "the vault is off", which the credential board would show as a fact.
   */
  private async vault(): Promise<{ enabled: boolean; warning?: string }> {
    if (this.deps.vaultHelper === undefined) return { enabled: false };
    try {
      return { enabled: await this.deps.vaultHelper() };
    } catch (error) {
      return { enabled: false, warning: `vault helper check failed (${sanitizeDiagnostic(errorMessage(error))}); provider keys are reported as not served` };
    }
  }

  private async scanProfiles(cwd: string): Promise<ProfileScan> {
    const listed = await listProfileNames(this.deps.naxHome);
    const names = listed.names;
    const valid = names.filter((name) => PROFILE_NAME.test(name));
    const invalid = names.filter((name) => !PROFILE_NAME.test(name));
    const resolved = await mapLimit(valid.slice(0, MAX_PROFILES), PROFILE_CONCURRENCY, (name) => this.resolveProfile(cwd, name));
    const good = resolved.flatMap((r) => ('needs' in r ? [r] : []));
    const quoted = invalid.slice(0, 5).map((name) => JSON.stringify(name.slice(0, 64))).join(', ');
    return {
      profiles: Object.fromEntries(good.map((r) => [r.name, r.needs])),
      providers: [...new Set(good.flatMap((r) => r.needs.providers))].sort(),
      warnings: [
        ...(listed.warning === null ? [] : [listed.warning]),
        ...(invalid.length > 0 ? [`skipped ${invalid.length} profile file(s) whose names koda cannot carry: ${quoted}`] : []),
        ...(valid.length > MAX_PROFILES ? [`reported the first ${MAX_PROFILES} of ${valid.length} profiles by name`] : []),
        ...resolved.flatMap((r) => ('error' in r ? [`profile ${r.name} skipped: ${r.error}`] : [])),
        ...good.flatMap((r) => (r.warning === undefined ? [] : [r.warning])),
      ],
    };
  }

  private async resolveProfile(cwd: string, name: string): Promise<Resolved> {
    const json = parseNaxJson(await this.deps.nax.run(['config', '-d', cwd, '--profile', name, '--json'], { cwd }));
    if (!json.ok) return { name, error: json.code };
    const requirements = parseRequirements(json.value);
    if (!requirements) return { name, error: 'NAX_OUTPUT_UNPARSEABLE' };
    if (requirements.providers.length > MAX_PROVIDERS_PER_PROFILE) return { name, error: 'TOO_MANY_PROVIDERS' };
    const interaction = parseInteraction(json.value);
    const description = await readProfileDescription(this.deps.naxHome, name);
    const needs = { ...toProfileNeeds(requirements, interaction?.check), ...(description === undefined ? {} : { description }) };
    return interaction && !interaction.check.ok ? { name, needs, warning: interactionWarning(`profile ${name}`, interaction) } : { name, needs };
  }

  /** #207 spec §3.2: the base config (no profile) is what a job dispatched with no profiles runs on. */
  private async baseInteraction(cwd: string): Promise<{ readonly check?: InteractionCheck; readonly warnings: readonly string[] }> {
    const json = parseNaxJson(await this.deps.nax.run(['config', '-d', cwd, '--json'], { cwd }));
    if (!json.ok) return { warnings: [`base config resolve failed (${json.code})`] };
    const interaction = parseInteraction(json.value);
    if (!interaction) return { warnings: [] };
    return { check: interaction.check, warnings: interaction.check.ok ? [] : [interactionWarning('the base config', interaction)] };
  }

  /** D99: needed providers first (one nax did not list is unavailable), then the rest by id; at most 64. */
  private async credentials(cwd: string, needed: readonly string[]): Promise<{ list: RunnerCredential[]; warnings: string[] }> {
    const json = parseNaxJson(await this.deps.nax.run(['auth', 'list', '--json', ...needed], { cwd }));
    const parsed = json.ok ? parseAuthList(json.value) : null;
    if (!parsed) {
      const code = json.ok ? 'NAX_OUTPUT_UNPARSEABLE' : json.code;
      return { list: needed.slice(0, MAX_CREDENTIALS).map(unavailableCredential), warnings: [`nax auth list failed (${code}); needed providers reported unavailable`] };
    }
    const byId = new Map(parsed.credentials.map((c) => [c.providerId, c] as const));
    const all = [
      ...needed.map((id) => byId.get(id) ?? unavailableCredential(id)),
      ...[...byId.values()].filter((c) => !needed.includes(c.providerId)).sort(byProviderId),
    ];
    return {
      list: all.slice(0, MAX_CREDENTIALS),
      warnings: [
        ...(parsed.skipped > 0 ? [`nax auth list: skipped ${parsed.skipped} malformed row(s)`] : []),
        ...(all.length > MAX_CREDENTIALS ? [`reported ${MAX_CREDENTIALS} of ${all.length} credentials (needed providers first)`] : []),
      ],
    };
  }

  private async sandbox(cwd: string): Promise<{ available: boolean; error?: string }> {
    const json = parseNaxJson(await this.deps.nax.run(['sandbox', 'probe', '--json'], { cwd }));
    const parsed = json.ok ? parseSandboxProbe(json.value) : null;
    return parsed ?? { available: false, error: `nax sandbox probe failed: ${json.ok ? 'NAX_OUTPUT_UNPARSEABLE' : json.code}` };
  }

  /** K0 is present only when both the command exists and nax explicitly rejects ambient token injection. */
  private async botReview(cwd: string): Promise<boolean> {
    const help = await this.deps.nax.run(['bot', 'review', '--help'], { cwd });
    if (help.code !== 0 || help.timedOut || help.spawnError !== undefined || !help.stdout.includes('--decisions')) return false;
    const version = await this.deps.nax.run(['--version'], { cwd, env: { NAX_FORGE_TOKEN: 'probe' } });
    return version.code === 1 && !version.timedOut && version.stderr.includes('NAX_FORGE_TOKEN is not supported');
  }

  /** Advertise FIX only when the same nax supports full decision-aware review and no-rereview fixing. */
  private async botFix(cwd: string): Promise<boolean> {
    const review = await this.deps.nax.run(['bot', 'review', '--help'], { cwd });
    if (review.code !== 0 || review.timedOut || review.spawnError !== undefined || !review.stdout.includes('--full')) return false;
    const fix = await this.deps.nax.run(['bot', 'fix', '--help'], { cwd });
    return fix.code === 0 && !fix.timedOut && fix.spawnError === undefined && fix.stdout.includes('--no-rereview');
  }

  private async botRulings(cwd: string): Promise<boolean> {
    const help = await this.deps.nax.run(['bot', 'review', '--help'], { cwd });
    return help.code === 0 && !help.timedOut && help.spawnError === undefined && help.stdout.includes('--rulings');
  }

  /**
   * fleet-agent-job US-007: `nax agents run --help` names `--task-file` only on a nax that runs an unattended agent
   * from a task file. An exit 0 without it, a timeout and a failed spawn all mean "not this nax", never a claim.
   */
  private async agentsRun(cwd: string): Promise<boolean> {
    const help = await this.deps.nax.run(['agents', 'run', '--help'], { cwd });
    return help.code === 0 && !help.timedOut && help.spawnError === undefined && help.stdout.includes('--task-file');
  }

  /** Missions: beside `nax agents run`, a phase needs `nax gates run --json`. Asked for its help, which runs no gate. */
  private async missions(cwd: string, version: string): Promise<boolean> {
    const parsed = parseNaxVersion(version);
    if (parsed === null || !versionAtLeast(parsed, MISSIONS_MIN_NAX_VERSION)) return false;
    const help = await this.deps.nax.run(['gates', 'run', '--help'], { cwd });
    return help.code === 0 && !help.timedOut && help.spawnError === undefined && help.stdout.includes('--json');
  }

  // nax resolves the agent before checking the task. Omit the task so this
  // cannot run a model. Isolate both the trust entry and the agent catalog.
  private async builtinExplore(cwd: string): Promise<boolean> {
    const home = await makeEmptyDir();
    try {
      const options = { cwd, env: { HOME: home.dir, NAX_GLOBAL_CONFIG_DIR: join(home.dir, '.nax') } };
      const trust = await this.deps.nax.run(['trust', 'add', cwd, '--yes'], options);
      if (trust.code !== 0 || trust.timedOut || trust.spawnError) return false;
      const result = await this.deps.nax.run(['agents', 'run', 'explore', '--json'], options);
      if (result.code !== 2 || result.timedOut || result.spawnError
        || result.stderr.trim() !== 'pass exactly one of --task or --task-file') return false;

      // If nax ever validates the task before agent lookup, even an unknown
      // name would reach the same error. Require evidence of lookup first.
      const missing = await this.deps.nax.run(['agents', 'run', 'koda-probe-missing', '--json'], options);
      return missing.code === 2 && !missing.timedOut && !missing.spawnError
        && missing.stderr.trim() === 'agent koda-probe-missing not found; see nax agents';
    } finally {
      await home.remove();
    }
  }

  /** A failed listing is not a capability claim; static overrides are handled by StaticCapabilityProbe instead. */
  private async canListMarkedProcesses(): Promise<boolean> {
    if (this.deps.listsMarkedProcesses === undefined) return false;
    try {
      return await this.deps.listsMarkedProcesses();
    } catch {
      return false;
    }
  }

  private async protocols(): Promise<NaxProtocol[]> {
    return (await this.deps.toolWorks('acpx')) ? ['native', 'acp'] : ['native'];
  }

  private async tools(): Promise<RunnerCapabilities['tools']> {
    const [git, gh, glab] = await Promise.all(['git', 'gh', 'glab'].map((tool) => this.deps.toolWorks(tool)));
    return { git, gh, glab };
  }
}
