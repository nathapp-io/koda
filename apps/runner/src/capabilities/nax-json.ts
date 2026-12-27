import type { InteractionCheck, ProfileNeeds, RunnerCredential, RunnerCredentialExec } from '@nathapp/fleet-protocol';

type Obj = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Same bound as the server validator's strings (apps/api/src/fleet/common/capabilities.ts `isStr`). */
export const isProviderId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
export const MAX_PROVIDERS_PER_PROFILE = 16;

export interface Requirements {
  readonly transport: 'native' | 'acp';
  readonly providers: readonly string[];
  readonly sandbox: boolean;
}

/** `ConfigJsonReport.requirements` (nax SPEC-cli-json-output). null: not the documented shape. */
export function parseRequirements(report: Obj): Requirements | null {
  const r = report['requirements'];
  if (!isObj(r)) return null;
  const { transport, providers, sandbox } = r;
  if (transport !== 'native' && transport !== 'acp') return null;
  if (typeof sandbox !== 'boolean' || !Array.isArray(providers) || !providers.every(isProviderId)) return null;
  return { transport, providers: [...new Set(providers as string[])].sort(), sandbox };
}

/** `value`, `{}` when the key is absent, null when it holds anything but an object. */
const objectAt = (value: unknown): Obj | null => (value === undefined ? {} : isObj(value) ? value : null);

/**
 * A list under `config.execution.sandbox.filesystem` of a `nax config --json` report: the entries the config sets, as
 * written. null when it cannot be read; nax masks an entry with a `$NAME` in it, and `***` cannot be written back.
 */
function parseFilesystemList(value: unknown, key: 'denyRead' | 'allowWrite'): readonly string[] | null {
  const config = isObj(value) ? value['config'] : undefined;
  const execution = isObj(config) ? config['execution'] : undefined;
  if (!isObj(execution)) return null;
  const sandbox = objectAt(execution['sandbox']);
  const filesystem = sandbox === null ? null : objectAt(sandbox['filesystem']);
  if (filesystem === null) return null;
  const list = filesystem[key] ?? [];
  const readable = (entry: unknown): boolean => typeof entry === 'string' && entry !== '***';
  return Array.isArray(list) && list.every(readable) ? [...(list as string[])] : null;
}

export const parseDenyRead = (value: unknown): readonly string[] | null => parseFilesystemList(value, 'denyRead');

/** The paths beyond nax's own that a sandboxed command may write. */
export const parseAllowWrite = (value: unknown): readonly string[] | null => parseFilesystemList(value, 'allowWrite');

/** What the resolved config of a job says about masking. `allowedDomains` absent: the network is open. */
export interface SandboxFacts {
  readonly transport: string;
  readonly allowedDomains?: readonly string[];
  /** The config holds a `credentials` block of its own; nax prints it as `***`. */
  readonly hasOwnMasks: boolean;
}

/** From `nax config --json`; null when it cannot be read, or holds a host that could not be written back. */
export function parseSandboxFacts(value: unknown): SandboxFacts | null {
  if (!isObj(value)) return null;
  const { requirements, config } = value;
  const execution = isObj(config) ? config['execution'] : undefined;
  if (!isObj(requirements) || !isObj(execution)) return null;
  const transport = requirements['transport'];
  const sandbox = objectAt(execution['sandbox']);
  const network = sandbox === null ? null : objectAt(sandbox['network']);
  if (typeof transport !== 'string' || sandbox === null || network === null) return null;
  const facts = { transport, hasOwnMasks: sandbox['credentials'] !== undefined };
  const allowed = network['allowedDomains'];
  if (allowed === undefined) return facts;
  const readable = (host: unknown): boolean => typeof host === 'string' && host !== '***';
  return Array.isArray(allowed) && allowed.every(readable) ? { ...facts, allowedDomains: [...(allowed as string[])] } : null;
}

/** Design §3.2: `ProfileNeeds.protocol` is nax's `requirements.transport`. #207: a known interaction check rides along. */
export const toProfileNeeds = (r: Requirements, interaction?: InteractionCheck): ProfileNeeds => ({
  protocol: r.transport, providers: [...r.providers], sandbox: r.sandbox, ...(interaction ? { interaction } : {}),
});

const INTERACTION_STATUS: ReadonlySet<string> = new Set(['ok', 'failed', 'skipped']);
/** The server validator's bounds (apps/api/src/fleet/common/capabilities-core.ts `parseInteraction`). */
const INTERACTION_CODE = /^[A-Z0-9_]{1,64}$/;
const MAX_PLUGIN_NAME = 64;
const MAX_INTERACTION_MESSAGE = 300;
const INIT_FAILED = 'INTERACTION_INIT_FAILED';

