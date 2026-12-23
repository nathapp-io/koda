import { MOCK_LIMITS, applyMockEdits, checkMockHtml, cleanMockTitle, mockSlug, prunableVersions } from './mock-rules';

describe('MOCK_LIMITS', () => {
  it('holds the limits of a mock', () => {
    expect(MOCK_LIMITS).toEqual({
      maxBytes: 524_288,
      titleMax: 120,
      noteMax: 500,
      versionsKept: 50,
      activePerThread: 200,
      maxEdits: 50,
      editTextMax: 100_000, getPageChars: 5_000,
    });
  });
});

describe('mockSlug', () => {
  it('slugs a title', () => {
    expect(mockSlug('Inbox row')).toBe('inbox-row');
    expect(mockSlug('  Dispatch form, guided!  ')).toBe('dispatch-form-guided');
    expect(mockSlug('收件箱')).toBe('mock');
    expect(mockSlug('a'.repeat(200))).toHaveLength(60);
  });

  it('leaves no trailing dash when the cut falls on a separator', () => {
    expect(mockSlug(`${'a'.repeat(59)} b`)).toBe('a'.repeat(59));
  });
});

describe('checkMockHtml', () => {
  const doctype = '<!doctype html>';

  it('accepts a document and counts outside references', () => {
    const r = checkMockHtml('\uFEFF  <!DOCTYPE HTML><html><img src="https://x.test/a.png"><link href=\'http://x.test/a.css\'><style>@import url(https://x.test/b.css)</style></html>');
    expect(r).toEqual({ ok: true, bytes: expect.any(Number), outsideRefs: 3 });
  });

  it('refuses what is not a document', () => {
    expect(checkMockHtml('<div>hi</div>')).toEqual({ ok: false, reason: 'not_html' });
    expect(checkMockHtml(doctype + 'x'.repeat(524_288))).toEqual({ ok: false, reason: 'too_large' });
    expect(checkMockHtml(`${doctype}\uD800`)).toEqual({ ok: false, reason: 'not_text' });
  });

  it('accepts paired surrogates and refuses a lone low one', () => {
    expect(checkMockHtml(`${doctype}\u{1F600}`)).toMatchObject({ ok: true });
    expect(checkMockHtml(`${doctype}\uDC00`)).toEqual({ ok: false, reason: 'not_text' });
  });

  it('accepts exactly the size limit and refuses one byte more', () => {
    const atLimit = doctype + 'x'.repeat(MOCK_LIMITS.maxBytes - doctype.length);

    expect(checkMockHtml(atLimit)).toEqual({ ok: true, bytes: 524_288, outsideRefs: 0 });
    expect(checkMockHtml(`${atLimit}x`)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('measures the size in UTF-8 bytes, not characters', () => {
    const multiByte = doctype + '收'.repeat(Math.ceil(MOCK_LIMITS.maxBytes / 3));

    expect(checkMockHtml(multiByte)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('gives the same count on a second call', () => {
    const html = `${doctype}<img src=https://x.test/a.png>`;

    expect(checkMockHtml(html)).toEqual(checkMockHtml(html));
  });
});

describe('applyMockEdits', () => {
  it('applies edits in order, each against the result of the one before', () => {
    expect(applyMockEdits('<p>a</p><p>b</p>', [{ oldText: 'a', newText: 'c' }, { oldText: '<p>c</p>', newText: '' }]))
      .toEqual({ ok: true, html: '<p>b</p>' });
  });

  it('stores nothing when an edit does not apply', () => {
    expect(applyMockEdits('<p>a</p><p>a</p>', [{ oldText: '<p>a</p>', newText: 'x' }])).toEqual({ ok: false, index: 0, reason: 'not_unique' });
    expect(applyMockEdits('<p>a</p>', [{ oldText: 'a', newText: 'b' }, { oldText: 'zzz', newText: '' }])).toEqual({ ok: false, index: 1, reason: 'not_found' });
    expect(applyMockEdits('<p>a</p>', [{ oldText: '', newText: 'b' }])).toEqual({ ok: false, index: 0, reason: 'empty' });
  });

  it('refuses text whose occurrences overlap', () => {
    expect(applyMockEdits('aaa', [{ oldText: 'aa', newText: 'b' }])).toEqual({ ok: false, index: 0, reason: 'not_unique' });
  });

  it('takes both texts literally', () => {
    expect(applyMockEdits('<p>(a.*)</p>', [{ oldText: '(a.*)', newText: '$& $1 $$' }]))
      .toEqual({ ok: true, html: '<p>$& $1 $$</p>' });
  });
});

describe('cleanMockTitle', () => {
  it('trims a title', () => {
    expect(cleanMockTitle('  Checkout  ')).toEqual({ ok: true, title: 'Checkout' });
  });

  it('trims what is left once the invisible characters are gone', () => {
    expect(cleanMockTitle('\u200b Check\u202eout \u200b')).toEqual({ ok: true, title: 'Checkout' });
  });

  it('refuses an empty title, a long one, a line break and invisible characters alone', () => {
    for (const raw of ['', '   ', 'a'.repeat(121), 'a\nb', 'a\rb', 'a\u2028b', 'a\u2029b', '\u200b\u202e']) {
      expect(cleanMockTitle(raw)).toEqual({ ok: false });
    }
  });

  it('refuses a title of joiners and variation selectors alone, which shows as blank', () => {
    for (const raw of ['\u200c', '\u200d', '\ufe0e', '\ufe0f', '\u200c\u200d\ufe0e\ufe0f', '\u200d \u200d']) {
      expect(cleanMockTitle(raw)).toEqual({ ok: false });
    }
    expect(cleanMockTitle('a\u200db')).toEqual({ ok: true, title: 'a\u200db' });
  });

  it('accepts exactly 120 characters', () => {
    expect(cleanMockTitle('a'.repeat(120))).toEqual({ ok: true, title: 'a'.repeat(120) });
  });

  it('keeps markup as the text it is', () => {
    expect(cleanMockTitle('<img src=x onerror=1>')).toEqual({ ok: true, title: '<img src=x onerror=1>' });
  });
});

describe('prunableVersions with an approved version', () => {
  const unexpired = Array.from({ length: 51 }, (_, index) => ({ version: 51 - index }));
  const approved = 1;

  it('passes over the approved version', () => {
    expect(prunableVersions(unexpired, MOCK_LIMITS.versionsKept, new Set([approved]))).toEqual([{ version: 2 }]);
  });

  it('passes over the approved version and one with an open comment', () => {
    expect(prunableVersions(unexpired, MOCK_LIMITS.versionsKept, new Set([approved, 2]))).toEqual([{ version: 3 }]);
  });
});
