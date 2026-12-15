import { describe, expect, test } from 'bun:test';
import { cursorModelVariants } from './acp-model-variants';
import { createAcpModelVariantStore } from './acp-model-variant-store';

/** The three gpt-5.5 reasoning ids the integration stories quote. */
const REASONING_IDS = [
  'gpt-5.5[context=272k,reasoning=low]',
  'gpt-5.5[context=272k,reasoning=medium]',
  'gpt-5.5[context=272k,reasoning=high]',
];

/** A store holding the real parser table for those three ids. */
function storeWithCursor() {
  const store = createAcpModelVariantStore();
  store.set('cursor', cursorModelVariants(REASONING_IDS));
  return store;
}

describe('AcpModelVariantStore: set and efforts (US-005 AC-1, AC-7, AC-8)', () => {
  test('AC-1: efforts() reports the Cursor effort keys in offer order', () => {
    expect(storeWithCursor().efforts()).toEqual({ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } });
  });

  test('AC-7: clear removes the agent, leaving efforts() empty', () => {
    const store = storeWithCursor();
    store.clear('cursor');
    expect(store.efforts()).toEqual({});
  });

  test('AC-8: a table with no keyed model contributes no effort entry', () => {
    const store = createAcpModelVariantStore();
    store.set('cursor', cursorModelVariants(['composer-1[]']));
    expect(store.efforts()).toEqual({});
  });

  test('clear on an agent that was never set is a no-op', () => {
    const store = createAcpModelVariantStore();
    store.clear('cursor');
    expect(store.efforts()).toEqual({});
  });

  test('a later set replaces the earlier table for the same agent', () => {
    const store = storeWithCursor();
    store.set('cursor', cursorModelVariants(['composer-1[]']));
    expect(store.efforts()).toEqual({});
    expect(store.resolve('cursor', 'gpt-5.5', 'high')).toEqual({ kind: 'unlisted' });
  });

  test('efforts() reports only the agents that have a keyed model', () => {
    const store = storeWithCursor();
    store.set('codex', cursorModelVariants(['composer-1[]']));
    store.clear('claude');
    expect(store.efforts()).toEqual({ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } });
  });
});

describe('AcpModelVariantStore: resolve (US-005 AC-2, AC-3, AC-4, AC-5, AC-6)', () => {
  test('AC-2: a keyed pair resolves to the exact Cursor id', () => {
    expect(storeWithCursor().resolve('cursor', 'gpt-5.5', 'high')).toEqual({ kind: 'exact', id: 'gpt-5.5[context=272k,reasoning=high]' });
  });

  test('AC-3: a keyed model with no effort is refused', () => {
    expect(storeWithCursor().resolve('cursor', 'gpt-5.5', undefined)).toEqual({ kind: 'refused' });
  });

  test('AC-4: a keyed model with an effort it does not offer is refused', () => {
    expect(storeWithCursor().resolve('cursor', 'gpt-5.5', 'xhigh')).toEqual({ kind: 'refused' });
  });

  test('AC-5: a bare name with no exact entry is unlisted, with or without an effort', () => {
    const store = storeWithCursor();
    expect(store.resolve('cursor', 'composer-1', undefined)).toEqual({ kind: 'unlisted' });
    expect(store.resolve('cursor', 'composer-1', 'high')).toEqual({ kind: 'unlisted' });
  });

  test('AC-6: an agent with no table is unlisted', () => {
    expect(storeWithCursor().resolve('codex', 'gpt-5.5', 'high')).toEqual({ kind: 'unlisted' });
  });

  test('an undefined model is unlisted even for an agent that has a table', () => {
    expect(storeWithCursor().resolve('cursor', undefined, 'high')).toEqual({ kind: 'unlisted' });
  });

  test('after clear, every pair of that agent is unlisted', () => {
    const store = storeWithCursor();
    store.clear('cursor');
    expect(store.resolve('cursor', 'gpt-5.5', 'high')).toEqual({ kind: 'unlisted' });
  });

  test('efforts() hands out a fresh copy, so a caller cannot mutate the store', () => {
    const store = storeWithCursor();
    const first = store.efforts();
    first.cursor?.['gpt-5.5']?.push('xhigh');
    expect(store.efforts()).toEqual({ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } });
  });
});
