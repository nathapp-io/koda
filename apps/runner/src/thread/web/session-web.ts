import { createSearchBackend, createSessionWeb, type SearchBackend, type SessionWeb, type SessionWebOptions, type WebExposureSnapshot } from '@nathapp/nax-agent/web';
import type { ThreadWebAssign } from '@nathapp/fleet-protocol';
import type { ThreadProviderKeys } from '../session-factory';

export const THREAD_WEB_LIMITS = {
  maxResults: 8,
  fetch: { maxBytes: 200_000, timeoutMs: 15_000 },
} as const;

export type SearchBackendFactory = typeof createSearchBackend;
export type ThreadSearchStatus = 'on' | 'no_key' | 'off';

export interface SearchBackendSelection {
  search?: SearchBackend;
  status: ThreadSearchStatus;
}

export interface ThreadWebPieces extends SessionWeb {
  searchStatus: ThreadSearchStatus;
}

/** Build the package-owned web tools, exposure guard and proxied sandbox for one native thread. */
export function buildThreadWeb(
  input: { remoteHosts: readonly string[]; snapshot?: WebExposureSnapshot },
  selection: SearchBackendSelection,
  web: ThreadWebAssign | undefined,
  create: typeof createSessionWeb = createSessionWeb,
): ThreadWebPieces {
  const options: SessionWebOptions = {
    ...(selection.search === undefined ? {} : { search: selection.search }),
    ...(web?.search?.backend === 'searxng' ? { searchBaseUrl: web.search.baseUrl } : {}),
    maxResults: THREAD_WEB_LIMITS.maxResults,
    fetch: THREAD_WEB_LIMITS.fetch,
    remoteHosts: input.remoteHosts,
    ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
  };
  return { ...create(options), searchStatus: selection.status };
}

/** Selects a configured backend. Key material is resolved lazily, once for each search by nax-agent. */
export async function selectSearchBackend(
  web: ThreadWebAssign | undefined,
  providerKeys: ThreadProviderKeys | undefined,
  create: SearchBackendFactory = createSearchBackend,
): Promise<SearchBackendSelection> {
  const config = web?.search;
  if (config === undefined) return { status: 'off' };

  try {
    if (config.backend === 'searxng') {
      return { search: create({ id: 'searxng', baseUrl: config.baseUrl }), status: 'on' };
    }
    if (providerKeys === undefined) return { status: 'no_key' };
    let granted = false;
    try {
      granted = await providerKeys.granted(config.backend);
    } catch {
      return { status: 'no_key' };
    }
    if (!granted) return { status: 'no_key' };
    return {
      search: create({
        id: config.backend,
        apiKey: () => providerKeys.key?.(config.backend) ?? Promise.resolve(undefined),
      }),
      status: 'on',
    };
  } catch {
    return { status: 'off' };
  }
}