export interface Interaction {
  readonly check: InteractionCheck;
  /** nax's redacted message for a failure: logged locally, never sent to the server (#207 spec §2). */
  readonly message: string | null;
}

/**
 * `ConfigJsonReport.interaction` (#207 spec §1). undefined: absent or not the documented shape, i.e. unknown — a
 * future nax must not make every profile look broken. A failure always carries a code the server accepts.
 */
export function parseInteraction(report: Obj): Interaction | undefined {
  const v = report['interaction'];
  if (!isObj(v)) return undefined;
  const { plugin, status, code, message } = v;
  if (typeof status !== 'string' || !INTERACTION_STATUS.has(status)) return undefined;
  const name = plugin === null ? null : typeof plugin === 'string' && plugin.length > 0 && plugin.length <= MAX_PLUGIN_NAME ? plugin : undefined;
  if (name === undefined) return undefined;
  if (status !== 'failed') return { check: { ok: true, plugin: name }, message: null };
  return {
    check: { ok: false, plugin: name, code: typeof code === 'string' && INTERACTION_CODE.test(code) ? code : INIT_FAILED },
    message: typeof message === 'string' && message !== '' ? message.slice(0, MAX_INTERACTION_MESSAGE) : null,
  };
}

/** #207 spec §3.3: the job check's refusal, after `capability mismatch: `. */
export const interactionReason = (check: InteractionCheck): string => `interaction ${check.plugin ?? 'unknown'} (${check.code ?? INIT_FAILED})`;

const EXEC_STATUS: ReadonlySet<string> = new Set(['served', 'declined', 'error']);

/** undefined: invalid. */
function toStored(v: unknown): RunnerCredential['stored'] | undefined {
  if (v === null) return null;
  if (!isObj(v)) return undefined;
  const { kind, expired, expires } = v;
  if ((kind !== 'api-key' && kind !== 'oauth') || typeof expired !== 'boolean') return undefined;
  if (expires !== undefined && (typeof expires !== 'string' || Number.isNaN(Date.parse(expires)))) return undefined;
  return { kind, ...(typeof expires === 'string' ? { expires } : {}), expired };
}

/** undefined: no exec key; null: invalid. */
function toExec(v: unknown): RunnerCredentialExec | undefined | null {
  if (v === undefined) return undefined;
  if (!isObj(v)) return null;
  const { status } = v;
  return typeof status === 'string' && EXEC_STATUS.has(status) ? (status as RunnerCredentialExec) : null;
}

function toCredential(v: unknown): RunnerCredential | null {
  if (!isObj(v)) return null;
  const { providerId, available, ambient } = v;
  if (!isProviderId(providerId) || typeof available !== 'boolean' || typeof ambient !== 'boolean') return null;
  const stored = toStored(v['stored']);
  const exec = toExec(v['exec']);
  if (stored === undefined || exec === null) return null;
  return { providerId, available, stored, ...(exec ? { exec } : {}), ambient };
}

/** `AuthListReport` -> `RunnerCredential[]` (design §1.1): account labels and helper codes are not carried (D99). */
export function parseAuthList(report: Obj): { credentials: RunnerCredential[]; skipped: number } | null {
  const providers = report['providers'];
  if (!Array.isArray(providers)) return null;
  const credentials = providers.map(toCredential).filter((c): c is RunnerCredential => c !== null);
  return { credentials, skipped: providers.length - credentials.length };
}

/** D99: a provider nax could not list is unavailable (placement queues), never missing (placement 422s a pin). */
export const unavailableCredential = (providerId: string): RunnerCredential => ({ providerId, available: false, stored: null, ambient: false });

const MAX_SANDBOX_ERROR = 200;

/** `nax sandbox probe --json` (nax SPEC-sandbox-probe-json). */
export function parseSandboxProbe(report: Obj): { available: boolean; error?: string } | null {
  const available = report['available'];
  if (typeof available !== 'boolean') return null;
  if (available) return { available: true };
  const reason = report['reason'];
  return { available: false, error: (typeof reason === 'string' && reason !== '' ? reason : 'unavailable').slice(0, MAX_SANDBOX_ERROR) };
}

/** `nax trust check --json` (nax SPEC-project-trust-gate). */
export function parseTrustCheck(report: Obj): { trusted: boolean; root: string } | null {
  const { trusted, root } = report;
  return typeof trusted === 'boolean' && typeof root === 'string' ? { trusted, root } : null;
}
