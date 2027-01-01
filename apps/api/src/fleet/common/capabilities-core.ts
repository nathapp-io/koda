import type { InteractionCheck, NaxProtocol, ProfileNeeds, RunnerCapabilities, RunnerCredential } from './protocol';
import { ACP_EFFORT_RE, ACP_MODEL_ID_RE, ACP_OFFER_LIMITS, ACP_PROBE_ERROR_CODES, ACP_PROBE_TIME_RE, MODEL_ID_RE, THREAD_AGENTS, THREAD_LIMITS, type ThreadAcpModelEfforts, type ThreadAcpOffer, type ThreadAgent, type ThreadBackends } from './thread-jobs';

export const MAX_CAPABILITIES_BYTES = 65_536;
export const MAX_PROFILE_DESCRIPTION = 200;

function isWellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

/** #161: bounded names (same rule as dispatch profiles, Task 11) and bounded collections. */
export const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_PROFILES = 64;
export const MAX_PROVIDERS_PER_PROFILE = 16;
export const MAX_CREDENTIALS = 64;
const PROTOCOLS: readonly NaxProtocol[] = ['acp', 'native'];
const EXECUTORS = ['host'] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

const INTERACTION_KEYS = new Set(['ok', 'plugin', 'code']);
const INTERACTION_CODE_RE = /^[A-Z0-9_]{1,64}$/;
const MAX_PLUGIN_NAME = 64;

/**
 * The core carries no framework, so the runner's merge gate can import it directly and prove a real report is accepted
 * without pulling in this app's dependency graph (`apps/runner/test/live/nax-probe.live.spec.ts`). `capabilities.ts`
 * wraps it in the NestJS exception the API answers with.
 */
export class CapabilityValidationError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'CapabilityValidationError';
  }
}

function fail(reason: string): never {
  throw new CapabilityValidationError(reason);
}

/** #207, plan D271 style: strict, since a report the API accepts is what placement trusts. */
function parseInteraction(v: unknown, where: string): InteractionCheck {
  if (!isObj(v) || Object.keys(v).some((k) => !INTERACTION_KEYS.has(k)) || !isBool(v.ok)) fail(where);
  const check = v as Obj;
  const plugin = check.plugin;
  if (!(plugin === null || (typeof plugin === 'string' && plugin.length > 0 && plugin.length <= MAX_PLUGIN_NAME))) fail(where);
  if (check.code !== undefined && !(typeof check.code === 'string' && INTERACTION_CODE_RE.test(check.code))) fail(where);
  return { ok: check.ok as boolean, plugin: plugin as string | null, ...(check.code !== undefined ? { code: check.code as string } : {}) };
}

function parseProfile(name: string, v: unknown): ProfileNeeds {
  if (!PROFILE_NAME_RE.test(name)) fail(`profile name ${name.slice(0, 70)}`);
  if (!isObj(v) || !PROTOCOLS.includes(v.protocol as NaxProtocol) || !isStrArray(v.providers) || !isBool(v.sandbox)) {
    fail(`profile ${name}`);
  }
  if ((v.providers as string[]).length > MAX_PROVIDERS_PER_PROFILE) fail(`profile ${name} providers`);
  const description = v.description;
  // B2: `Runner.capabilities` is jsonb, and Postgres refuses `\u0000` in a jsonb value — the write would fail with a
  // 500 after the report was accepted. The runner normalizes one away, and this boundary refuses any that slips in.
  if (description !== undefined && (typeof description !== 'string' || description.length < 1 || description.length > MAX_PROFILE_DESCRIPTION || description.includes('\u0000') || !isWellFormed(description))) {
    fail(`profile ${name} description`);
  }
  const interaction = (v as Obj).interaction;
  return {
    ...(description !== undefined ? { description: description as string } : {}),
    protocol: v.protocol as NaxProtocol,
    providers: [...(v.providers as string[])],
    sandbox: v.sandbox as boolean,
    ...(interaction !== undefined ? { interaction: parseInteraction(interaction, `profile ${name} interaction`) } : {}),
  };
}

