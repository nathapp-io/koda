import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GitHubAppClient } from '../git-broker/github-app-client';
import type { GitTokenBroker } from '../git-broker/git-token.broker';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyDir = mkdtempSync(join(tmpdir(), 'gh-mint-'));
const keyFile = join(keyDir, 'app.pem');
writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));

describe('GitHubAppClient.mintCiSecretToken', () => {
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

  it.each(['secrets', 'environments'] as const)('asks for %s write and metadata read only, on one repo', async (permission) => {
    await expect(client.mintCiSecretToken(7n, 'app', permission))
      .resolves.toEqual({ token: 'sentinel-minted-token', expiresAt: new Date('2026-10-06T02:00:00Z') });

    expect(request.mock.calls[0][3]).toEqual({ repositories: ['app'], permissions: { [permission]: 'write', metadata: 'read' } });
    expect(request.mock.calls[0][4]).toBeUndefined();
  });

  it('passes a timeout on to the request', async () => {
    await client.mintCiSecretToken(7n, 'app', 'secrets', { timeoutMs: 123 });

    expect(request.mock.calls[0][4]).toEqual({ timeoutMs: 123 });
  });
});
