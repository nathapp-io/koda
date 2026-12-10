import { defaultProviders, normaliseCatalog, type Catalog, type Pricing, type RawProvider } from '@nathapp/nax-ai';
import { priceCall } from '@nathapp/nax-agent';
import type { ThreadAgent, ThreadBackend } from '@nathapp/fleet-protocol';

/** Catalog providers tried, in order, for an ACP agent's pinned model. An agent with none gets no estimate. */
export const ESTIMATE_PROVIDERS: Readonly<Record<ThreadAgent, readonly string[]>> = {
  codex: ['openai-codex', 'openai'],
  claude: [],
  cursor: [],
};

/** The token counts of one `usage` session event. */
export interface UsageTokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/** Rates for the pinned ACP model, if the bundled catalog carries it. */
export function resolveEstimateRates(catalog: Catalog, backend: ThreadBackend): Pricing | undefined {
  if (backend.kind !== 'acp' || !backend.model) return undefined;
  const providers = ESTIMATE_PROVIDERS[backend.agent];
  if (providers.length === 0) return undefined;
  const model = backend.model.replace(/\[[^\]]*\]$/, '');
  for (const provider of providers) {
    const pricing = catalog.model(provider, model)?.pricing;
    if (pricing) return pricing;
  }
  return undefined;
}

/** Estimate a usage event using the nax-agent pricing implementation. */
export function estimateUsageCost(rates: Pricing, usage: UsageTokens): number | undefined {
  if (usage.inputTokens === 0 && usage.outputTokens === 0 && (usage.cacheRead ?? 0) === 0 && (usage.cacheWrite ?? 0) === 0) {
    return undefined;
  }
  const cost = priceCall({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cacheRead === undefined ? {} : { cacheReadTokens: usage.cacheRead }),
    ...(usage.cacheWrite === undefined ? {} : { cacheWriteTokens: usage.cacheWrite }),
  }, rates).costUsd;
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** The providers a catalog load starts from: nax-ai's bundled catalog outside a test. */
export type CatalogLoader = () => Promise<readonly RawProvider[]>;

/** One successful load per loader: production's {@link defaultProviders} gets the process-wide one. */
const bundledCatalogLoads = new WeakMap<CatalogLoader, Promise<Catalog>>();

/**
 * Load the bundled provider catalog once per process.
 *
 * COST-BUG-5: a load that rejects is NOT cached, so the next thread retries it instead of every later turn of the
 * process going unpriced after one transient failure. A load that resolved stays shared (its catalog is large and
 * immutable), and it is shared per loader, so the injected one a spec passes never displaces production's.
 */
export function loadBundledCatalog(load: CatalogLoader = defaultProviders): Promise<Catalog> {
  const cached = bundledCatalogLoads.get(load);
  if (cached !== undefined) return cached;
  const promise = load().then((providers) => normaliseCatalog(providers));
  bundledCatalogLoads.set(load, promise);
  // A rejection drops the entry: the retry must start a new load, and this handler keeps the dropped promise from
  // being the one nobody observes when the caller's own await is what failed.
  promise.catch(() => {
    if (bundledCatalogLoads.get(load) === promise) bundledCatalogLoads.delete(load);
  });
  return promise;
}
