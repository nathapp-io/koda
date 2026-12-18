import { ValidationAppException } from '@nathapp/nestjs-common';
import { FEATURE_RE, GIT_REF_RE } from '../jobs/dispatch-input';
import { ACP_EFFORT_RE, ACP_MODEL_ID_RE, MODEL_ID_RE, THREAD_AGENTS, type ChatThreadKind, type ThreadAgent, type ThreadBackend, type ThreadMode } from '../common/thread-jobs';

export interface CreateWorkspaceThreadInput { mode?: ThreadMode; kind?: ChatThreadKind; repoId?: string; feature?: string; baseRef?: string; homeProject?: string; title: string; maxCostUsd?: number; backend: ThreadBackend }
export interface NormalizedCreateWorkspaceThread { kind: 'WORKSPACE'; homeProject?: string; title: string; maxCostUsd: string; backend: ThreadBackend }

/** Workspace-only fields precede the shared project-thread validation tail. */
export function validateCreateWorkspaceThread(value: CreateWorkspaceThreadInput): NormalizedCreateWorkspaceThread {
  if (value.kind !== undefined && value.kind !== 'WORKSPACE') fail('kind');
  if (present(value.repoId) || present(value.feature) || present(value.baseRef)) fail('workspaceFields');
  if (present(value.homeProject) && (typeof value.homeProject !== 'string' || value.homeProject.length < 1 || value.homeProject.length > 100)) fail('homeProject');
  // thread-grow-in-place US-008: PROJECT threads now take ask and full; a WORKSPACE thread stays read-only.
  if (present(value.mode) && value.mode !== 'read') fail('mode');
  const normalized = validateCreateThread({ kind: 'PROJECT', title: value.title, maxCostUsd: value.maxCostUsd, backend: value.backend }, 'main');
  return { kind: 'WORKSPACE', title: normalized.title, maxCostUsd: normalized.maxCostUsd, backend: normalized.backend, ...(present(value.homeProject) ? { homeProject: value.homeProject } : {}) };
}

export interface CreateThreadInput { mode?: ThreadMode; kind?: ChatThreadKind; repoId?: string; feature?: string; baseRef?: string; title: string; maxCostUsd?: number; backend: ThreadBackend; ticketRef?: string | null }

/**
 * The validated create input (fleet S5b §1a-R4): a REPO thread carries the repo, the branch and the nax feature; a
 * PROJECT thread (fleet S5b-R3) carries none of them. Every kind takes a native or an ACP backend (thread-agents-modes
 * US-001, which lifts the 1a-R2 native-only rule for PROJECT and WORKSPACE), and every kind carries its mode
 * (thread-grow-in-place US-008, which lets a PROJECT thread use ask and full like REPO).
 *
 * ticket-spec-step US-001: a REPO thread also carries the ticket it was created for — the canonical upper-case ref, or
 * null for none. Only REPO threads take one, and it is set once, at create time.
 */
export type NormalizedCreateThread =
  | { kind: 'REPO'; mode: ThreadMode; repoId: string; feature: string; baseRef: string; title: string; maxCostUsd: string; backend: ThreadBackend; ticketRef: string | null }
  | { kind: 'PROJECT'; mode: ThreadMode; title: string; maxCostUsd: string; backend: ThreadBackend };

/** US-001: `KEY-N` as a project key (2..6 letters) and a ticket number (1..9 digits, no leading zero). */
const TICKET_REF_RE = /^[A-Z]{2,6}-[1-9]\d{0,8}$/;

/** The native effort ids a create backend accepts (unchanged by thread-agents-modes). */
const NATIVE_EFFORT_RE = /^[a-z]{1,16}$/;

/** 0.0001..10000 with at most 4 decimals (shared by create and the cap PATCH). */
export const MAX_COST_USD_MIN = 0.0001;
export const MAX_COST_USD_MAX = 10000;
const COST_DECIMALS_RE = /^\d+(?:\.\d{1,4})?$/;

export function isMaxCostUsd(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= MAX_COST_USD_MIN && value <= MAX_COST_USD_MAX && COST_DECIMALS_RE.test(String(value));
}

function fail(reason: string): never { throw new ValidationAppException({ reason }, 'threads.input'); }

/** A field the client actually sent; a missing key and a JSON null are both "absent". */
function present(value: unknown): boolean { return value !== undefined && value !== null; }

/**
 * US-001: the create-time ticket ref, canonicalized. A missing key, a JSON null and a blank string all mean "no
 * ticket"; anything else must be a `KEY-N` string once trimmed and upper-cased. A value of another type is refused
 * here, before it could reach the ticket lookup.
 */
