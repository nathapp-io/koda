import { MOCK_COMMENT_LIMITS, MockAnchor, anchorLabel, composeSendText, parseAnchor } from './mock-comment-rules';

const CUT = ' [cut; read it with koda_list_mock_comments]';
const base = { selector: 'a', text: '', x: 0, y: 0, frameWidth: 1 };

type SendComment = Parameters<typeof composeSendText>[1][number];
const comment = (id: string, body: string): SendComment => ({ id, version: 1, anchor: null, body });
const mock = { id: 'm1', title: 'Inbox row' };

const bodyOf = (line: string): string => line.slice(line.indexOf(': ') + 2);
const linesOf = (text: string): string[] => text.split('\n').slice(2);

describe('MOCK_COMMENT_LIMITS', () => {
  it('holds the limits of a comment', () => {
    expect(MOCK_COMMENT_LIMITS).toEqual({
      bodyMax: 4000, perMock: 500, selectorMax: 500, textMax: 80, elementIdMax: 64,
      frameWidthMax: 10000, listPage: 20, listBodyMax: 500, sendMax: 50,
    });
  });
});

describe('parseAnchor', () => {
  it('accepts a full anchor and drops unknown keys', () => {
    expect(parseAnchor({ mockElementId: 'row-avatar', selector: 'body > div:nth-of-type(1)', text: 'KL', x: 0.5, y: 0.25, frameWidth: 768, extra: 1 }))
      .toEqual({ ok: true, anchor: { mockElementId: 'row-avatar', selector: 'body > div:nth-of-type(1)', text: 'KL', x: 0.5, y: 0.25, frameWidth: 768 } });
  });

  it('treats null and undefined as "whole mock"', () => {
    expect(parseAnchor(null)).toEqual({ ok: true, anchor: null });
    expect(parseAnchor(undefined)).toEqual({ ok: true, anchor: null });
  });

  it('omits the mockElementId key when it is absent', () => {
    const result = parseAnchor(base);

    expect(result).toStrictEqual({ ok: true, anchor: base });
  });

  it('reads a missing text as the empty string', () => {
    expect(parseAnchor({ selector: 'a', x: 0, y: 0, frameWidth: 1 })).toEqual({ ok: true, anchor: base });
  });

  it.each([
    ['a mockElementId of 1 character', { mockElementId: 'a' }],
    ['a mockElementId of 64 characters', { mockElementId: 'a'.repeat(64) }],
    ['every mockElementId character', { mockElementId: 'Az09_.:-' }],
    ['a selector of 500 characters', { selector: 'a'.repeat(500) }],
    ['a text of 80 characters', { text: 'x'.repeat(80) }],
    ['x and y of 1', { x: 1, y: 1 }],
    ['a frameWidth of 10000', { frameWidth: 10000 }],
  ])('accepts %s', (_name, patch) => {
    expect(parseAnchor({ ...base, ...patch })).toEqual({ ok: true, anchor: { ...base, ...patch } });
  });

  it.each([
    [{ selector: '', text: '', x: 0, y: 0, frameWidth: 1 }, 'selector'],
    [{ selector: 'a'.repeat(501), text: '', x: 0, y: 0, frameWidth: 1 }, 'selector'],
    [{ selector: 'a', text: 'x'.repeat(81), x: 0, y: 0, frameWidth: 1 }, 'text'],
    [{ selector: 'a', text: '', x: 1.01, y: 0, frameWidth: 1 }, 'x'],
    [{ selector: 'a', text: '', x: 0, y: NaN, frameWidth: 1 }, 'y'],
    [{ selector: 'a', text: '', x: 0, y: 0, frameWidth: 0 }, 'frameWidth'],
    [{ selector: 'a', text: '', x: 0, y: 0, frameWidth: 1.5 }, 'frameWidth'],
    [{ mockElementId: 'has space', selector: 'a', text: '', x: 0, y: 0, frameWidth: 1 }, 'mockElementId'],
    ['a string', 'anchor'],
    [[], 'anchor'],
    [new Date(0), 'anchor'],
    [{ ...base, mockElementId: '' }, 'mockElementId'],
    [{ ...base, mockElementId: 'a'.repeat(65) }, 'mockElementId'],
    [{ ...base, mockElementId: null }, 'mockElementId'],
    [{ ...base, mockElementId: 7 }, 'mockElementId'],
    [{ ...base, selector: undefined }, 'selector'],
    [{ ...base, text: null }, 'text'],
    [{ ...base, x: -0.01 }, 'x'],
    [{ ...base, x: '0' }, 'x'],
    [{ ...base, y: -0.01 }, 'y'],
    [{ ...base, y: 1.01 }, 'y'],
    [{ ...base, y: Infinity }, 'y'],
    [{ ...base, frameWidth: 10001 }, 'frameWidth'],
    [{ ...base, frameWidth: '1' }, 'frameWidth'],
  ])('refuses %j naming %s', (raw, field) => {
    expect(parseAnchor(raw)).toEqual({ ok: false, field });
  });

  it.each([
    [{ mockElementId: '', selector: '' }, 'mockElementId'],
    [{ selector: '', text: 1 }, 'selector'],
    [{ text: 1, x: 2 }, 'text'],
    [{ x: 2, y: 2 }, 'x'],
    [{ y: 2, frameWidth: 0 }, 'y'],
  ])('names the first failing field of %j: %s', (patch, field) => {
    expect(parseAnchor({ ...base, ...patch })).toEqual({ ok: false, field });
  });

  it('does not mutate its input', () => {
    const raw = Object.freeze({ ...base, extra: 1 });

    parseAnchor(raw);

    expect(raw).toEqual({ ...base, extra: 1 });
  });
});

