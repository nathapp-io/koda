import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FleetHttpClient } from './fleet-http-client';
import { GitHubAppClient } from './github-app-client';
import { FakeForge, startFakeForge } from '../../../test/helpers/fake-forge';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyDir = mkdtempSync(join(tmpdir(), 'gh-issue-read-'));
const keyFile = join(keyDir, 'app.pem');
writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));

const ISSUE_READ_GRANT = {
  issues: 'read',
  contents: 'read',
  pull_requests: 'read',
  metadata: 'read',
};

describe('GitHubAppClient.mintIssueReadToken (repo issue import, US-003)', () => {
  let forge: FakeForge;
  let client: GitHubAppClient;
  const fleetCfg = { githubAppId: '4242', githubAppPrivateKeyFile: keyFile, githubAppSlug: 'koda-fleet', httpTimeoutMs: 2000 };
  const MINT = 'POST /app/installations/7/access_tokens';
  const minted = { status: 201, body: { token: 'ghs_issue_read', expires_at: '2027-01-11T10:00:00Z' } };

  beforeAll(async () => {
    forge = await startFakeForge();
    client = new GitHubAppClient(
      fleetCfg as never,
      { githubApiUrl: forge.url } as never,
      new FleetHttpClient(fleetCfg as never),
      {} as never,
    );
  });
  afterAll(() => forge.close());
  beforeEach(() => {
    forge.routes.clear();
    forge.requests.length = 0;
  });

  it('AC-1: posts to <api>/app/installations/7/access_tokens', async () => {
    forge.routes.set(MINT, () => minted);

    await client.mintIssueReadToken(BigInt(7), 'app');

    expect(forge.requests.map((request) => `${request.method} ${request.path}`)).toEqual([MINT]);
  });

  it('AC-2: posts the issue-read grant for the one named repository', async () => {
    forge.routes.set(MINT, () => minted);

    await expect(client.mintIssueReadToken(BigInt(7), 'app')).resolves.toEqual({
      token: 'ghs_issue_read',
      expiresAt: new Date('2027-01-11T10:00:00Z'),
    });
    expect(forge.requests[0].body).toEqual({ repositories: ['app'], permissions: ISSUE_READ_GRANT });
  });

  it('AC-3: maps a 422 or 403 answer to app_permissions_insufficient', async () => {
    for (const status of [422, 403]) {
      forge.routes.set(MINT, () => ({ status, body: { message: 'provider-internal-detail' } }));

      await expect(client.mintIssueReadToken(BigInt(7), 'app')).rejects.toMatchObject({
        reason: 'app_permissions_insufficient',
      });
    }
    // A 404 is the installation being gone, not its grant being short.
    forge.routes.set(MINT, () => ({ status: 404, body: {} }));
    await expect(client.mintIssueReadToken(BigInt(7), 'app')).rejects.toMatchObject({ reason: 'app_not_installed' });
  });

  it('guard (not an AC): the write grant is untouched', async () => {
    forge.routes.set(MINT, () => minted);

    await client.mintInstallationToken(BigInt(7), 'app');

    const grant = (forge.requests[0].body as { permissions: Record<string, string> }).permissions;
    expect(grant).toMatchObject({ contents: 'write', pull_requests: 'write', metadata: 'read' });
    expect(grant).not.toHaveProperty('issues');
  });
});
