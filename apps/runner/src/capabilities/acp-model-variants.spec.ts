import { describe, expect, test } from 'bun:test';
import { cursorModelVariants } from './acp-model-variants';

describe('cursorModelVariants', () => {
  const three = [
    'gpt-5.5[context=272k,reasoning=low]',
    'gpt-5.5[context=272k,reasoning=medium]',
    'gpt-5.5[context=272k,reasoning=high]',
  ];

  test('AC-1: offers a bare name for a multi-reasoning model', () => {
    expect(cursorModelVariants(three).models).toEqual(['gpt-5.5']);
  });

  test('AC-2: maps distinct reasoning values to exact ids in first-offered order', () => {
    expect([...cursorModelVariants(three).exact.get('gpt-5.5') ?? []]).toEqual([
      ['low', three[0]], ['medium', three[1]], ['high', three[2]],
    ]);
  });

  test('AC-3: strips an empty settings suffix for a singleton', () => {
    expect(cursorModelVariants(['composer-1[]']).models).toEqual(['composer-1']);
  });

  test('AC-4: a singleton has no exact entry', () => {
    expect(cursorModelVariants(['composer-1[]']).exact.has('composer-1')).toBe(false);
  });

  test('AC-5: omits a reasoning value ambiguous across settings', () => {
    const result = cursorModelVariants([
      'gpt-5.5[context=272k,reasoning=medium]',
      'gpt-5.5[context=1m,reasoning=medium]',
      'gpt-5.5[context=272k,reasoning=high]',
    ]);
    expect([...result.exact.get('gpt-5.5') ?? []]).toEqual([['high', 'gpt-5.5[context=272k,reasoning=high]']]);
  });

  test('AC-6: drops a multi-variant name when every reasoning pair is ambiguous', () => {
    expect(cursorModelVariants([
      'gpt-5.5[context=272k,reasoning=medium]',
      'gpt-5.5[context=1m,reasoning=medium]',
    ]).models).not.toContain('gpt-5.5');
  });

  test('AC-7: ignores invalid reasoning values', () => {
    expect([...cursorModelVariants(['gpt-5.5[reasoning=Bad!]', 'gpt-5.5[reasoning=high]']).exact.get('gpt-5.5') ?? []])
      .toEqual([['high', 'gpt-5.5[reasoning=high]']]);
  });

  test('AC-8: ignores variants without a reasoning key', () => {
    expect([...cursorModelVariants(['gpt-5.5[context=272k]', 'gpt-5.5[reasoning=high]']).exact.get('gpt-5.5') ?? []])
      .toEqual([['high', 'gpt-5.5[reasoning=high]']]);
  });

  test('AC-9: caps efforts at eight while preserving offer order', () => {
    const efforts = ['low', 'medium', 'high', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7'];
    const result = cursorModelVariants(efforts.map((effort) => `gpt-5.5[reasoning=${effort}]`));
    expect([...(result.exact.get('gpt-5.5')?.keys() ?? [])]).toEqual(efforts.slice(0, 8));
  });

  test('AC-10: caps offered bare names at 32', () => {
    const ids = Array.from({ length: 33 }, (_, i) => [`model-${i}[reasoning=low]`, `model-${i}[reasoning=high]`]).flat();
    expect(cursorModelVariants(ids).models).toHaveLength(32);
  });

  test('AC-11: removes exact mappings for names cut by the model cap', () => {
    const ids = Array.from({ length: 33 }, (_, i) => [`model-${i}[reasoning=low]`, `model-${i}[reasoning=high]`]).flat();
    expect(cursorModelVariants(ids).exact.has('model-32')).toBe(false);
  });
});
