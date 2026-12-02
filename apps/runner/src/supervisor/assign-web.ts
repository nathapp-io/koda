import { THREAD_WEB_SEARCH_BACKENDS, type ChatThreadKind, type ThreadAction, type ThreadBackend, type ThreadWebAssign, type ThreadWebSearchBackend } from '@nathapp/fleet-protocol';

/**
 * thread-web-tools US-006: the `web` block of a THREAD ASSIGN, re-validated on the runner (D30 — the server is
 * trusted to deliver, not to be well formed). The block decides whether nax-agent gets web tools at all, and its
 * one URL reaches a fetch exemption, so only the validated fields are copied and every odd shape refuses the whole
 * ASSIGN rather than being ignored.
 *
 * The bound and the backend list mirror the API's project web settings (`apps/api/src/fleet/jobs/thread-web-assign.ts`)
 * through `@nathapp/fleet-protocol`, and are copied here on purpose: the runner imports no business rule from apps/api.
 */
export const THREAD_WEB_BASE_URL_MAX_CHARS = 2_048;
/** The keys a `web` block may carry; anything else is a server this runner does not understand. */
const WEB_KEYS: ReadonlySet<string> = new Set(['search']);
/** The keys one `search` may carry. */
const SEARCH_KEYS: ReadonlySet<string> = new Set(['backend', 'baseUrl']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).every((key) => allowed.has(key));

const isSearchBackend = (value: unknown): value is ThreadWebSearchBackend =>
  typeof value === 'string' && (THREAD_WEB_SEARCH_BACKENDS as readonly string[]).includes(value);

/** A searxng base URL: an absolute `http:` or `https:` origin and at most the API's own bound. */
function isHttpUrl(value: string): boolean {
  if (value.length === 0 || value.length > THREAD_WEB_BASE_URL_MAX_CHARS) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** What the parser already validated about the thread the block belongs to. */
export interface ThreadWebContext {
  /** `REPO` or `PROJECT`; absent means `REPO` (an older API). */
  readonly kind: ChatThreadKind | undefined;
  readonly backendKind: ThreadBackend['kind'];
  readonly action: ThreadAction;
}

/**
 * The `web` block a native SESSION on a checkout-less-or-repo thread may carry, or null when this ASSIGN must not
 * bring one. Web tools are native-only (an ACP agent brings its own), never on a WORKSPACE thread, and never on
 * PUBLISH or DISCARD.
 */
export function cleanThreadWeb(raw: unknown, ctx: ThreadWebContext): ThreadWebAssign | null {
  if ((ctx.kind ?? 'REPO') === 'WORKSPACE') return null;
  if (ctx.backendKind !== 'native') return null;
  if (ctx.action !== 'SESSION') return null;
  if (!isObject(raw) || !hasOnlyKeys(raw, WEB_KEYS)) return null;
  const search = raw['search'];
  // No search is fetch-only: the API sends `web: {}` for a project whose search is off or has no usable backend.
  if (search === undefined) return {};
  if (!isObject(search) || !hasOnlyKeys(search, SEARCH_KEYS)) return null;
  const backend = search['backend'];
  if (!isSearchBackend(backend)) return null;
  const baseUrl = search['baseUrl'];
  if (baseUrl === undefined) {
    // An exempt origin is searxng's alone: without one, a searxng search has nowhere to go.
    return backend === 'searxng' ? null : { search: { backend } };
  }
  if (backend !== 'searxng') return null;
  if (typeof baseUrl !== 'string' || !isHttpUrl(baseUrl)) return null;
  return { search: { backend, baseUrl } };
}