function normalizeTicketRef(value: unknown): string | null {
  if (!present(value)) return null;
  if (typeof value !== 'string') fail('ticketRef');
  const ref = value.trim().toUpperCase();
  if (ref.length === 0) return null;
  if (!TICKET_REF_RE.test(ref)) fail('ticketRef');
  return ref;
}

/**
 * Validates the create body and normalizes it to a discriminated value. Checks run in the documented order and the
 * first failure wins; `defaultBranch` is the repo's branch for a REPO thread (create re-runs the second pass with the
 * resolved repo) and is unused for PROJECT.
 *
 * The kind overloads let the caller that already knows the kind read the matching variant without a cast.
 */
export function validateCreateThread(value: CreateThreadInput & { kind?: 'REPO' }, defaultBranch: string): Extract<NormalizedCreateThread, { kind: 'REPO' }>;
export function validateCreateThread(value: CreateThreadInput & { kind: 'PROJECT' }, defaultBranch: string): Extract<NormalizedCreateThread, { kind: 'PROJECT' }>;
export function validateCreateThread(value: CreateThreadInput, defaultBranch: string): NormalizedCreateThread;
export function validateCreateThread(value: CreateThreadInput, defaultBranch: string): NormalizedCreateThread {
  const kind = value.kind ?? 'REPO';
  if (kind !== 'REPO' && kind !== 'PROJECT') fail('kind');
  const mode = value.mode ?? 'read';
  // thread-grow-in-place US-008: every thread kind accepts the three modes here; a WORKSPACE create is kept
  // read-only by `validateCreateWorkspaceThread`, before this tail runs.
  if (!['read', 'ask', 'full'].includes(mode)) fail('mode');
  // Checked before the shared tail so the order stays repoId/feature/baseRef → title → maxCostUsd → backend.
  let repo: { repoId: string; feature: string; baseRef: string } | null = null;
  // US-001: set only on the REPO branch; a PROJECT body that carries one is refused by the PROJECT branch below.
  let ticketRef: string | null = null;
  if (kind === 'REPO') {
    if (typeof value.repoId !== 'string') fail('repoId');
    if (typeof value.feature !== 'string' || !FEATURE_RE.test(value.feature) || value.feature.includes('..') || !GIT_REF_RE.test(`feat/${value.feature}`)) fail('feature');
    const baseRef = value.baseRef ?? defaultBranch;
    if (typeof baseRef !== 'string' || !GIT_REF_RE.test(baseRef)) fail('baseRef');
    ticketRef = normalizeTicketRef(value.ticketRef);
    repo = { repoId: value.repoId, feature: value.feature, baseRef };
  } else {
    if (present(value.repoId) || present(value.feature) || present(value.baseRef)) fail('projectFields');
    // A PROJECT thread has no repository and no ticket scope: a ticket belongs to a repo thread's work.
    if (present(value.ticketRef)) fail('ticketRef');
  }
  if (typeof value.title !== 'string' || value.title.length < 1 || value.title.length > 200 || [...value.title].some((character) => { const code = character.charCodeAt(0); return code < 32 || code === 127; })) fail('title');
  const max = value.maxCostUsd ?? 10;
  if (!isMaxCostUsd(max)) fail('maxCostUsd');
  const backend = value.backend as unknown;
  if (!backend || typeof backend !== 'object' || Array.isArray(backend)) fail('backend');
  const b = backend as Record<string, unknown>;
  const allowed = b.kind === 'native' ? ['kind', 'model', 'effort'] : b.kind === 'acp' ? ['kind', 'agent', 'model', 'effort'] : [];
  if (!allowed.length || Object.keys(b).some((key) => !allowed.includes(key))) fail('backend');
  if (b.kind === 'acp' && !THREAD_AGENTS.includes(b.agent as ThreadAgent)) fail('backend');
  // thread-agents-modes US-001: an ACP model and effort id may carry what the agent advertises (`[...]` option suffixes
  // in a model, digits and dashes in an effort); a native backend keeps the narrower rules.
  const isAcp = b.kind === 'acp';
  if (b.model !== undefined && (typeof b.model !== 'string' || !(isAcp ? ACP_MODEL_ID_RE : MODEL_ID_RE).test(b.model))) fail('backend');
  if (b.effort !== undefined && (typeof b.effort !== 'string' || !(isAcp ? ACP_EFFORT_RE : NATIVE_EFFORT_RE).test(b.effort))) fail('backend');
  if (repo) return { kind: 'REPO', mode, repoId: repo.repoId, feature: repo.feature, baseRef: repo.baseRef, title: value.title, maxCostUsd: String(max), backend: value.backend, ticketRef };
  return { kind: 'PROJECT', mode, title: value.title, maxCostUsd: String(max), backend: value.backend };
}
