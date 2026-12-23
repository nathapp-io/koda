import { parseSpecUiImpact } from './spec-ui-impact';

/** The `UI impact` line of a spec draft: the first matching line of the first 40, outside code fences. */
describe('parseSpecUiImpact', () => {
  const filler = (count: number): string[] => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

  it.each([
    ['UI impact: none', 'none'],
    ['UI impact: changes', 'changes'],
    ['ui IMPACT: Changes', 'changes'],
    ['UI impact:changes', 'changes'],
    ['UI impact:    none', 'none'],
    ['   UI impact: none   ', 'none'],
    ['- ui impact: NONE', 'none'],
    ['* UI impact: changes', 'changes'],
    ['**UI impact:** changes', 'changes'],
    ['**UI impact: changes**', 'changes'],
    ['**UI impact**: changes', 'changes'],
    ['- **UI impact:** none', 'none'],
  ])('reads %j as %s', (line, expected) => {
    expect(parseSpecUiImpact(`# Title\n\n${line}\n\nBody`)).toBe(expected);
  });

  it.each([
    'UI impact: maybe',
    'UI impact:',
    'UI impact: changes (the inbox)',
    'UI impact: none.',
    'UI impact : changes',
    'The UI impact: changes',
    '## UI impact: changes',
    '-UI impact: changes',
  ])('does not match %j', (line) => {
    expect(parseSpecUiImpact(`# Title\n${line}\n`)).toBeNull();
  });

  it('answers null for a spec without the line, and for empty text', () => {
    expect(parseSpecUiImpact('# Title\n\nBody')).toBeNull();
    expect(parseSpecUiImpact('')).toBeNull();
  });

  it('takes the first of two lines that disagree', () => {
    expect(parseSpecUiImpact('UI impact: none\nUI impact: changes')).toBe('none');
    expect(parseSpecUiImpact('UI impact: changes\nUI impact: none')).toBe('changes');
  });

  it('skips a line with an unknown value and reads a later valid one', () => {
    expect(parseSpecUiImpact('UI impact: maybe\nUI impact: changes')).toBe('changes');
  });

  it.each(['```', '~~~', '````'])('ignores the line inside a %s code fence', (fence) => {
    expect(parseSpecUiImpact(`${fence}md\nUI impact: changes\n${fence}\n`)).toBeNull();
    expect(parseSpecUiImpact(`  ${fence}\nUI impact: changes\n  ${fence}\nUI impact: none`)).toBe('none');
  });

  it('does not close a fence on a different or shorter marker', () => {
    expect(parseSpecUiImpact('```\n~~~\nUI impact: changes\n```')).toBeNull();
    expect(parseSpecUiImpact('````\n```\nUI impact: changes\n````')).toBeNull();
  });

  it('does not close a fence on a line with text after the marker', () => {
    expect(parseSpecUiImpact('```\n```js\n```\nUI impact: changes')).toBe('changes');
    expect(parseSpecUiImpact('```\n```js\nUI impact: changes\n```')).toBeNull();
  });

  it('hides no line in an indented code block: only fences hide', () => {
    expect(parseSpecUiImpact('# Title\n\n    UI impact: changes\n')).toBe('changes');
  });

  it('hides everything after a fence that never closes', () => {
    expect(parseSpecUiImpact('# Title\n```\ncode\n\nUI impact: changes')).toBeNull();
  });

  it('reads line 40 and not line 41, counting fenced lines', () => {
    expect(parseSpecUiImpact([...filler(39), 'UI impact: changes'].join('\n'))).toBe('changes');
    expect(parseSpecUiImpact([...filler(40), 'UI impact: changes'].join('\n'))).toBeNull();
    expect(parseSpecUiImpact(['```', ...filler(38), '```', 'UI impact: changes'].join('\n'))).toBeNull();
  });

  it('reads CRLF text, with the same 40-line window', () => {
    expect(parseSpecUiImpact('# Title\r\n\r\nUI impact: changes\r\n')).toBe('changes');
    expect(parseSpecUiImpact([...filler(39), 'UI impact: none', ''].join('\r\n'))).toBe('none');
    expect(parseSpecUiImpact([...filler(40), 'UI impact: none'].join('\r\n'))).toBeNull();
  });

  it('ignores a byte order mark at the start', () => {
    expect(parseSpecUiImpact('\uFEFFUI impact: changes\n')).toBe('changes');
    expect(parseSpecUiImpact('\uFEFF```\nUI impact: changes\n```')).toBeNull();
  });
});
