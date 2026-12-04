import { buildThreadPrBody } from './thread-pr-body';

describe('buildThreadPrBody', () => {
  const input = { title: 'Fix the thing', publisherName: 'Alice', slug: 'web', threadId: 'T1', webPublicUrl: 'https://koda.example' };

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
});
