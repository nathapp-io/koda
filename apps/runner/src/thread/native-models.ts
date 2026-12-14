import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_PROTOCOL_NAMES, type Catalog } from '@nathapp/nax-ai';
import { THREAD_LIMITS, THREAD_MODEL_ID_RE } from '@nathapp/fleet-protocol';
import type { NativeCatalogOverrides } from '@nathapp/nax-agent';

export interface NativeModelSet {
  models: string[];
  defaultModel: string | null;
  configured?: string[];
  catalogOverrides?: NativeCatalogOverrides;
}

interface NativeTier { key: string; model: string; provider: string }

export interface NativeModelConfig {
  readonly tiers: readonly NativeTier[];
  readonly providers: readonly string[];
  readonly overrides: readonly string[];
  readonly catalogOverrides: NativeCatalogOverrides;
}

const emptyConfig = (): NativeModelConfig => ({ tiers: [], providers: [], overrides: [], catalogOverrides: [] });

export async function readNativeModelConfig(naxHome: string): Promise<NativeModelConfig> {
  let text: string;
  try {
    text = await readFile(join(naxHome, 'config.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyConfig();
    throw error;
  }

  let config: unknown;
  try { config = JSON.parse(text) as unknown; } catch { return emptyConfig(); }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return emptyConfig();
  const root = config as Record<string, unknown>;
  const agent = root.agent;
  const nativeAgent = typeof agent === 'object' && agent !== null && !Array.isArray(agent)
    ? (agent as Record<string, unknown>).native : undefined;
  const overridesRaw = typeof nativeAgent === 'object' && nativeAgent !== null && !Array.isArray(nativeAgent)
    ? (nativeAgent as Record<string, unknown>).catalogOverrides : undefined;
  const catalogOverrides: NativeCatalogOverrides = Array.isArray(overridesRaw) ? overridesRaw as NativeCatalogOverrides : [];
  const overrides: string[] = [];
  for (const entry of catalogOverrides) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const item = entry as unknown as Record<string, unknown>;
    if (typeof item.provider !== 'string' || !Array.isArray(item.models)) continue;
    for (const model of item.models) {
      if (typeof model !== 'object' || model === null || Array.isArray(model)) continue;
      const definition = model as Record<string, unknown>;
      if (definition.supportsTools !== true || typeof definition.id !== 'string') continue;
      const id = `${item.provider}/${definition.id}`;
      if (THREAD_MODEL_ID_RE.test(id)) overrides.push(id);
    }
  }

  const models = root.models;
  const native = typeof models === 'object' && models !== null && !Array.isArray(models)
    ? (models as Record<string, unknown>).native : undefined;
  const tiers: NativeTier[] = [];
  if (typeof native === 'object' && native !== null && !Array.isArray(native)) {
    for (const [key, value] of Object.entries(native as Record<string, unknown>)) {
      const modelValue = typeof value === 'string'
        ? value
        : typeof value === 'object' && value !== null && !Array.isArray(value)
          ? (value as Record<string, unknown>).model
          : undefined;
      if (typeof modelValue !== 'string') continue;
      const model = modelValue.replace(/\[[^\]]*\]$/, '');
      const separator = model.indexOf('/');
      if (separator <= 0 || !THREAD_MODEL_ID_RE.test(model)) continue;
      tiers.push({ key, model, provider: model.slice(0, separator) });
    }
  }
  return { tiers, providers: [...new Set(tiers.map((tier) => tier.provider))].sort(), overrides, catalogOverrides };
}

export function nativeModelsForProviders(config: NativeModelConfig, eligible: ReadonlySet<string>, catalog: Catalog | null): NativeModelSet {
  const configured: string[] = [];
  const appendConfigured = (model: string): void => {
    if (!configured.includes(model) && configured.length < THREAD_LIMITS.maxNativeModels) configured.push(model);
  };
  for (const tier of config.tiers) if (eligible.has(tier.provider)) appendConfigured(tier.model);
  for (const model of config.overrides) appendConfigured(model);

  const models = [...configured];
  if (catalog !== null) {
    for (const provider of [...eligible].filter((id) => id !== 'openrouter').sort()) {
      for (const item of catalog.listModels(provider)) {
        if (item.supportsTools !== true || !DEFAULT_PROTOCOL_NAMES.some((name) => name === item.protocol)) continue;
        const model = `${provider}/${item.id}`;
        if (!THREAD_MODEL_ID_RE.test(model) || models.includes(model)) continue;
        if (models.length >= THREAD_LIMITS.maxNativeCatalogModels) break;
        models.push(model);
      }
      if (models.length >= THREAD_LIMITS.maxNativeCatalogModels) break;
    }
  }
  const balanced = config.tiers.find((tier) => tier.key === 'balanced' && models.includes(tier.model));
  return { models, defaultModel: balanced?.model ?? models[0] ?? null, configured, catalogOverrides: config.catalogOverrides };
}

export async function readNativeModels(naxHome: string, available: ReadonlySet<string>): Promise<NativeModelSet> {
  return nativeModelsForProviders(await readNativeModelConfig(naxHome), available, null);
}

/** The available credential providers, plus configured providers when the provider vault is enabled. */
export function tierProvidersFor(config: NativeModelConfig, available: ReadonlySet<string>, providerVault: boolean): ReadonlySet<string> {
  if (!providerVault) return available;
  const providers = new Set(available);
  for (const tier of config.tiers) providers.add(tier.provider);
  for (const model of config.overrides) providers.add(model.slice(0, model.indexOf('/')));
  return providers;
}

export async function nativeModelProviders(naxHome: string): Promise<string[]> {
  return [...(await readNativeModelConfig(naxHome)).providers];
}
