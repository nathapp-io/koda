import { buildThreadPrBody } from './thread-pr-body';

describe('buildThreadPrBody', () => {
  const input = { title: 'Fix the thing', publisherName: 'Alice', slug: 'web', threadId: 'T1', webPublicUrl: 'https://koda.example', linkKoda: true };

  // US-011 PUBLISH-ENH-1: the koda link is a per-project switch (`Project.threadPrKodaLink`), and `true` is the
  // behaviour every body had before the switch existed.
  it('AC-1 includes the public thread URL', () => {
    expect(buildThreadPrBody(input)).toContain('https://koda.example/web/threads/T1');
  });

  it('AC-2 omits URLs when webPublicUrl is null', () => {
    expect(buildThreadPrBody({ ...input, webPublicUrl: null })).not.toMatch(/https?:\/\//);
  });

  it('AC-3 includes the draft attribution line', () => {
    expect(buildThreadPrBody(input)).toContain('Opened as a draft by koda from a thread.');
  });

  it('AC-4 neutralizes title mentions', () => {
    expect(buildThreadPrBody({ ...input, title: 'fix @team bug' })).toContain('fix @\u200Bteam bug');
  });

  it('AC-5 neutralizes publisher mentions', () => {
    expect(buildThreadPrBody({ ...input, publisherName: '@alice' })).toContain('Published by @\u200Balice');
  });

  it('AC-6 neutralizes issue references in titles', () => {
    expect(buildThreadPrBody({ ...input, title: 'Fixes #12' })).toContain('Fixes #\u200B12');
  });

  it('AC-7 truncates only the title to keep the body within 4000 characters', () => {
    const body = buildThreadPrBody({ ...input, title: 'x'.repeat(5000) });
    expect(body.length).toBeLessThanOrEqual(4000);
    expect(body).toContain('https://koda.example/web/threads/T1');
    expect(body).toContain('Opened as a draft by koda from a thread.');
  });

  // US-011 AC-1: GitHub auto-closes an issue named by a bare URL after a closing keyword, so that URL is
  // wrapped in backticks and reads as text rather than a closing reference.
  it('US-011 AC-1: a URL after a closing keyword is wrapped in backticks', () => {
    const body = buildThreadPrBody({ ...input, title: 'Fixes https://github.com/o/r/issues/12' });
    expect(body).toContain('`https://github.com/o/r/issues/12`');
  });

  it('US-011 AC-2: a URL after a closing keyword and a colon is wrapped in backticks', () => {
    const body = buildThreadPrBody({ ...input, title: 'resolves: https://gitlab.example/g/p/-/issues/3' });
    expect(body).toContain('`https://gitlab.example/g/p/-/issues/3`');
  });

  it('US-011 AC-3: a URL that follows no closing keyword is left without backticks', () => {
    const body = buildThreadPrBody({ ...input, title: 'see https://example.com/doc' });
    expect(body).toContain('https://example.com/doc');
    expect(body).not.toContain('`https://example.com/doc`');
  });

  it('US-011: every closing keyword form wraps its URL, and punctuation after it stays outside', () => {
    for (const keyword of ['close', 'closes', 'closed', 'fix', 'fixed', 'resolve', 'resolved']) {
      expect(buildThreadPrBody({ ...input, title: `${keyword} https://github.com/o/r/issues/7` }))
        .toContain('`https://github.com/o/r/issues/7`');
    }
    expect(buildThreadPrBody({ ...input, title: 'Fixes https://github.com/o/r/issues/12.' }))
      .toContain('`https://github.com/o/r/issues/12`.');
  });

  it('US-011: a keyword inside a word wraps nothing', () => {
    const body = buildThreadPrBody({ ...input, title: 'prefix https://example.com/doc' });
    expect(body).toContain('https://example.com/doc');
    expect(body).not.toContain('`');
  });

  it('US-011 AC-4: linkKoda false renders no link to the koda thread', () => {
    const body = buildThreadPrBody({ ...input, linkKoda: false });
    expect(body).not.toContain('https://koda.example');
    expect(body).not.toContain('/web/threads/T1');
    expect(body).toContain('Opened as a draft by koda from a thread.');
  });

  it('US-011 AC-5: linkKoda true renders the koda thread link', () => {
    expect(buildThreadPrBody({ ...input, linkKoda: true })).toContain('https://koda.example/web/threads/T1');
  });

  it('US-011: a truncated title never leaves an unclosed backtick', () => {
    const body = buildThreadPrBody({ ...input, title: `Fixes https://github.com/o/r/issues/12 ${'x'.repeat(5000)}` });
    expect(body.length).toBeLessThanOrEqual(4000);
    expect((body.match(/`/g) ?? []).length % 2).toBe(0);
  });
});
