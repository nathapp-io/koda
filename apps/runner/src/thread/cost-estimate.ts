import { defaultProviders, normaliseCatalog, type Catalog, type Pricing } from '@nathapp/nax-ai';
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

let bundledCatalogPromise: Promise<Catalog> | undefined;

/** Load the bundled provider catalog once per process. */
export function loadBundledCatalog(): Promise<Catalog> {
  bundledCatalogPromise ??= defaultProviders().then((providers) => normaliseCatalog(providers));
  return bundledCatalogPromise;
}
