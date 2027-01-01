import { ValidationAppException } from '@nathapp/nestjs-common';
import type { CommandAck, DoneWorktree, JobLeftovers, JobReport, JobVariableRequest, MaskedValueRequest, ProviderKeyRequest, RemovedWorktree, RunnerDiskUsage, RunnerEvent, RunnerHousekeepingReport, SyncRequest, TokenRequest } from '../common/protocol';
import { PROVIDER_ID_PATTERN } from '../provider-credentials/provider-credential.domain';
import { SECRET_NAME_MAX_LENGTH, SECRET_NAME_PATTERN } from '../secrets/secret.domain';

export const SYNC_LIMITS = Object.freeze({
  jobs: 64, eventsPerJob: 500, acks: 256, tokenRequests: 64, providerRequests: 64, variableRequests: 16, maskedValueRequests: 64, payloadBytes: 16_384,
  /** worktree-cleanup US-003: the most removals one housekeeping report may carry. */
  removedWorktrees: 256,
  /** operator-leftovers US-009: the most jobs one leftover report may carry. */
  leftovers: 100,
});
/** operator-leftovers US-009: the bounds of one leftover entry (spec §"Storing the report"). */
const LEFTOVER_PROCESSES_MAX = 100_000;
const LEFTOVER_PROGRAMS_MAX = 5;
const LEFTOVER_PROGRAM_LENGTH = 60;
const EVENT_TYPES: readonly string[] = ['state', 'snapshot', 'lifecycle', 'log', 'approval_request'];
const MAX_INT = 2_147_483_647;
/** worktree-cleanup US-003: the two reasons a runner may report for a removal (`WorktreeRemovalReason`). */
const REMOVAL_REASONS: readonly string[] = ['pr_done', 'idle'];

export type ParsedSync = Omit<SyncRequest, 'capabilities'> & { capabilities?: unknown };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\u0000');
const isInt = (v: unknown, min: number, max = MAX_INT): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
/**
 * Postgres rejects a lone surrogate in jsonb (`JSON.stringify` writes it as an unpaired `\udXXX` escape), which
 * would turn an accepted sync into a storage error. Refuse it at the boundary, like the capability parser does.
 */
const isWellFormed = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};

/**
 * worktree-cleanup US-003: a byte count is any non-negative safe integer. A runner's disk holds multi-GiB totals,
 * which the parser's signed-32-bit `isInt` default would refuse.
 */
const isByteCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function fail(reason: string): never {
  throw new ValidationAppException({ reason }, 'fleet.sync');
}

/**
 * Postgres rejects U+0000 in text and jsonb, which would fail the whole job's transaction and
 * make the runner resend forever. Replace it in every payload string and key; resends are
 * sanitised the same way, so dedup still compares like with like.
 */
export function stripNul(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '\uFFFD');
  if (Array.isArray(value)) return value.map(stripNul);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.replaceAll('\u0000', '\uFFFD'), stripNul(v)]));
  }
  return value;
}

function list(v: unknown, max: number, name: string): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) fail(name);
  return v;
}

function parseEvent(v: unknown): RunnerEvent {
  if (!isObj(v) || !isInt(v.seq, 1) || typeof v.type !== 'string' || !EVENT_TYPES.includes(v.type) || !isObj(v.payload)) fail('event');
  if (Buffer.byteLength(JSON.stringify(v.payload), 'utf8') > SYNC_LIMITS.payloadBytes) fail('event payload too large');
  return { seq: v.seq as number, type: v.type as RunnerEvent['type'], payload: stripNul(v.payload) as RunnerEvent['payload'] };
}

function parseJob(v: unknown): JobReport {
  if (!isObj(v) || !isStr(v.jobId, 64) || !isInt(v.leaseEpoch, 0)) fail('job');
  const events = list(v.events, SYNC_LIMITS.eventsPerJob, 'events').map(parseEvent);
  if (new Set(events.map((e) => e.seq)).size !== events.length) fail('duplicate seq');
  return { jobId: v.jobId as string, leaseEpoch: v.leaseEpoch as number, events };
}

function parseAck(v: unknown): CommandAck {
  if (!isObj(v) || !isStr(v.commandId, 64) || !isInt(v.leaseEpoch, 0) || (v.result !== 'ok' && v.result !== 'rejected')) fail('commandAck');
  if (v.detail !== undefined && (typeof v.detail !== 'string' || v.detail.length > 500 || v.detail.includes('\u0000'))) fail('commandAck detail');
  return { commandId: v.commandId as string, leaseEpoch: v.leaseEpoch as number, result: v.result, ...(v.detail !== undefined ? { detail: v.detail as string } : {}) };
}