/** Exactly these keys on one discovery offer; anything else is a malformed entry. */
const ACP_OFFER_KEYS = new Set(['agent', 'launchable', 'loggedIn', 'models', 'efforts', 'checkedAt', 'lastError']);
const ACP_PROBE_ERROR_KEYS = new Set(['code', 'at']);
const isAcpProbeTime = (value: unknown): value is string =>
  typeof value === 'string' && ACP_PROBE_TIME_RE.test(value) && !Number.isNaN(Date.parse(value));
const THREAD_BACKENDS_KEYS = new Set(['native', 'acp', 'acpOffers']);

/** Called with the path of each entry a parser drops, so the caller can say what a runner sent wrong. */
export type CapabilityDropReporter = (what: string) => void;

/**
 * The runner's native model catalog. A malformed or repeated id is dropped on its own (review M3): the rest of the
 * catalog still describes what the runner can serve, and a dropped id only narrows what placement admits. A list
 * that is not an array, is empty, over the cap, or keeps no id at all is dropped whole.
 */
export function parseNativeCatalog(value: unknown, onDrop?: CapabilityDropReporter): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > THREAD_LIMITS.maxNativeCatalogModels) return null;
  const catalog: string[] = [];
  const seen = new Set<string>();
  (value as unknown[]).forEach((id, index) => {
    if (typeof id !== 'string' || !MODEL_ID_RE.test(id) || seen.has(id)) {
      onDrop?.(`threadNativeCatalog[${index}]`);
      return;
    }
    seen.add(id);
    catalog.push(id);
  });
  return catalog.length === 0 ? null : catalog;
}

/** One model's effort list, or null when it is empty, over the cap, repeats an effort, or names a malformed one. */
function parseEffortList(rawEfforts: unknown): string[] | null {
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0 || rawEfforts.length > ACP_OFFER_LIMITS.maxEfforts) return null;
  const efforts = rawEfforts as unknown[];
  if (!efforts.every((effort) => typeof effort === 'string' && ACP_EFFORT_RE.test(effort)) || new Set(efforts).size !== efforts.length) return null;
  return [...(efforts as string[])];
}

/**
 * The per-agent, per-model effort map. A bad agent or model entry is dropped on its own and reported (review M3), so
 * one malformed id no longer removes every agent's efforts, and with them the 409 for a keyed model sent without an
 * effort. An agent over the model cap, an empty map, or a map that keeps nothing is dropped whole.
 */
export function parseAcpModelEfforts(value: unknown, onDrop?: CapabilityDropReporter): ThreadAcpModelEfforts | null {
  if (!isObj(value) || Object.keys(value).length === 0) return null;
  const result: ThreadAcpModelEfforts = {};
  for (const [agent, rawModels] of Object.entries(value)) {
    if (!THREAD_AGENTS.includes(agent as ThreadAgent) || !isObj(rawModels)) {
      onDrop?.(`threadAcpModelEfforts.${agent}`);
      continue;
    }
    const modelEntries = Object.entries(rawModels);
    if (modelEntries.length === 0 || modelEntries.length > THREAD_LIMITS.maxNativeModels) {
      onDrop?.(`threadAcpModelEfforts.${agent}`);
      continue;
    }
    const models: Record<string, string[]> = {};
    for (const [model, rawEfforts] of modelEntries) {
      const efforts = ACP_MODEL_ID_RE.test(model) ? parseEffortList(rawEfforts) : null;
      if (efforts === null) onDrop?.(`threadAcpModelEfforts.${agent}.${model}`);
      else models[model] = efforts;
    }
    if (Object.keys(models).length > 0) result[agent as ThreadAgent] = models;
  }
  return Object.keys(result).length === 0 ? null : result;
}