describe('anchorLabel', () => {
  it('labels anchors', () => {
    expect(anchorLabel(null)).toBe('whole mock');
    expect(anchorLabel({ mockElementId: 'row-avatar', selector: 'body > span:nth-of-type(2)', text: 'KL', x: 0, y: 0, frameWidth: 1 })).toBe('row-avatar "KL"');
    expect(anchorLabel({ selector: 'body > div:nth-of-type(1) > span:nth-of-type(2)', text: '', x: 0, y: 0, frameWidth: 1 })).toBe('span:nth-of-type(2)');
  });

  it('uses the whole selector when it has one step, and adds the text', () => {
    const anchor: MockAnchor = Object.freeze({ ...base, selector: 'body', text: 'Hello' });

    expect(anchorLabel(anchor)).toBe('body "Hello"');
  });

  it('stays on one line when the text holds newlines and tabs', () => {
    expect(anchorLabel({ ...base, mockElementId: 'row', text: '  one\n\ttwo \r\n three ' })).toBe('row "one two three"');
  });

  it('collapses whitespace in the selector step', () => {
    expect(anchorLabel({ ...base, selector: 'body > div[title="a\n\n  b"] ' })).toBe('div[title="a b"]');
  });

  it('drops the quotes when the text is only whitespace', () => {
    expect(anchorLabel({ ...base, text: ' \n\t ' })).toBe('a');
  });

  it('cuts a long last selector step to 80 characters', () => {
    expect(anchorLabel({ ...base, selector: `body > ${'s'.repeat(300)}` })).toBe('s'.repeat(80));
  });

  it('cuts a selector step between code points', () => {
    expect(anchorLabel({ ...base, selector: '\u{1F600}'.repeat(100) })).toBe('\u{1F600}'.repeat(80));
  });
});

