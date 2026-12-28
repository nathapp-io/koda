import { agentBlock, agentLine, readPhaseReport } from './phase-report';

const block = (value: unknown) => ['```json', typeof value === 'string' ? value : JSON.stringify(value), '```'].join('\n');
const report = { status: 'done', summary: 'built it', questions: ['Which port?'], unverified: ['the live call'] };

describe('readPhaseReport', () => {
  it('reads the fenced block at the end of the output', () => {
    expect(readPhaseReport(`Done.\n${block(report)}\n`)).toEqual(report);
  });

  it('takes the last fenced block', () => {
    const output = [block({ ...report, summary: 'first' }), 'text', block({ ...report, summary: 'second' })].join('\n');
    expect(readPhaseReport(output)?.summary).toBe('second');
  });

  it('reads the last block when the output was cut inside an earlier one', () => {
    expect(readPhaseReport(`const a = 1;\n\`\`\`\nmore\n${block(report)}`)).toEqual(report);
  });

  it.each([
    ['no block', 'All done.'],
    ['an empty output', ''],
    ['bare JSON', JSON.stringify(report)],
    ['an unreadable block', block('{nope')],
    ['a list', block([report])],
    ['an unknown status', block({ ...report, status: 'finished' })],
    ['no summary', block({ status: 'done' })],
    ['an empty summary', block({ ...report, summary: '  ' })],
  ])('gives null for %s', (_name, output) => {
    expect(readPhaseReport(output)).toBeNull();
  });

  it('takes a report without lists', () => {
    expect(readPhaseReport(block({ status: 'blocked', summary: 's' })))
      .toEqual({ status: 'blocked', summary: 's', questions: [], unverified: [] });
  });

  it('keeps at most 10 questions and 20 unverified items of 500 characters', () => {
    const many = (count: number) => Array.from({ length: count }, () => 'x'.repeat(600));
    const read = readPhaseReport(block({ status: 'plan_complete', summary: 'y'.repeat(600), questions: many(12), unverified: many(25) }));
    expect(read?.summary).toHaveLength(500);
    expect(read?.questions.map((q) => q.length)).toEqual(Array(10).fill(500));
    expect(read?.unverified.map((q) => q.length)).toEqual(Array(20).fill(500));
  });

  it('strips control characters and lone surrogates, and drops what is not text', () => {
    const read = readPhaseReport(block({
      status: 'done', summary: 'a\u0000b\u001b[31mc\nd', questions: [1, '', 'q\ud800'], unverified: 'no list',
    }));
    expect(read).toEqual({ status: 'done', summary: 'a b [31mc d', questions: ['q\ufffd'], unverified: [] });
  });
});

describe('agent text', () => {
  it('keeps the lines of a block and nothing else that controls', () => {
    expect(agentBlock('a\r\n\tb\u0000\u2028c', 100)).toBe('a\n\tb \nc');
  });

  it('makes one line', () => {
    expect(agentLine('  a \n\n b\u007f ', 100)).toBe('a b');
  });
});
