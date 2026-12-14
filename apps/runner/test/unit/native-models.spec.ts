import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_PROTOCOL_NAMES, type Catalog } from '@nathapp/nax-ai';
import type { NativeCatalogOverrides } from '@nathapp/nax-agent';
import { nativeModelsForProviders, readNativeModelConfig, tierProvidersFor, type NativeModelConfig } from '../../src/thread/native-models';

const root = join(import.meta.dir, `.native-models-${crypto.randomUUID()}`);
const home = join(root, 'home');
beforeAll(async () => { await mkdir(home, { recursive: true }); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });
async function configFile(value: unknown): Promise<void> { await writeFile(join(home, 'config.json'), JSON.stringify(value)); }
function catalog(entries: Record<string, Array<{ id: string; supportsTools: boolean; protocol?: string }>>): Catalog {
  return { listModels: (provider: string) => entries[provider] ?? [] } as unknown as Catalog;
}
const cfg = (tiers: NativeModelConfig['tiers'] = [], overrides: string[] = [], catalogOverrides: NativeCatalogOverrides = []): NativeModelConfig => ({
  tiers, providers: [], overrides, catalogOverrides,
});
const tier = (key: string, model: string) => ({ key, model, provider: model.split('/')[0] ?? '' });
const protocol = DEFAULT_PROTOCOL_NAMES[0] ?? 'openai-responses';

test('AC-1: parses tool-capable catalog overrides from config', async () => {
  await configFile({ agent: { native: { catalogOverrides: [{ provider: 'strata', models: [{ id: 'swift-1.5', supportsTools: true }, { id: 'embed-1', supportsTools: false }] }] } } });
  expect((await readNativeModelConfig(home)).overrides).toEqual(['strata/swift-1.5']);
});
test('AC-2: ignores absent or non-array overrides', async () => {
  await configFile({ agent: { native: { catalogOverrides: 'nope' } } });
  expect(await readNativeModelConfig(home)).toMatchObject({ overrides: [], catalogOverrides: [] });
  await configFile({});
  expect(await readNativeModelConfig(home)).toMatchObject({ overrides: [], catalogOverrides: [] });
});
test('AC-3: rejects invalid override model ids', async () => {
  await configFile({ agent: { native: { catalogOverrides: [{ provider: 'strata', models: [{ id: 'bad id', supportsTools: true }] }] } } });
  expect((await readNativeModelConfig(home)).overrides).toEqual([]);
});
test('AC-4: returns configured models followed by sorted eligible catalog models', () => {
  const result = nativeModelsForProviders(cfg([tier('fast', 'openai-codex/a'), tier('balanced', 'opencode-go/b')], ['strata/x']), new Set(['openai-codex', 'opencode-go']), catalog({ 'openai-codex': [{ id: 'a', supportsTools: true, protocol }, { id: 'c', supportsTools: true, protocol }] }));
  expect(result.models).toEqual(['openai-codex/a', 'opencode-go/b', 'strata/x', 'openai-codex/c']);
});
test('AC-5: returns configured list separately', () => {
  expect(nativeModelsForProviders(cfg([tier('fast', 'openai-codex/a'), tier('balanced', 'opencode-go/b')], ['strata/x']), new Set(['openai-codex', 'opencode-go']), catalog({})).configured).toEqual(['openai-codex/a', 'opencode-go/b', 'strata/x']);
});
test('AC-6: excludes catalog models without tool support but keeps eligible models', () => {
  expect(nativeModelsForProviders(cfg(), new Set(['p']), catalog({ p: [{ id: 'no-tools', supportsTools: false, protocol }, { id: 'kept', supportsTools: true, protocol }] })).models).toEqual(['p/kept']);
});
test('AC-7: excludes unsupported catalog protocols but keeps supported models', () => {
  expect(nativeModelsForProviders(cfg(), new Set(['p']), catalog({ p: [{ id: 'unsupported', supportsTools: true, protocol: 'unsupported' }, { id: 'kept', supportsTools: true, protocol }] })).models).toEqual(['p/kept']);
});
test('AC-8: excludes invalid catalog ids but keeps valid models', () => {
  expect(nativeModelsForProviders(cfg(), new Set(['p']), catalog({ p: [{ id: 'bad id', supportsTools: true, protocol }, { id: 'kept', supportsTools: true, protocol }] })).models).toEqual(['p/kept']);
});
test('AC-9: does not browse OpenRouter catalog models', () => {
  expect(nativeModelsForProviders(cfg([], ['openrouter/deepseek/v4']), new Set(['openrouter']), catalog({ openrouter: [{ id: 'deepseek/v4', supportsTools: true, protocol }, { id: 'other/m', supportsTools: true, protocol }] })).models.filter((m) => m.startsWith('openrouter/'))).toEqual(['openrouter/deepseek/v4']);
});
test('AC-10: filters ineligible catalog providers while keeping eligible provider models', () => {
  expect(nativeModelsForProviders(cfg(), new Set(['allowed']), catalog({ denied: [{ id: 'm', supportsTools: true, protocol }], allowed: [{ id: 'm', supportsTools: true, protocol }] })).models).toEqual(['allowed/m']);
});
test('AC-11: vault enables available, tier and override providers', () => {
  expect(tierProvidersFor(cfg([tier('fast', 'openai-codex/a')], ['strata/x']), new Set(['anthropic']), true)).toEqual(new Set(['anthropic', 'openai-codex', 'strata']));
});
test('AC-12: null catalog makes models equal configured', () => {
  const result = nativeModelsForProviders(cfg([tier('fast', 'p/m')], ['q/n']), new Set(['p']), null);
  expect(result.models).toEqual(result.configured ?? []);
});
test('AC-13: caps catalog result at 256 after configured models', () => {
  const entries = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, supportsTools: true, protocol }));
  const result = nativeModelsForProviders(cfg([tier('fast', 'p/configured')]), new Set(['p']), catalog({ p: entries }));
  expect(result.models).toHaveLength(256);
  expect(result.models[0]).toBe('p/configured');
});
test('AC-14: prefers balanced default and otherwise first model', () => {
  const eligible = new Set(['p', 'q']);
  expect(nativeModelsForProviders(cfg([tier('fast', 'p/a'), tier('balanced', 'q/b')]), eligible, null).defaultModel).toBe('q/b');
  expect(nativeModelsForProviders(cfg([tier('fast', 'p/a')]), eligible, null).defaultModel).toBe('p/a');
  expect(nativeModelsForProviders(cfg(), eligible, catalog({ p: [{ id: 'catalog-first', supportsTools: true, protocol }] })).defaultModel).toBe('p/catalog-first');
});
test('AC-15: carries raw catalog overrides', () => {
  const raw = [{ provider: 'strata', models: [] }];
  expect(nativeModelsForProviders(cfg([], [], raw), new Set(), null).catalogOverrides).toBe(raw);
});
