/**
 * mock-flow-checks: the committed mocks of a feature as the PRD review prompt states them. Pure (no I/O). The spec
 * text is untrusted: it only decides the fixed parenthesis of each path and is never copied into the block.
 */

/** Heads the path lines in the prompt. Not part of the block, so fitting never counts it as a path. */
export const FLOW_MOCK_FACTS_HEADING = 'Mocks committed on this branch:';

export const FLOW_MOCK_FACTS_INSTRUCTION = 'If the spec names a mock path in a story and the PRD story does not, report it as a fidelity finding and restore the reference in a PRD edit. A committed mock that no spec story names is at most a minor.';

const MAX_PATHS = 20;
const REST_LINE = /^and (\d+) more$/;

const restLine = (count: number): string[] => (count > 0 ? [`and ${count} more`] : []);

/** One line per path, at most `MAX_PATHS` of them; empty without paths. A null spec text gives no verdict. */
export function mockFactsBlock(paths: readonly string[], specText: string | null): string {
  const verdict = (path: string): string => {
    if (specText === null) return '';
    return specText.includes(path) ? ' (named in the spec)' : ' (not named in the spec)';
  };
  const lines = paths.slice(0, MAX_PATHS).map((path) => `- ${path}${verdict(path)}`);
  return [...lines, ...restLine(paths.length - lines.length)].join('\n');
}

/**
 * The block cut to `maxLength` by dropping whole lines from its end and counting them in the last line; empty when
 * not one path line fits.
 */
export function fitMockFacts(block: string, maxLength: number): string {
  if (block.length <= maxLength) return block;
  const all = block.split('\n');
  const rest = REST_LINE.exec(all[all.length - 1]);
  const lines = rest ? all.slice(0, -1) : all;
  const unlisted = rest ? Number(rest[1]) : 0;
  for (let kept = lines.length - 1; kept > 0; kept -= 1) {
    const fitted = [...lines.slice(0, kept), ...restLine(unlisted + lines.length - kept)].join('\n');
    if (fitted.length <= maxLength) return fitted;
  }
  return '';
}