function parseTokenRequest(v: unknown): TokenRequest {
  if (!isObj(v) || !isStr(v.jobId, 64) || !isInt(v.leaseEpoch, 0)) fail('tokenRequest');
  if ('repoId' in v && !isStr(v.repoId, 64)) fail('tokenRequest');
  if ('fresh' in v && v.fresh !== true && v.fresh !== false) fail('tokenRequest');
  if ('push' in v && v.push !== true && v.push !== false) fail('tokenRequest');
  return {
    jobId: v.jobId as string,
    leaseEpoch: v.leaseEpoch as number,
    ...('repoId' in v ? { repoId: v.repoId as string } : {}),
    ...(v.fresh === true ? { fresh: true as const } : {}),
    ...(v.push === true ? { push: true as const } : {}),
  };
}

/** US-006: a provider key request is the token request's shape plus a validated nax provider id. */
function parseProviderRequest(v: unknown): ProviderKeyRequest {
  if (!isObj(v) || !isStr(v.jobId, 64) || !isInt(v.leaseEpoch, 0)) fail('providerRequest');
  if (!isStr(v.providerId, 48) || !PROVIDER_ID_PATTERN.test(v.providerId)) fail('providerRequest');
  if (v.refusedFingerprint !== undefined && (typeof v.refusedFingerprint !== 'string' || !/^[0-9a-f]{12}$/.test(v.refusedFingerprint))) fail('providerRequest');
  return {
    jobId: v.jobId as string,
    leaseEpoch: v.leaseEpoch as number,
    providerId: v.providerId as string,
    ...(v.refusedFingerprint !== undefined ? { refusedFingerprint: v.refusedFingerprint as string } : {}),
  };
}

/** A job variable request names the job and the lease it is held under, and may ask for the masked names too. */
function parseVariableRequest(v: unknown): JobVariableRequest {
  if (!isObj(v) || !isStr(v.jobId, 64) || !isInt(v.leaseEpoch, 0)) fail('variableRequest');
  if ('masked' in v && v.masked !== true) fail('variableRequest');
  return {
    jobId: v.jobId as string,
    leaseEpoch: v.leaseEpoch as number,
    ...(v.masked === true ? { masked: true as const } : {}),
  };
}

/** A masked value is asked for by its secret name. A refused request is never repeated in the error. */
function parseMaskedValueRequest(v: unknown): MaskedValueRequest {
  if (!isObj(v) || !isStr(v.jobId, 64) || !isInt(v.leaseEpoch, 0)) fail('maskedValueRequest');
  if (!isStr(v.name, SECRET_NAME_MAX_LENGTH) || !SECRET_NAME_PATTERN.test(v.name)) fail('maskedValueRequest');
  return { jobId: v.jobId as string, leaseEpoch: v.leaseEpoch as number, name: v.name as string };
}

/**
 * worktree-cleanup US-003: one reported removal. Its thread and repo ids follow the sync's other id bounds
 * (1 to 64 characters, no NUL) and its reason is one of the two the runner may report.
 */
function parseRemovedWorktree(v: unknown): RemovedWorktree {
  if (!isObj(v) || !isStr(v.threadId, 64) || !isStr(v.repoId, 64) || typeof v.reason !== 'string' || !REMOVAL_REASONS.includes(v.reason)) {
    fail('housekeeping');
  }
  return { threadId: v.threadId as string, repoId: v.repoId as string, reason: v.reason as RemovedWorktree['reason'] };
}

/** #702 A-L4: an ISO 8601 date-time with a time zone, as the runner's `toISOString()` writes it and the DTO declares. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const isDateTime = (v: unknown): boolean => isStr(v, 64) && ISO_DATE_TIME.test(v as string) && Number.isFinite(Date.parse(v as string));

/** worktree-cleanup US-003: the runner's two disk totals and when it measured them. */
function parseDiskUsage(v: unknown): RunnerDiskUsage {
  if (!isObj(v) || !isByteCount(v.threadsBytes) || !isByteCount(v.workspaceBytes) || !isDateTime(v.measuredAt)) fail('housekeeping');
  return { threadsBytes: v.threadsBytes as number, workspaceBytes: v.workspaceBytes as number, measuredAt: v.measuredAt as string };
}

/**
 * operator-leftovers US-009: one finished job's leftovers — its id, the number of processes and the names of the
 * programs. Every bound is the spec's ("Storing the report"); anything else refuses the whole field.
 */
