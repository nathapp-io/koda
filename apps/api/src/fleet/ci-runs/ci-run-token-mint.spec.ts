import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GithubRateLimitedException } from '../git-broker/github-rate-limit';
import type { GitTokenBroker } from '../git-broker/git-token.broker';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyDir = mkdtempSync(join(tmpdir(), 'gh-ci-mint-'));
const keyFile = join(keyDir, 'app.pem');
writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));

describe('GitHubAppClient CI run tokens', () => {
  const config = { githubAppId: '4242', githubAppPrivateKeyFile: keyFile, githubAppSlug: 'koda-fleet', httpTimeoutMs: 2000 };
  const request = vi.fn();
  const client = new GitHubAppClient(
    config as never, { githubApiUrl: 'https://api.github.com' } as never,
    { request } as unknown as FleetHttpClient, { mint: vi.fn() } as unknown as GitTokenBroker,
  );

  beforeEach(() => {
    request.mockReset();
    request.mockResolvedValue({ status: 201, body: { token: 'sentinel-minted-token', expires_at: '2026-10-06T02:00:00Z' } });
  });

  it('AC-1: mintCiReadToken asks GitHub for actions, checks, pull_requests and metadata read on the one repository', async () => {
    await expect(client.mintCiReadToken(7n, 'app'))
      .resolves.toEqual({ token: 'sentinel-minted-token', expiresAt: new Date('2026-10-06T02:00:00Z') });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe('POST');
    expect(request.mock.calls[0][1]).toBe('https://api.github.com/app/installations/7/access_tokens');
    expect(request.mock.calls[0][3]).toEqual({
      repositories: ['app'],
      permissions: { actions: 'read', checks: 'read', pull_requests: 'read', metadata: 'read' },
    });
  });

  it('AC-2: mintCiRerunToken asks GitHub for actions write and metadata read on the one repository', async () => {
    await expect(client.mintCiRerunToken(7n, 'app'))
      .resolves.toEqual({ token: 'sentinel-minted-token', expiresAt: new Date('2026-10-06T02:00:00Z') });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe('POST');
    expect(request.mock.calls[0][1]).toBe('https://api.github.com/app/installations/7/access_tokens');
    expect(request.mock.calls[0][3]).toEqual({
      repositories: ['app'],
      permissions: { actions: 'write', metadata: 'read' },
    });
  });

  it('AC-3: mintCiRerunToken rejects with app_permissions_insufficient when GitHub answers 422', async () => {
    request.mockResolvedValue({ status: 422, body: { message: 'sentinel-minted-token is not allowed' } });

    const failure = await client.mintCiRerunToken(7n, 'app').catch((error: unknown) => error);
    expect(failure).toMatchObject({ reason: 'app_permissions_insufficient' });
    expect(String((failure as Error).message)).not.toContain('sentinel-minted-token');
  });

  it('a rate limit at the mint is not a missing permission', async () => {
    request.mockResolvedValue({ status: 403, body: { message: 'API rate limit exceeded for installation ID 7.' } });
    await expect(client.mintCiRerunToken(7n, 'app')).rejects.toBeInstanceOf(GithubRateLimitedException);

    request.mockResolvedValue({ status: 403, body: { message: 'Resource not accessible by integration' } });
    await expect(client.mintCiRerunToken(7n, 'app')).rejects.toMatchObject({ reason: 'app_permissions_insufficient' });
  });

  it('a rate limit on reading pull requests is told apart from another provider error', async () => {
    request.mockResolvedValue({ status: 403, body: { message: 'API rate limit exceeded for installation ID 7.' } });
    await expect(client.getPullRequest('t', 'acme', 'app', 12)).rejects.toBeInstanceOf(GithubRateLimitedException);
    await expect(client.listOpenPullRequests('t', 'acme', 'app')).rejects.toBeInstanceOf(GithubRateLimitedException);

    request.mockResolvedValue({ status: 500, body: { message: 'boom' } });
    await expect(client.getPullRequest('t', 'acme', 'app', 12)).rejects.not.toBeInstanceOf(GithubRateLimitedException);
  });
});