/** One offer, or null when any field is malformed (the caller drops the whole list). */
function parseAcpOffer(v: unknown): ThreadAcpOffer | null {
  if (!isObj(v) || Object.keys(v).some((k) => !ACP_OFFER_KEYS.has(k))) return null;
  const offer = v as Obj;
  if (!THREAD_AGENTS.includes(offer.agent as ThreadAgent) || !isBool(offer.launchable)) return null;
  if (offer.loggedIn !== null && !isBool(offer.loggedIn)) return null;
  const hasCheckedAt = Object.hasOwn(offer, 'checkedAt');
  const hasLastError = Object.hasOwn(offer, 'lastError');
  if (hasCheckedAt && !isAcpProbeTime(offer.checkedAt)) return null;
  if (hasLastError) {
    const lastError = offer.lastError;
    if (
      !isObj(lastError) || Object.keys(lastError).some((key) => !ACP_PROBE_ERROR_KEYS.has(key)) ||
      Object.keys(lastError).length !== ACP_PROBE_ERROR_KEYS.size ||
      !ACP_PROBE_ERROR_CODES.includes(lastError.code as (typeof ACP_PROBE_ERROR_CODES)[number]) ||
      !isAcpProbeTime(lastError.at)
    ) return null;
  }
  const { models, efforts } = offer;
  if (!Array.isArray(models) || models.length > THREAD_LIMITS.maxNativeModels) return null;
  if (!models.every((id) => typeof id === 'string' && ACP_MODEL_ID_RE.test(id))) return null;
  if (!Array.isArray(efforts) || efforts.length > ACP_OFFER_LIMITS.maxEfforts) return null;
  if (!efforts.every((effort) => typeof effort === 'string' && ACP_EFFORT_RE.test(effort))) return null;
  return {
    agent: offer.agent as ThreadAgent,
    launchable: offer.launchable as boolean,
    loggedIn: offer.loggedIn as boolean | null,
    models: [...(models as string[])],
    efforts: [...(efforts as string[])],
    ...(hasCheckedAt ? { checkedAt: offer.checkedAt as string } : {}),
    ...(hasLastError ? { lastError: offer.lastError as ThreadAcpOffer['lastError'] } : {}),
  };
}

/**
 * thread-agents-modes §1: a malformed offer list is dropped, never the report it travels in — the runner still says
 * which agents it can host, and the picker simply has nothing to offer for them. Answers null for "nothing usable".
 */
export function parseAcpOffers(v: unknown): ThreadAcpOffer[] | null {
  if (!Array.isArray(v) || v.length > THREAD_LIMITS.maxAcpAgents) return null;
  const offers: ThreadAcpOffer[] = [];
  for (const entry of v) {
    const offer = parseAcpOffer(entry);
    if (!offer) return null;
    offers.push(offer);
  }
  // Each agent appears at most once: two offers for one agent would make the picker pick arbitrarily.
  return new Set(offers.map((offer) => offer.agent)).size === offers.length ? offers : null;
}

/** Fleet S5a §3: strict like approvals and configJobs. Exactly the keys native, acp and the optional acpOffers. */
function parseThreadBackends(v: unknown): ThreadBackends {
  if (!isObj(v) || Object.keys(v).some((key) => !THREAD_BACKENDS_KEYS.has(key)) || !Array.isArray(v.native) || !Array.isArray(v.acp)) fail('threadBackends');
  const native = v.native as unknown[];
  const acp = v.acp as unknown[];
  if (
    native.length > THREAD_LIMITS.maxNativeModels || new Set(native).size !== native.length ||
    !native.every((id) => typeof id === 'string' && MODEL_ID_RE.test(id))
  ) fail('threadBackends');
  if (
    acp.length > THREAD_LIMITS.maxAcpAgents || new Set(acp).size !== acp.length ||
    !acp.every((agent) => THREAD_AGENTS.includes(agent as ThreadAgent))
  ) fail('threadBackends');
  const acpOffers = v.acpOffers === undefined ? null : parseAcpOffers(v.acpOffers);
  return {
    native: [...(native as string[])],
    acp: [...(acp as ThreadAgent[])],
    ...(acpOffers ? { acpOffers } : {}),
  };
}

const CREDENTIAL_KEYS = new Set(['providerId', 'available', 'stored', 'exec', 'ambient']);
const STORED_KEYS = new Set(['kind', 'expires', 'expired']);
const STORED_KINDS: readonly string[] = ['api-key', 'oauth'];
const EXEC_STATUSES: readonly string[] = ['served', 'declined', 'error'];