function parseLeftover(v: unknown): JobLeftovers {
  if (!isObj(v) || !isStr(v.jobId, 64) || !isWellFormed(v.jobId) || !isInt(v.processes, 1, LEFTOVER_PROCESSES_MAX)) fail('leftovers');
  const programs = v.programs;
  if (
    !Array.isArray(programs) || programs.length > LEFTOVER_PROGRAMS_MAX ||
    !programs.every((program) => isStr(program, LEFTOVER_PROGRAM_LENGTH) && isWellFormed(program))
  ) {
    fail('leftovers');
  }
  return { jobId: v.jobId as string, processes: v.processes as number, programs: [...(programs as string[])] };
}

/** operator-leftovers US-009: the complete report of the newest look, at most 100 entries, one per job. */
function parseLeftovers(v: unknown): JobLeftovers[] {
  const entries = list(v, SYNC_LIMITS.leftovers, 'leftovers').map(parseLeftover);
  if (new Set(entries.map((entry) => entry.jobId)).size !== entries.length) fail('leftovers');
  return entries;
}

/** worktree-cleanup US-003: bounded removals plus an optional disk measurement (spec §"Recording removals"). */
function parseHousekeeping(v: unknown): RunnerHousekeepingReport {
  if (!isObj(v)) fail('housekeeping');
  return {
    removedWorktrees: list(v.removedWorktrees, SYNC_LIMITS.removedWorktrees, 'housekeeping').map(parseRemovedWorktree),
    ...(v.diskUsage !== undefined ? { diskUsage: parseDiskUsage(v.diskUsage) } : {}),
  };
}

/** A single retained offer to revalidate, not an unbounded list or a caller-selected runner identity. */
export function parseDoneWorktree(v: unknown): DoneWorktree {
  if (!isObj(v) || !isStr(v.threadId, 64) || !isStr(v.repoId, 64) || !isStr(v.feature, 128)
    || (v.headSha !== undefined && !isStr(v.headSha, 64))) fail('doneWorktree');
  return {
    threadId: v.threadId as string, repoId: v.repoId as string, feature: v.feature as string,
    ...(v.headSha !== undefined ? { headSha: v.headSha as string } : {}),
  };
}

/** Envelope validation of an untrusted runner sync (spec §3.2). Payload semantics: interpretEvent. */
export function parseSyncRequest(raw: unknown): ParsedSync {
  if (!isObj(raw)) fail('body');
  if (!isInt(raw.protocolVersion, 0)) fail('protocolVersion');
  if (!isStr(raw.bootId, 128)) fail('bootId');
  if (!isStr(raw.daemonVersion, 64)) fail('daemonVersion');
  if (!isInt(raw.freeSlots, 0, 64)) fail('freeSlots');
  if (raw.idleThreadSessions !== undefined && !isInt(raw.idleThreadSessions, 0, 64)) fail('idleThreadSessions');
  const jobs = list(raw.jobs, SYNC_LIMITS.jobs, 'jobs').map(parseJob);
  if (new Set(jobs.map((j) => j.jobId)).size !== jobs.length) fail('duplicate job');
  return {
    protocolVersion: raw.protocolVersion as number,
    bootId: raw.bootId as string,
    daemonVersion: raw.daemonVersion as string,
    ...(raw.capabilities !== undefined ? { capabilities: raw.capabilities } : {}),
    freeSlots: raw.freeSlots as number,
    ...(raw.idleThreadSessions !== undefined ? { idleThreadSessions: raw.idleThreadSessions as number } : {}),
    jobs,
    commandAcks: list(raw.commandAcks, SYNC_LIMITS.acks, 'commandAcks').map(parseAck),
    tokenRequests: list(raw.tokenRequests, SYNC_LIMITS.tokenRequests, 'tokenRequests').map(parseTokenRequest),
    providerRequests: list(raw.providerRequests, SYNC_LIMITS.providerRequests, 'providerRequests').map(parseProviderRequest),
    variableRequests: list(raw.variableRequests, SYNC_LIMITS.variableRequests, 'variableRequests').map(parseVariableRequest),
    // Absent stays absent: the response carries the masked keys only for a request that had this one.
    ...(raw.maskedValueRequests !== undefined
      ? { maskedValueRequests: list(raw.maskedValueRequests, SYNC_LIMITS.maskedValueRequests, 'maskedValueRequests').map(parseMaskedValueRequest) }
      : {}),
    ...(raw.housekeeping !== undefined ? { housekeeping: parseHousekeeping(raw.housekeeping) } : {}),
    // operator-leftovers US-009: absent stays absent — a sync without the field keeps what the runner stored.
    ...(raw.leftovers !== undefined ? { leftovers: parseLeftovers(raw.leftovers) } : {}),
  };
}