describe('composeSendText', () => {
  it('composes the message a send posts', () => {
    expect(composeSendText({ id: 'm1', title: 'Inbox row' }, [
      { id: 'c1', version: 3, anchor: null, body: 'Overall good.' },
      { id: 'c2', version: 3, anchor: { mockElementId: 'row-state', selector: 's', text: 'Needs you', x: 0, y: 0, frameWidth: 1 }, body: 'Use the primary colour.' },
    ])).toBe([
      '2 comments on the mock "Inbox row" (mock m1). Revise it with koda_edit_mock, reply to each with koda_reply_mock_comment, and resolve the ones your change answers with koda_resolve_mock_comment.',
      '',
      '1. [c1] v3, whole mock: Overall good.',
      '2. [c2] v3, row-state "Needs you": Use the primary colour.',
    ].join('\n'));
  });

  it('says "1 comment" for one', () => {
    expect(composeSendText(mock, [comment('c1', 'Fine.')]).startsWith('1 comment on the mock "Inbox row"')).toBe(true);
  });

  it('keeps the newlines of a body', () => {
    expect(composeSendText(mock, [comment('c1', 'one\ntwo\n\nthree')]).endsWith('whole mock: one\ntwo\n\nthree')).toBe(true);
  });

  it('keeps a title with newlines on the first line', () => {
    const text = composeSendText({ id: 'm1', title: ' Inbox\n\n\trow ' }, [comment('c1', 'Fine.')]);

    expect(text.split('\n')[0]).toContain('on the mock "Inbox row" (mock m1).');
  });

  it('cuts a long title to 120 characters', () => {
    const text = composeSendText({ id: 'm1', title: 't'.repeat(300) }, [comment('c1', 'Fine.')]);

    expect(text).toContain(`"${'t'.repeat(120)}" (mock m1)`);
  });

  describe('with the largest input the limits allow', () => {
    const emoji = '\u{1F600}';
    const worst: SendComment[] = Array.from({ length: 50 }, (_, i) => ({
      id: `comment-${String(i).padStart(2, '0')}-${'i'.repeat(25)}`,
      version: 10000,
      anchor: { selector: emoji.repeat(250), text: '\u4E2D'.repeat(80), x: 1, y: 1, frameWidth: 10000 },
      body: emoji.repeat(4000),
    }));
    const compose = (): string => composeSendText({ id: 'm'.repeat(36), title: emoji.repeat(120) }, worst);

    it('stays within 30,000 bytes of UTF-8', () => {
      expect(Buffer.byteLength(compose(), 'utf8')).toBeLessThanOrEqual(30_000);
    });

    it('keeps every comment id and a label on its own line', () => {
      const lines = linesOf(compose());

      expect(lines).toHaveLength(50);
      lines.forEach((line, i) => {
        expect(line).toContain(`[${worst[i].id}] v10000, ${emoji}`);
      });
    });

    it('gives each body the cut marker alone when no share is left for it', () => {
      const text = compose();

      expect(linesOf(text).every((line) => line.endsWith(`: ${CUT}`))).toBe(true);
      expect(text).not.toMatch(/\p{Surrogate}/u);
    });
  });

  it('throws when there is no comment', () => {
    expect(() => composeSendText(mock, [])).toThrow(new Error('no comments'));
  });

  it('returns bodies whole when the text is exactly 30,000 bytes', () => {
    const overhead = Buffer.byteLength(composeSendText(mock, [comment('c1', '')]), 'utf8');
    const body = 'a'.repeat(30_000 - overhead);

    const text = composeSendText(mock, [comment('c1', body)]);

    expect(Buffer.byteLength(text, 'utf8')).toBe(30_000);
    expect(text.endsWith(body)).toBe(true);
  });

  it('cuts a body when the text would be one byte over', () => {
    const overhead = Buffer.byteLength(composeSendText(mock, [comment('c1', '')]), 'utf8');

    const text = composeSendText(mock, [comment('c1', 'a'.repeat(30_001 - overhead))]);

    expect(Buffer.byteLength(text, 'utf8')).toBe(30_000);
    expect(text.endsWith(`a${CUT}`)).toBe(true);
  });

  it('cuts 50 long bodies so the whole stays within 30,000 bytes', () => {
    const comments = Array.from({ length: 50 }, (_, i) => comment(`c${i + 1}`, 'a'.repeat(4000)));

    const text = composeSendText(mock, comments);

    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(30_000);
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(30_000 - 50);
    expect(linesOf(text)).toHaveLength(50);
    expect(linesOf(text).every((line) => line.endsWith(`a${CUT}`))).toBe(true);
  });

  it.each(['\u{1F600}', 'a\u{1F600}', 'aa\u{1F600}', 'aaa\u{1F600}', '\u4E2D'])(
    'cuts a body of repeated %j between code points',
    (unit) => {
      const comments = Array.from({ length: 50 }, (_, i) => comment(`c${i + 1}`, unit.repeat(1000)));

      const text = composeSendText(mock, comments);

      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(30_000);
      for (const line of linesOf(text)) {
        const kept = bodyOf(line).slice(0, -CUT.length);
        expect(line.endsWith(CUT)).toBe(true);
        expect(kept).not.toMatch(/\p{Surrogate}/u);
        expect(unit.repeat(1000).startsWith(kept)).toBe(true);
      }
    },
  );

  it('keeps a short body whole beside cut ones', () => {
    const comments = [comment('c1', 'short'), ...Array.from({ length: 9 }, (_, i) => comment(`c${i + 2}`, 'a'.repeat(4000)))];

    const lines = linesOf(composeSendText(mock, comments));

    expect(bodyOf(lines[0])).toBe('short');
    expect(lines[1].endsWith(CUT)).toBe(true);
  });

  it('does not mutate its input', () => {
    const comments = Object.freeze(Array.from({ length: 50 }, (_, i) => Object.freeze(comment(`c${i}`, 'a'.repeat(4000)))));

    composeSendText(Object.freeze({ ...mock }), comments as SendComment[]);

    expect(comments[0].body).toHaveLength(4000);
  });
});