function parseStored(v: unknown, i: number): RunnerCredential['stored'] {
  if (v === null) return null;
  // `stored` is required on the wire: an object or an explicit null. undefined (absent) is rejected.
  if (
    v === undefined || !isObj(v) || !STORED_KINDS.includes(v.kind as string) || !isBool(v.expired) ||
    (v.expires !== undefined && (!isStr(v.expires) || Number.isNaN(Date.parse(v.expires))))
  ) fail(`credential ${i} stored`);
  const stored = v as Obj;
  if (Object.keys(stored).some((k) => !STORED_KEYS.has(k))) fail(`credential ${i} stored has unexpected fields`);
  return {
    kind: stored.kind as 'api-key' | 'oauth',
    ...(stored.expires !== undefined ? { expires: stored.expires as string } : {}),
    expired: stored.expired as boolean,
  };
}

function parseCredential(c: unknown, i: number): RunnerCredential {
  if (!isObj(c) || !isStr(c.providerId) || !isBool(c.available) || !isBool(c.ambient)) fail(`credential ${i}`);
  const cred = c as Obj;
  if (Object.keys(cred).some((k) => !CREDENTIAL_KEYS.has(k))) fail(`credential ${i} has unexpected fields`);
  if (cred.exec !== undefined && !EXEC_STATUSES.includes(cred.exec as string)) fail(`credential ${i} exec`);
  return {
    providerId: cred.providerId as string,
    available: cred.available as boolean,
    stored: parseStored(cred.stored, i),
    ...(cred.exec !== undefined ? { exec: cred.exec as RunnerCredential['exec'] } : {}),
    ambient: cred.ambient as boolean,
  };
}

