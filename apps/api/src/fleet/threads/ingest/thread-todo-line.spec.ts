import { parseThreadLine } from './thread-line';

const validItem = { text: ' Fix it ', status: 'pending' };
const parseTodo = (line: unknown) => parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [validItem], ...line as object }));

describe('parseThreadLine todo_list lines (US-002)', () => {
  it('AC-1: trims item text and returns a typed todo_list line', () => {
    expect(parseTodo({})).toEqual({
      type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }],
    });
  });

  it('AC-2: rejects an unknown source', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'other', items: [] }))).toEqual({ bad: true });
  });

  it('AC-3: rejects more than 30 items', () => {
    const items = Array.from({ length: 31 }, (_, index) => ({ text: `item ${index}`, status: 'pending' }));
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items }))).toEqual({ bad: true });
  });

  it('AC-4: rejects an unknown status', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'done' }] }))).toEqual({ bad: true });
  });

  it('AC-5: rejects text longer than 200 characters after trimming', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: ` ${'x'.repeat(201)} `, status: 'pending' }] }))).toEqual({ bad: true });
  });

  it('AC-6: rejects text that is empty after trimming', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: '   ', status: 'pending' }] }))).toEqual({ bad: true });
  });

  it('AC-7: accepts an empty list to clear current todos', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'acp', items: [] }))).toEqual({ type: 'todo_list', source: 'acp', items: [] });
  });

  it('AC-8: rejects a non-array items container', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: 'x' }))).toEqual({ bad: true });
  });

  it('AC-9: rejects an item whose text is not a string', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: 7, status: 'pending' }] }))).toEqual({ bad: true });
  });

  it('AC-10: rejects null and primitive items', () => {
    for (const item of [null, 5]) {
      expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [item] }))).toEqual({ bad: true });
    }
  });

  it('AC-11: keeps a valid ISO timestamp and drops an invalid timestamp', () => {
    const line = { type: 'todo_list', source: 'tool', items: [{ text: ' Fix it ', status: 'pending' }] };
    expect(parseThreadLine(Buffer.from(JSON.stringify({ ...line, at: '2026-12-05T08:00:00.000Z' })))).toEqual({
      type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }], at: '2026-12-05T08:00:00.000Z',
    });
    expect(parseThreadLine(JSON.stringify({ ...line, at: 'yesterday' }))).toEqual({
      type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }],
    });
  });

  it.each(['2026-12-05T08:00Z', '2026-12-05T08:00+08:00'])('AC-11: keeps minute-precision instant %s', (at) => {
    expect(parseTodo({ at })).toMatchObject({ type: 'todo_list', at });
  });

  it('AC-11: drops a date that parses but is not an ISO instant', () => {
    // `Date.parse` accepts prose and a bare calendar date; neither is an instant the fold can store as `updatedAt`,
    // so the fold stamps its own time instead (B2).
    for (const at of ['December 5, 2026', '2026-12-05', '2026-12-05 08:00', '2026-13-05T08:00:00.000Z']) {
      expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }], at }))).toEqual({
        type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }],
      });
    }
  });

  it('AC-11: drops a timestamp whose day does not exist in the month it names', () => {
    // `Date.parse` normalises `2026-02-29` to 1 March and `2026-02-30` to 2 March, so it cannot tell an impossible
    // date from a real one; the fold publishes the string it receives as `updatedAt`, so the day has to be checked
    // against the month and year the timestamp names (B2).
    for (const at of ['2026-02-29T08:00:00Z', '2026-02-30T08:00:00.000Z', '2026-04-31T08:00:00.000Z', '2100-02-29T00:00:00Z']) {
      expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }], at }))).toEqual({
        type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }],
      });
    }
  });

  it('AC-11: keeps a leap day that exists, the century rule included', () => {
    for (const at of ['2028-02-29T08:00:00Z', '2024-02-29T08:00:00.000Z', '2000-02-29T00:00:00Z', '2026-12-31T23:59:59Z', '2026-12-05T08:00:00+08:00']) {
      expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }], at }))).toEqual({
        type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }], at,
      });
    }
  });

  it('AC-11: drops a timestamp whose month or day field is zero', () => {
    for (const at of ['2026-00-05T08:00:00Z', '2026-12-00T08:00:00Z']) {
      expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }], at }))).toEqual({
        type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }],
      });
    }
  });

  it('replaces a lone surrogate left by the agent\'s cut at the 200-code-unit bound with U+FFFD', () => {
    // The ACP agent cuts item text at TODO_MAX_TEXT (200 UTF-16 code units), which can split an astral character and
    // leave a lone high surrogate. PostgreSQL JSONB cannot store one, and the whole fold transaction would fail (B1).
    const cut = `${'a'.repeat(199)}😀`.slice(0, 200);
    expect(cut).toHaveLength(200);
    expect(cut.charCodeAt(199)).toBe(0xd83d);

    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'acp', items: [{ text: cut, status: 'pending' }] }))).toEqual({
      type: 'todo_list', source: 'acp', items: [{ text: `${'a'.repeat(199)}\uFFFD`, status: 'pending' }],
    });
  });

  it('replaces a lone low surrogate and keeps a surrogate pair intact', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: 'a\uDC00b', status: 'pending' }] }))).toEqual({
      type: 'todo_list', source: 'tool', items: [{ text: 'a\uFFFDb', status: 'pending' }],
    });
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [{ text: 'Fix 😀 it', status: 'pending' }] }))).toEqual({
      type: 'todo_list', source: 'tool', items: [{ text: 'Fix 😀 it', status: 'pending' }],
    });
  });

  it('accepts all statuses and exact item/list bounds', () => {
    const items = [
      { text: 'x', status: 'pending' },
      { text: 'y'.repeat(200), status: 'in_progress' },
      { text: 'z', status: 'completed' },
      ...Array.from({ length: 27 }, (_, index) => ({ text: `item ${index}`, status: 'pending' })),
    ];
    const parsed = parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'acp', items }));
    expect(parsed).toMatchObject({ type: 'todo_list', source: 'acp' });
    if ('type' in parsed && parsed.type === 'todo_list') {
      expect(parsed.items.slice(0, 3)).toEqual([{ text: 'x', status: 'pending' }, { text: 'y'.repeat(200), status: 'in_progress' }, { text: 'z', status: 'completed' }]);
      expect(parsed.items).toHaveLength(30);
    }
  });

  it('rejects an array item with a non-object shape', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'todo_list', source: 'tool', items: [[]] }))).toEqual({ bad: true });
  });
});
