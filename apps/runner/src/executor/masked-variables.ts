import type { MaskedVariable, RunnerCapabilities } from '@nathapp/fleet-protocol';
import { RULES_NOT_APPLIED, type JobRulesCheck } from '../capabilities/job-rules-check';
import type { SandboxFacts } from '../capabilities/nax-json';
import { CANCELLED_REASON, type CredentialProvider } from '../credentials/broker';
import type { MaskedValueAnswer } from '../credentials/masked-value-cache';
import { PROVIDER_CRED_SOCKET_ENV } from '../credentials/provider-cred';
import type { JobRow } from '../journal/types';
import { parseNaxVersion, versionAtLeast } from '../nax/nax-cli';
import { addMasksToJobProfile, removeMasksFromJobProfile, type JobProfileMasks } from './job-profile';

/**
 * A job's masked variables at its start: whether nax can mask them, a read of each value so a store that is down fails
 * the start, and the names and hosts that go into the job's profile. No value is kept.
 */

export type WithheldReason = 'nax_version' | 'no_helper' | 'external_agent' | 'open_network' | 'repository_masks';

/** The first nax that masks a named secret for listed hosts. */
export const MASKING_MIN_NAX_VERSION: readonly [number, number, number] = [0, 96, 22];

export interface MaskingCapabilities {
  readonly naxVersion: string;
  readonly providerVault: boolean;
}

export interface MaskOverlay extends JobProfileMasks {
  readonly allowedDomains: string[];
  readonly maskedEnv: Array<{ name: string; injectHosts: string[] }>;
}

const UNAVAILABLE = 'masked variables: secret store unavailable';

/** A prerelease of the first release counts as older than it. */
function canMask(naxVersion: string): boolean {
  const parsed = parseNaxVersion(naxVersion);
  if (parsed === null || !versionAtLeast(parsed, MASKING_MIN_NAX_VERSION)) return false;
  const isFirst = parsed.every((part, index) => part === MASKING_MIN_NAX_VERSION[index]);
  return !(isFirst && /^v?\d+\.\d+\.\d+-/.test(naxVersion.trim()));
}

/** What the runner's own report rules out, before the job's config is read. */
function runnerReason({ naxVersion, providerVault }: MaskingCapabilities): WithheldReason | null {
  if (!canMask(naxVersion)) return 'nax_version';
  return providerVault ? null : 'no_helper';
}

export function withheldReason(caps: MaskingCapabilities, facts: SandboxFacts): WithheldReason | null {
  const runner = runnerReason(caps);
  if (runner !== null) return runner;
  if (facts.transport !== 'native') return 'external_agent';
  if (facts.allowedDomains === undefined) return 'open_network';
  return facts.hasOwnMasks ? 'repository_masks' : null;
}

export const withheldNotice = (reason: WithheldReason, names: readonly string[]): string =>
  `masked variables withheld: ${reason} (${[...names].sort().join(', ')})`;

const namedHosts = (masked: readonly MaskedVariable[]): string[] => [...new Set(masked.flatMap((variable) => variable.hosts))];

/** Every host the overlay sends a value to. */
export const hostsOf = (overlay: MaskOverlay): string[] => [...new Set(overlay.maskedEnv.flatMap((entry) => entry.injectHosts))];

export function maskOverlay(masked: readonly MaskedVariable[], allowedDomains: readonly string[]): MaskOverlay {
  return {
    allowedDomains: [...allowedDomains, ...namedHosts(masked).filter((host) => !allowedDomains.includes(host))],
    maskedEnv: masked.map(({ name, hosts }) => ({ name, injectHosts: [...hosts] })),
  };
}

export interface MaskPlanInput {
  readonly job: JobRow;
  readonly repoDir: string;
  readonly naxHome: string;
  readonly masked: readonly MaskedVariable[];
  readonly capabilities: RunnerCapabilities | null;
  readonly credentials: Pick<CredentialProvider, 'maskedValue'>;
  readonly rulesCheck: JobRulesCheck | undefined;
  readonly isCancelled?: () => boolean;
}

/** `overlay` null: nothing goes into the profile; `notice` then says why, when names were held back. */
export interface MaskPlan {
  readonly overlay: MaskOverlay | null;
  readonly notice: string | null;
}

const NOTHING: MaskPlan = { overlay: null, notice: null };

const failureOf = (reason: Extract<MaskedValueAnswer, { ok: false }>['reason']): string => {
  if (reason === 'cancelled') return CANCELLED_REASON;
  if (reason === 'not_usable') return 'masked variables: value not usable';
  return reason === 'timeout' ? 'masked variables: timeout' : UNAVAILABLE;
};

/** One name after another, up to the first that fails. A value read here is dropped at once. */
async function checkValues(input: MaskPlanInput, read: NonNullable<CredentialProvider['maskedValue']>): Promise<void> {
  for (const { name } of input.masked) {
    const answer = await read.call(input.credentials, input.job, name, input.isCancelled);
    if (!answer.ok) throw new Error(failureOf(answer.reason));
  }
}

/** The facts of the profile as the runner wrote it: masks an earlier start added are not the repository's own. */
async function readFacts(input: MaskPlanInput): Promise<SandboxFacts> {
  const { job, repoDir, rulesCheck, isCancelled } = input;
  if (rulesCheck === undefined) throw new Error(RULES_NOT_APPLIED);
  await removeMasksFromJobProfile(input.naxHome, job.jobId);
  const verdict = await rulesCheck.facts(job, repoDir, { isCancelled });
  if (isCancelled?.() === true) throw new Error(CANCELLED_REASON);
  if (!verdict.ok) throw new Error(verdict.reason);
  return verdict.facts;
}

/** Decides and reads; throws with the job's reason when the start must fail. Writes no mask. */
export async function planMasks(input: MaskPlanInput): Promise<MaskPlan> {
  const { masked, capabilities, credentials } = input;
  if (masked.length === 0) return NOTHING;
  const read = credentials.maskedValue;
  const caps = {
    naxVersion: capabilities?.nax.version ?? '',
    providerVault: capabilities?.providerVault === true && read !== undefined,
  };
  const withheld = (reason: WithheldReason): MaskPlan => ({ overlay: null, notice: withheldNotice(reason, masked.map((v) => v.name)) });
  const early = runnerReason(caps);
  if (early !== null || read === undefined) return withheld(early ?? 'no_helper');
  const facts = await readFacts(input);
  const reason = withheldReason(caps, facts);
  if (reason !== null) return withheld(reason);
  await checkValues(input, read);
  return { overlay: maskOverlay(masked, facts.allowedDomains ?? []), notice: null };
}

/** nax reads each value through the job's socket, so a start with masks needs it served. */
export async function writeMasks(naxHome: string, jobId: string, overlay: MaskOverlay, socket: Readonly<Record<string, string>>): Promise<void> {
  if (socket[PROVIDER_CRED_SOCKET_ENV] === undefined) throw new Error(UNAVAILABLE);
  await addMasksToJobProfile(naxHome, jobId, overlay);
}