/** Validates a runner's self-reported capabilities (untrusted input, spec §2.1) and returns a clean copy. */
export function parseCapabilitiesCore(raw: unknown, onDrop?: CapabilityDropReporter): RunnerCapabilities {
  if (!isObj(raw)) fail('not an object');
  if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_CAPABILITIES_BYTES) fail('too large');
  const { nax, sandbox, profiles, credentials, tools, executors, approvals, interaction, configJobs, threadBackends, threadWrite, projectThreads, kodaTools, projectCode, threadWeb, threadImages, threadMcp, threadMcpComposer, threadMcpOAuth, threadPublishPr, threadMocks, threadSteer, workspaceThreads, worktreeCleanup, leftovers, restart, botReview, botFix, botRulings, providerVault, agentsRun, builtinExplore, missions, missionReview } = raw;

  if (
    !isObj(nax) || !isStr(nax.version) || !Array.isArray(nax.protocols) || nax.protocols.length === 0 ||
    !nax.protocols.every((p) => PROTOCOLS.includes(p)) || new Set(nax.protocols).size !== nax.protocols.length
  ) fail('nax');
  if (!isObj(sandbox) || !isBool(sandbox.available) || !isStr(sandbox.probedAt) || (sandbox.error !== undefined && typeof sandbox.error !== 'string')) fail('sandbox');
  if (!isObj(profiles)) fail('profiles');
  if (Object.keys(profiles).length > MAX_PROFILES) fail('too many profiles');
  if (!Array.isArray(credentials)) fail('credentials');
  if (credentials.length > MAX_CREDENTIALS) fail('too many credentials');
  if (!isObj(tools) || !isBool(tools.git) || !isBool(tools.gh) || !isBool(tools.glab)) fail('tools');
  if (!Array.isArray(executors) || !executors.every((e) => (EXECUTORS as readonly unknown[]).includes(e))) fail('executors');
  // Plan D271: strict like every other field; only exactly { relay: true } is meaningful.
  if (approvals !== undefined && !(isObj(approvals) && approvals.relay === true && Object.keys(approvals).length === 1)) fail('approvals');
  // Fleet S3 §3: strict like approvals; only exactly `true` is meaningful.
  if (configJobs !== undefined && configJobs !== true) fail('configJobs');
  // Fleet S5a §4: strict like configJobs; only exactly `true` is meaningful (Publish and Discard placement).
  if (threadWrite !== undefined && threadWrite !== true) fail('threadWrite');
  // Fleet S5b §2: strict like threadWrite; only exactly `true` is meaningful (PROJECT thread placement).
  if (projectThreads !== undefined && projectThreads !== true) fail('projectThreads');
  // Fleet S5b §2: strict like threadWrite; only exactly `true` is meaningful (koda tool descriptors on the ASSIGN).
  if (kodaTools !== undefined && kodaTools !== true) fail('kodaTools');
  // Fleet S5b 1c-b §2: strict like kodaTools; only exactly `true` is meaningful (project repositories on the ASSIGN).
  if (projectCode !== undefined && projectCode !== true) fail('projectCode');
  // Fleet S5b 1d §2: strict like projectThreads; only exactly `true` is meaningful (WORKSPACE thread placement).
  if (workspaceThreads !== undefined && workspaceThreads !== true) fail('workspaceThreads');
  // worktree-cleanup US-003: strict like projectThreads; only exactly `true` is meaningful (done/idle worktree
  // cleanup and the housekeeping report). Absent on runners that do not clean up thread worktrees.
  if (worktreeCleanup !== undefined && worktreeCleanup !== true) fail('worktreeCleanup');
  // operator-leftovers US-009: strict like worktreeCleanup; only exactly `true` is meaningful (the runner lists
  // and stops what its jobs left behind). Absent on older runners, which never report leftovers.
  if (leftovers !== undefined && leftovers !== true) fail('leftovers');
  // operator-actions US-007: strict like worktreeCleanup; only exactly `true` is meaningful. It says a service
  // manager starts the runner again after it exits, which is what a `restart: true` sync answer relies on.
  // Absent on a runner started by hand, which is never asked to restart.
  if (restart !== undefined && restart !== true) fail('restart');
  // thread-web-tools: strict capability flag; absent on runners without native thread web support.
  if (threadWeb !== undefined && threadWeb !== true) fail('threadWeb');
  // thread-images: strict capability flag; absent on runners without thread image support.
  if (threadImages !== undefined && threadImages !== true) fail('threadImages');
  // thread-mcp: strict capability flag; absent on runners without native thread MCP support.
  if (threadMcp !== undefined && threadMcp !== true) fail('threadMcp');
  // thread-mcp-composer: strict capability flag; absent on runners without composer support.
  if (threadMcpComposer !== undefined && threadMcpComposer !== true) fail('threadMcpComposer');
  // thread-mcp-oauth: strict capability flag; absent on older runners.
  if (threadMcpOAuth !== undefined && threadMcpOAuth !== true) fail('threadMcpOAuth');
  // thread-publish-pr: strict capability flag; absent on runners without thread PR publishing support.
  if (threadPublishPr !== undefined && threadPublishPr !== true) fail('threadPublishPr');
  // mock-publish: strict capability flag; absent on runners that cannot write a publish's mocks.
  if (threadMocks !== undefined && threadMocks !== true) fail('threadMocks');
  // thread-steer: strict capability flag; absent on runners that cannot hand a text to the running turn.
  if (threadSteer !== undefined && threadSteer !== true) fail('threadSteer');
  // Fleet PR review: strict capability flag, absent on older runners.
  if (botReview !== undefined && botReview !== true) fail('botReview');
  // Fleet PR fix: strict capability flag, absent on runners that cannot safely fix PRs.
  if (botFix !== undefined && botFix !== true) fail('botFix');
  if (botRulings !== undefined && botRulings !== true) fail('botRulings');
  // US-005: an AGENT job needs `nax agents run`. Strict like botFix: only the literal `true` is meaningful,
  // and a runner that cannot run agents simply omits the key.
  if (agentsRun !== undefined && agentsRun !== true) fail('agentsRun');
  if (missions !== undefined && missions !== true) fail('missions');
  if (missionReview !== undefined && (missionReview !== true || missions !== true)) fail('missionReview');
  if (builtinExplore !== undefined && (builtinExplore !== true || agentsRun !== true)) fail('builtinExplore');

  const parsedCredentials = credentials.map(parseCredential);
  const threadNativeCatalog = parseNativeCatalog(raw.threadNativeCatalog, onDrop);
  const threadAcpModelEfforts = parseAcpModelEfforts(raw.threadAcpModelEfforts, onDrop);
  // A field the runner sent that is dropped whole (not an array, empty, over its cap, nothing valid) is reported too.
  if (raw.threadNativeCatalog !== undefined && threadNativeCatalog === null) onDrop?.('threadNativeCatalog');
  if (raw.threadAcpModelEfforts !== undefined && threadAcpModelEfforts === null) onDrop?.('threadAcpModelEfforts');

  return {
    nax: { version: nax.version as string, protocols: [...(nax.protocols as NaxProtocol[])] },
    sandbox: {
      available: sandbox.available as boolean,
      probedAt: sandbox.probedAt as string,
      ...(sandbox.error !== undefined ? { error: sandbox.error as string } : {}),
    },
    profiles: Object.fromEntries(Object.entries(profiles).map(([name, v]) => [name, parseProfile(name, v)])),
    credentials: parsedCredentials,
    tools: { git: tools.git as boolean, gh: tools.gh as boolean, glab: tools.glab as boolean },
    executors: [...(executors as Array<'host'>)],
    ...(approvals !== undefined ? { approvals: { relay: true as const } } : {}),
    ...(interaction !== undefined ? { interaction: parseInteraction(interaction, 'interaction') } : {}),
    ...(configJobs === true ? { configJobs: true as const } : {}),
    ...(threadBackends !== undefined ? { threadBackends: parseThreadBackends(threadBackends) } : {}),
    ...(threadNativeCatalog ? { threadNativeCatalog } : {}),
    ...(threadAcpModelEfforts ? { threadAcpModelEfforts } : {}),
    ...(raw.threadWorktrees === true ? { threadWorktrees: true as const } : {}),
    // thread-spec-panel-flow US-002: absent on a runner that cannot upload spec drafts; any value other than the
    // literal `true` is dropped rather than fatal, exactly like `threadWorktrees` and `threadModes` below.
    ...(raw.threadSpecVersions === true ? { threadSpecVersions: true as const } : {}),
    ...(raw.threadModes === true ? { threadModes: true as const } : {}),
    ...(threadWrite === true ? { threadWrite: true as const } : {}),
    ...(projectThreads === true ? { projectThreads: true as const } : {}),
    ...(kodaTools === true ? { kodaTools: true as const } : {}),
    ...(projectCode === true ? { projectCode: true as const } : {}),
    ...(threadWeb === true ? { threadWeb: true as const } : {}),
    ...(threadImages === true ? { threadImages: true as const } : {}),
    ...(threadMcp === true ? { threadMcp: true as const } : {}),
    ...(threadMcpComposer === true ? { threadMcpComposer: true as const } : {}),
    ...(threadMcpOAuth === true ? { threadMcpOAuth: true as const } : {}),
    ...(threadPublishPr === true ? { threadPublishPr: true as const } : {}),
    ...(threadMocks === true ? { threadMocks: true as const } : {}),
    ...(threadSteer === true ? { threadSteer: true as const } : {}),
    ...(workspaceThreads === true ? { workspaceThreads: true as const } : {}),
    // worktree-cleanup US-003: the runner prunes done and idle thread worktrees and reports its housekeeping.
    ...(worktreeCleanup === true ? { worktreeCleanup: true as const } : {}),
    // operator-leftovers US-009: the runner lists and stops what its jobs left behind.
    ...(leftovers === true ? { leftovers: true as const } : {}),
    // operator-actions US-007: a service manager starts this runner again after it exits, so it may be asked to.
    ...(restart === true ? { restart: true as const } : {}),
    ...(botReview === true ? { botReview: true as const } : {}),
    ...(botFix === true ? { botFix: true as const } : {}),
    ...(botRulings === true ? { botRulings: true as const } : {}),
    ...(builtinExplore === true ? { builtinExplore: true as const } : {}),
    ...(agentsRun === true ? { agentsRun: true as const } : {}),
    ...(missions === true ? { missions: true as const } : {}),
    ...(missionReview === true ? { missionReview: true as const } : {}),
    // C10 US-007: absent on a runner without the provider helper; any value other than the literal
    // `true` is dropped (never fatal), exactly like `threadModes` above.
    ...(providerVault === true ? { providerVault: true as const } : {}),
    // Job variables: absent on older runners; dropped (never fatal) unless the literal `true`, like `threadModes`.
    ...(raw.jobVariables === true ? { jobVariables: true as const } : {}),
    ...(raw.threadVariables === true ? { threadVariables: true as const } : {}),
  };
}
