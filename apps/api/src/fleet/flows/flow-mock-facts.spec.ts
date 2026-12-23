import { describe, expect, it } from 'vitest';
import { fitMockFacts, FLOW_MOCK_FACTS_INSTRUCTION, mockFactsBlock } from './flow-mock-facts';

const path = (slug: string) => `.nax/features/inbox/mocks/${slug}.html`;
const paths = (count: number) => Array.from({ length: count }, (_, i) => path(`m${i}`));

describe('mockFactsBlock', () => {
  it('is empty for no paths', () => {
    expect(mockFactsBlock([], 'spec')).toBe('');
  });

  it('says whether the spec text names each path', () => {
    expect(mockFactsBlock([path('inbox'), path('inbox-empty')], `See ${path('inbox')}.`)).toBe(
      `- ${path('inbox')} (named in the spec)\n- ${path('inbox-empty')} (not named in the spec)`,
    );
  });

  it('leaves the parenthesis out without a spec text', () => {
    expect(mockFactsBlock([path('inbox')], null)).toBe(`- ${path('inbox')}`);
  });

  it.each([[20, 20, undefined], [21, 20, 'and 1 more'], [200, 20, 'and 180 more']])(
    'lists at most 20 of %i paths', (count, listed, rest) => {
      const lines = mockFactsBlock(paths(count), null).split('\n');
      expect(lines.filter((line) => line.startsWith('- '))).toHaveLength(listed);
      expect(lines.slice(listed)).toEqual(rest === undefined ? [] : [rest]);
    });

  it('keeps a 512-character path whole', () => {
    const long = path('a'.repeat(512 - path('').length));
    expect(long).toHaveLength(512);
    expect(mockFactsBlock([long], null)).toBe(`- ${long}`);
  });

  it('words the instruction for the reviewer', () => {
    expect(FLOW_MOCK_FACTS_INSTRUCTION).toBe('If the spec names a mock path in a story and the PRD story does not, report it as a fidelity finding and restore the reference in a PRD edit. A committed mock that no spec story names is at most a minor.');
  });
});

describe('fitMockFacts', () => {
  const block = mockFactsBlock(paths(3), null);
  const line = `- ${path('m0')}`;

  it('keeps a block that fits', () => {
    expect(fitMockFacts(block, block.length)).toBe(block);
  });

  it('drops whole lines from the end and counts them', () => {
    expect(fitMockFacts(block, block.length - 1)).toBe(`${line}\n- ${path('m1')}\nand 1 more`);
    expect(fitMockFacts(block, `${line}\nand 2 more`.length)).toBe(`${line}\nand 2 more`);
  });

  it('adds the dropped lines to the count already there', () => {
    const many = mockFactsBlock(paths(25), null);
    expect(fitMockFacts(many, `${line}\nand 24 more`.length)).toBe(`${line}\nand 24 more`);
  });

  it('is empty when not one path fits', () => {
    expect(fitMockFacts(block, `${line}\nand 2 more`.length - 1)).toBe('');
    expect(fitMockFacts(block, -5)).toBe('');
    expect(fitMockFacts('', 100)).toBe('');
  });
});
