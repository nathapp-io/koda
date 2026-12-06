import { describe, expect, mock, test } from 'bun:test';
import { priceCall } from '@nathapp/nax-agent';
import type { Catalog, Pricing } from '@nathapp/nax-ai';
import type { ThreadBackend } from '@nathapp/fleet-protocol';
import { estimateUsageCost, loadBundledCatalog, resolveEstimateRates } from '../../src/thread/cost-estimate';

const codexBackend: ThreadBackend = { kind: 'acp', agent: 'codex', model: 'gpt-6-luna' };
const rates: Pricing = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };

function catalogWith(models: Readonly<Record<string, Pricing>>): Catalog {
  return {
    model: (provider: string, model: string) => {
      const pricing = models[`${provider}/${model}`];
      return pricing ? { pricing } : undefined;
    },
  } as Catalog;
}

describe('thread cost estimates', () => {
  test('AC-1: prefers openai-codex pricing for codex', () => {
    expect(resolveEstimateRates(catalogWith({ 'openai-codex/gpt-6-luna': rates }), codexBackend)).toBe(rates);
  });

  test('AC-2: falls back to openai pricing for codex', () => {
    const fallback: Pricing = { input: 3, output: 4, cacheRead: 2, cacheWrite: 1 };
    expect(resolveEstimateRates(catalogWith({ 'openai/gpt-6-luna': fallback }), codexBackend)).toBe(fallback);
  });

  test('AC-3: strips ACP option suffix before catalog lookup', () => {
    const expected = { pricing: rates };
    const model = mock(() => expected as ReturnType<Catalog['model']>);
    const catalog = { model } as unknown as Catalog;
    expect(resolveEstimateRates(catalog, { ...codexBackend, model: 'gpt-6-luna[context=272k,reasoning=medium]' })).toBe(rates);
    expect(model).toHaveBeenCalledWith('openai-codex', 'gpt-6-luna');
  });

  test('AC-4: does not look up Claude rates', () => {
    const model = mock(() => undefined);
    expect(resolveEstimateRates({ model } as unknown as Catalog, { kind: 'acp', agent: 'claude', model: 'claude-sonnet-5-5' })).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
  });

  test('AC-5: native threads have no estimate rates', () => {
    expect(resolveEstimateRates(catalogWith({}), { kind: 'native', model: 'gpt-6-luna' })).toBeUndefined();
  });

  test('AC-6: codex without pinned model has no estimate rates', () => {
    expect(resolveEstimateRates(catalogWith({}), { kind: 'acp', agent: 'codex' })).toBeUndefined();
  });

  test('AC-7: does not look up Cursor rates', () => {
    const model = mock(() => undefined);
    expect(resolveEstimateRates({ model } as unknown as Catalog, { kind: 'acp', agent: 'cursor', model: 'gpt-6-luna' })).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
  });

  test('AC-8: returns undefined when no provider has the model', () => {
    expect(resolveEstimateRates(catalogWith({}), codexBackend)).toBeUndefined();
  });

  test('AC-9: prices ordinary input and output via priceCall', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(estimateUsageCost(rates, usage)).toBe(priceCall(usage, rates).costUsd);
  });

  test('AC-10: passes cache token counts to priceCall', () => {
    const pricing: Pricing = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 };
    const usage = { inputTokens: 1000, outputTokens: 10, cacheRead: 2000, cacheWrite: 300 };
    expect(estimateUsageCost(pricing, usage)).toBe(priceCall({ inputTokens: 1000, outputTokens: 10, cacheReadTokens: 2000, cacheWriteTokens: 300 }, pricing).costUsd);
  });

  test('AC-11: zero tokens have no estimate', () => {
    expect(estimateUsageCost(rates, { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 })).toBeUndefined();
  });

  test('AC-12: catalog is loaded once and shared', async () => {
    expect(await loadBundledCatalog()).toBe(await loadBundledCatalog());
  });

  test('AC-13: bundled catalog includes priced gpt-6-luna', async () => {
    const pricing = loadBundledCatalog().then((catalog) => catalog.model('openai-codex', 'gpt-6-luna')?.pricing);
    expect(typeof (await pricing)?.input).toBe('number');
  });
});
