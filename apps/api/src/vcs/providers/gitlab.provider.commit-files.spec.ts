import { afterEach, describe, expect, it, vi } from 'vitest';
/**
 * #535 SEC-1 follow-up: GitLab's repository-files API returns a whole file base64-encoded inside JSON, so one
 * very large file in a commit can pass the default HTTP client's body cap. That file is skipped (as GitHub's
 * contents API skips files over 1 MB); the rest of the commit is still fetched and indexed.
 */
import { createDefaultHttpClient, createVcsProvider } from '../factory';

function fileResponse(text: string): Response {
  const body = JSON.stringify({ content: Buffer.from(text).toString('base64'), encoding: 'base64' });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GitLabProvider.fetchCommitFiles with a capped body', () => {
  it('skips a file whose response passes the cap and keeps the others', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(fileResponse('x'.repeat(4096)))
      .mockResolvedValueOnce(fileResponse('export const a = 1;\n')));
    const provider = createVcsProvider('gitlab', {
      provider: 'gitlab',
      token: 't',
      repoUrl: 'https://gitlab.com/g/r',
      httpClient: createDefaultHttpClient({ maxBodyBytes: 1024 }),
    });

    const files = await provider.fetchCommitFiles('repo-1', 'abc123', ['dist/bundle.js', 'src/a.ts']);

    expect(files).toEqual([{ path: 'src/a.ts', content: 'export const a = 1;\n' }]);
  });

  it('still fails the fetch on any other error', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{}', { status: 500 })));
    const provider = createVcsProvider('gitlab', {
      provider: 'gitlab',
      token: 't',
      repoUrl: 'https://gitlab.com/g/r',
      httpClient: createDefaultHttpClient({ maxBodyBytes: 1024 }),
    });

    await expect(provider.fetchCommitFiles('repo-1', 'abc123', ['src/a.ts'])).rejects.toThrow('HTTP 500');
  });
});
