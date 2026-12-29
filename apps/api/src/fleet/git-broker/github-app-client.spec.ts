import { createVerify, generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { GitHubAppClient } from './github-app-client';
import { FleetHttpClient } from './fleet-http-client';
import { RepoCheckException } from './repo-check.exception';
import { GitTokenBroker } from './git-token.broker';
import type { FleetRepoRef } from '../jobs/domain/fleet-job.domain';
import { FakeForge, startFakeForge } from '../../../test/helpers/fake-forge';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyDir = mkdtempSync(join(tmpdir(), 'gh-app-'));
const keyFile = join(keyDir, 'app.pem');
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));
writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));

const b64json = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

describe('GitHubAppClient', () => {
  let forge: FakeForge;
  let client: GitHubAppClient;
  const fleetCfg = { githubAppId: '4242', githubAppPrivateKeyFile: keyFile, githubAppSlug: 'koda-fleet', httpTimeoutMs: 2000 };

  beforeAll(async () => {
    forge = await startFakeForge();
    client = new GitHubAppClient(fleetCfg as never, { githubApiUrl: forge.url } as never, new FleetHttpClient(fleetCfg as never), { mint: vi.fn() } as unknown as GitTokenBroker);
  });
  afterAll(() => forge.close());
  beforeEach(() => {
    forge.routes.clear();
    forge.requests.length = 0;
  });

  it('signs an RS256 App JWT with iss = app id and a <= 10 min lifetime', () => {
    const jwt = client.createAppJwt(new Date('2026-09-30T00:00:00Z'));
    const [h, p, s] = jwt.split('.');
    expect(b64json(h)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const payload = b64json(p);
    expect(payload.iss).toBe('4242');
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
    expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('returns the canonical repo and installation id, minting a repo-scoped token', async () => {
    forge.routes.set('GET /repos/Acme/App/installation', () => ({ status: 200, body: { id: 77 } }));
    forge.routes.set('POST /app/installations/77/access_tokens', () => ({ status: 201, body: { token: 'ghs_x', expires_at: '2026-09-30T01:00:00Z' } }));
    forge.routes.set('GET /repos/Acme/App', () => ({ status: 200, body: { name: 'app', owner: { login: 'acme' }, default_branch: 'trunk' } }));

    await expect(client.verifyRepo('Acme', 'App')).resolves.toEqual({ owner: 'acme', name: 'app', defaultBranch: 'trunk', installationId: BigInt(77) });
    const mint = forge.requests.find((r) => r.path === '/app/installations/77/access_tokens');
    expect(mint?.body).toEqual({ repositories: ['App'], permissions: { contents: 'write', pull_requests: 'write', metadata: 'read', checks: 'read', statuses: 'read', actions: 'read' } });
    expect(forge.requests.find((r) => r.path === '/repos/Acme/App')?.headers.authorization).toBe('Bearer ghs_x');
  });

  it('checks access through the persisted installation id without rediscovering the current installation', async () => {
    forge.routes.set('POST /app/installations/77/access_tokens', () => ({ status: 201, body: { token: 'ghs_old', expires_at: '2026-09-30T01:00:00Z' } }));
    forge.routes.set('GET /repos/Acme/App', () => ({ status: 200, body: { name: 'app', owner: { login: 'acme' }, default_branch: 'trunk' } }));

    await expect(client.verifyRepo('Acme', 'App', BigInt(77))).resolves.toMatchObject({ installationId: BigInt(77) });
    expect(forge.requests.some((r) => r.path === '/repos/Acme/App/installation')).toBe(false);
    expect(forge.requests.find((r) => r.path === '/app/installations/77/access_tokens')).toBeDefined();
    expect(forge.requests.find((r) => r.path === '/repos/Acme/App')?.headers.authorization).toBe('Bearer ghs_old');
  });

  it('reports an unreachable persisted installation when its token endpoint returns 404', async () => {
    forge.routes.set('POST /app/installations/77/access_tokens', () => ({ status: 404, body: {} }));
    await expect(client.verifyRepo('Acme', 'App', BigInt(77))).rejects.toMatchObject({ reason: 'app_not_installed' });
  });

  it.each([
    ['GET /repos/o/r/installation', 404, 'app_not_installed'],
    ['GET /repos/o/r/installation', 500, 'provider_error'],
  ])('maps %s -> %s to %s', async (route, status, reason) => {
    forge.routes.set(route, () => ({ status, body: { message: 'secret provider detail' } }));
    await expect(client.verifyRepo('o', 'r')).rejects.toMatchObject({ reason: reason });
  });

  it('maps a refused permission set to app_permissions_insufficient', async () => {
    forge.routes.set('GET /repos/o/r/installation', () => ({ status: 200, body: { id: 1 } }));
    forge.routes.set('POST /app/installations/1/access_tokens', () => ({ status: 422, body: {} }));
    await expect(client.verifyRepo('o', 'r')).rejects.toMatchObject({ reason: 'app_permissions_insufficient' });
  });

  it('mints a repo-scoped installation token with its expiry', async () => {
    forge.routes.set('POST /app/installations/77/access_tokens', (req) => {
      expect(req.body).toEqual({ repositories: ['app'], permissions: { contents: 'write', pull_requests: 'write', metadata: 'read', checks: 'read', statuses: 'read', actions: 'read' } });
      return { status: 201, body: { token: 'ghs_x', expires_at: '2026-10-01T01:00:00Z' } };
    });
    await expect(client.mintInstallationToken(BigInt(77), 'app')).resolves.toEqual({ token: 'ghs_x', expiresAt: new Date('2026-10-01T01:00:00Z') });
    forge.routes.set('POST /app/installations/78/access_tokens', () => ({ status: 404, body: {} }));
    await expect(client.mintInstallationToken(BigInt(78), 'app')).rejects.toMatchObject({ reason: 'app_not_installed' });
  });

  describe('mintReadOnlyToken (fleet S5b US-001 AC5-AC6)', () => {
    const MINT = 'POST /app/installations/42/access_tokens';

    it('US-001 AC5: posts a contents/metadata read body and resolves the minted token', async () => {
      forge.routes.set(MINT, (req) => {
        expect(req.body).toEqual({ repositories: ['sandbox'], permissions: { contents: 'read', metadata: 'read' } });
        return { status: 201, body: { token: 'ghs_ro', expires_at: '2026-10-01T01:00:00Z' } };
      });
      await expect(client.mintReadOnlyToken(BigInt(42), 'sandbox')).resolves.toEqual({ token: 'ghs_ro', expiresAt: new Date('2026-10-01T01:00:00Z') });
      expect(forge.requests.at(-1)?.path).toBe('/app/installations/42/access_tokens');
    });

    const failures: Array<[number, Record<string, unknown>, string]> = [
      [404, {}, 'app_not_installed'],
      [403, {}, 'app_permissions_insufficient'],
      [422, {}, 'app_permissions_insufficient'],
      [500, {}, 'provider_error'],
      [201, { expires_at: '2026-10-01T01:00:00Z' }, 'provider_error'],
      [201, { token: 'ghs_ro' }, 'provider_error'],
      [201, { token: 'ghs_ro', expires_at: 'soon' }, 'provider_error'],
    ];

    it.each(failures)('US-001 AC6: maps a %s answer with %j to %s', async (status, body, reason) => {
      forge.routes.set(MINT, () => ({ status, body }));
      await expect(client.mintReadOnlyToken(BigInt(42), 'sandbox')).rejects.toMatchObject({ reason });
    });
  });

  describe('mintPushToken (missions)', () => {
    it('asks for exactly contents write and metadata read', async () => {
      forge.routes.set('POST /app/installations/42/access_tokens', (req) => {
        expect(req.body).toEqual({ repositories: ['sandbox'], permissions: { contents: 'write', metadata: 'read' } });
        return { status: 201, body: { token: 'push-value', expires_at: '2026-10-01T01:00:00Z' } };
      });
      await expect(client.mintPushToken(BigInt(42), 'sandbox')).resolves.toEqual({ token: 'push-value', expiresAt: new Date('2026-10-01T01:00:00Z') });
      expect(forge.requests.at(-1)?.path).toBe('/app/installations/42/access_tokens');
    });
  });

  describe('mintMergeToken (missions)', () => {
    it('asks for contents write, pull_requests write and metadata read, so that it can merge a pull request', async () => {
      forge.routes.set('POST /app/installations/42/access_tokens', (req) => {
        expect(req.body).toEqual({
          repositories: ['sandbox'], permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        });
        return { status: 201, body: { token: 'merge-value', expires_at: '2026-10-01T01:00:00Z' } };
      });
      await expect(client.mintMergeToken(BigInt(42), 'sandbox')).resolves.toEqual({ token: 'merge-value', expiresAt: new Date('2026-10-01T01:00:00Z') });
      expect(forge.requests.at(-1)?.path).toBe('/app/installations/42/access_tokens');
    });
  });

  describe('mintThreadReadToken / getReviewThread (US-007)', () => {
    const MINT = 'POST /app/installations/42/access_tokens';

    it('US-007 AC-1: mints a contents/pull_requests/metadata read token for the repository', async () => {
      forge.routes.set(MINT, (req) => {
        expect(req.body).toEqual({ repositories: ['app'], permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' } });
        return { status: 201, body: { token: 'ghs_thread', expires_at: '2026-10-01T01:00:00Z' } };
      });
      await expect(client.mintThreadReadToken(BigInt(42), 'app')).resolves.toEqual({ token: 'ghs_thread', expiresAt: new Date('2026-10-01T01:00:00Z') });
    });

    const threadBody = (authors: unknown[], overrides: Record<string, unknown> = {}) => ({
      data: { node: {
        pullRequest: { number: 7, repository: { name: 'app', owner: { login: 'acme' } }, ...overrides },
        comments: { nodes: authors.map((author) => ({ author })) },
      } },
    });

    it("US-007 AC-2: posts one GraphQL query carrying the variables and the bearer token", async () => {
      forge.routes.set('POST /graphql', () => ({ status: 200, body: threadBody([{ login: 'alice' }]) }));
      await client.getReviewThread('tok', 'PRRT_1');
      const posts = forge.requests.filter((r) => r.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ path: '/graphql', headers: { authorization: 'Bearer tok' } });
      expect(posts[0]?.body).toMatchObject({ variables: { id: 'PRRT_1' } });
      expect(JSON.stringify(posts[0]?.body)).toContain('PullRequestReviewThread');
    });

    it('US-007 AC-3: maps a GHE /api/v3 base onto the same host\'s /api/graphql', async () => {
      const request = vi.fn().mockResolvedValue({ status: 200, body: { data: { node: null } } });
      const ghe = new GitHubAppClient(fleetCfg as never, { githubApiUrl: 'https://ghe.example/api/v3' } as never, { request } as unknown as FleetHttpClient, { mint: vi.fn() } as unknown as GitTokenBroker);
      await expect(ghe.getReviewThread('tok', 'PRRT_1')).resolves.toBeNull();
      expect(request).toHaveBeenCalledExactlyOnceWith('POST', 'https://ghe.example/api/graphql', expect.anything(), expect.anything());
    });

    it('US-007 AC-4: maps the PR, repository and deduplicated non-null comment authors', async () => {
      forge.routes.set('POST /graphql', () => ({ status: 200, body: threadBody([{ login: 'alice' }, null, { login: 'alice' }]) }));
      await expect(client.getReviewThread('tok', 'PRRT_1')).resolves.toEqual({ repoOwner: 'acme', repoName: 'app', prNumber: 7, authors: ['alice'] });
    });

    it('US-007 AC-5: answers null for a null node', async () => {
      forge.routes.set('POST /graphql', () => ({ status: 200, body: { data: { node: null } } }));
      await expect(client.getReviewThread('tok', 'PRRT_1')).resolves.toBeNull();
    });

    it('US-007 AC-6: answers null for an errors payload with no data', async () => {
      forge.routes.set('POST /graphql', () => ({ status: 200, body: { errors: [{ message: 'Could not resolve to a node' }] } }));
      await expect(client.getReviewThread('tok', 'PRRT_1')).resolves.toBeNull();
    });

    it('US-007 AC-7: rejects a non-200 answer with provider_error', async () => {
      forge.routes.set('POST /graphql', () => ({ status: 502, body: { message: 'secret upstream detail' } }));
      await expect(client.getReviewThread('tok', 'PRRT_1')).rejects.toMatchObject({ reason: 'provider_error' });
    });
  });

  it('reports github_app_not_configured when the key file is unset', async () => {
    const bare = new GitHubAppClient({ ...fleetCfg, githubAppPrivateKeyFile: undefined } as never, { githubApiUrl: forge.url } as never, new FleetHttpClient(fleetCfg as never), { mint: vi.fn() } as unknown as GitTokenBroker);
    await expect(bare.verifyRepo('o', 'r')).rejects.toMatchObject({ reason: 'github_app_not_configured' });
  });

  it('reports github_app_key_unreadable when the key file cannot be read', async () => {
    const broken = new GitHubAppClient({ ...fleetCfg, githubAppPrivateKeyFile: join(tmpdir(), 'koda-gh-app-missing', 'app.pem') } as never, { githubApiUrl: forge.url } as never, new FleetHttpClient(fleetCfg as never), { mint: vi.fn() } as unknown as GitTokenBroker);
    await expect(broken.verifyRepo('o', 'r')).rejects.toMatchObject({ reason: 'github_app_key_unreadable' });
  });

  describe('getRepoRole (US-003)', () => {
    const path = '/repos/acme/api/collaborators/alice/permission';

    it('AC-1: sends the permission GET with the supplied token', async () => {
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: { role_name: 'maintain' } }));
      await client.getRepoRole('ghs_role', 'acme', 'api', 'alice');
      expect(forge.requests[0]).toMatchObject({ method: 'GET', path, headers: { authorization: 'Bearer ghs_role' } });
    });

    it("AC-2: returns a recognized role_name", async () => {
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: { role_name: 'maintain' } }));
      await expect(client.getRepoRole('t', 'acme', 'api', 'alice')).resolves.toBe('maintain');
    });

    it("AC-3: maps permission when role_name is absent", async () => {
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: { permission: 'write' } }));
      await expect(client.getRepoRole('t', 'acme', 'api', 'alice')).resolves.toBe('write');
    });

    it("AC-4: falls back to permission for an unrecognized role_name", async () => {
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: { role_name: 'custom-role', permission: 'read' } }));
      await expect(client.getRepoRole('t', 'acme', 'api', 'alice')).resolves.toBe('read');
    });

    it('AC-5: returns none for 404', async () => {
      forge.routes.set(`GET ${path}`, () => ({ status: 404, body: {} }));
      await expect(client.getRepoRole('t', 'acme', 'api', 'alice')).resolves.toBe('none');
    });

    it.each([
      ['AC-6', 500],
      ['AC-7', 403],
    ])('%s: throws provider_error for status %s', async (_criterion, status) => {
      forge.routes.set(`GET ${path}`, () => ({ status, body: {} }));
      await expect(client.getRepoRole('t', 'acme', 'api', 'alice')).rejects.toMatchObject({ reason: 'provider_error' });
    });

    it('AC-8: URL-encodes the login', async () => {
      forge.routes.set('GET /repos/acme/api/collaborators/a%2Fb/permission', () => ({ status: 200, body: { permission: 'read' } }));
      await expect(client.getRepoRole('t', 'acme', 'api', 'a/b')).resolves.toBe('read');
      expect(forge.requests[0].path).toBe('/repos/acme/api/collaborators/a%2Fb/permission');
    });
  });

  describe('getPullRequest (C9 §3.4)', () => {
    const PR = 'GET /repos/acme/app/pulls/9';

    it('maps a merged PR and sends the given token', async () => {
      forge.routes.set(PR, () => ({
        status: 200,
        body: {
          state: 'closed', draft: false, merged: true, merged_at: '2026-10-06T01:02:03Z', merged_by: { login: 'dev' },
          merge_commit_sha: 'abc123', html_url: 'https://github.com/acme/app/pull/9', title: 'Fix it', user: { login: 'alice' },
        },
      }));
      await expect(client.getPullRequest('ghs_tok', 'acme', 'app', 9)).resolves.toEqual({
        number: 9, state: 'closed', draft: false, merged: true, mergedAt: new Date('2026-10-06T01:02:03Z'), mergedBy: 'dev',
        mergeSha: 'abc123', url: 'https://github.com/acme/app/pull/9', title: 'Fix it', author: 'alice',
      });
      expect(forge.requests[0].headers.authorization).toBe('Bearer ghs_tok');
    });

    it('maps an open draft PR', async () => {
      forge.routes.set(PR, () => ({ status: 200, body: { state: 'open', draft: true, merged: false, merged_at: null, merged_by: null, html_url: 'u', title: 't' } }));
      await expect(client.getPullRequest('t', 'acme', 'app', 9)).resolves.toEqual(expect.objectContaining({ state: 'open', draft: true, merged: false, mergedBy: null, mergeSha: null }));
    });

    it('returns null for 404', async () => {
      await expect(client.getPullRequest('t', 'acme', 'app', 9)).resolves.toBeNull();
    });

    it.each([
      [{ status: 500, body: {} }],
      [{ status: 200, body: { draft: false } }],
    ])('throws provider_error for %j', async (reply) => {
      forge.routes.set(PR, () => reply);
      await expect(client.getPullRequest('t', 'acme', 'app', 9)).rejects.toMatchObject({ reason: 'provider_error' });
    });
  });

  describe('listOpenPullRequests (US-004)', () => {
    const path = '/repos/o/n/pulls';
    const pr = { number: 7, draft: false, updated_at: '2026-11-02T00:00:00Z', head: { sha: 'aaa', repo: { full_name: 'o/n' } } };

    it('AC-1/2: requests one open-PR page with the bearer token', async () => {
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: [] }));
      await client.listOpenPullRequests('tok', 'o', 'n');
      expect(forge.requests[0]).toMatchObject({ method: 'GET', path, query: 'state=open&per_page=100', headers: { authorization: 'Bearer tok' } });
    });

    it('AC-3/4: maps PR fields and a missing head repository', async () => {
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: [pr, { ...pr, number: 8, head: { sha: 'bbb', repo: null } }] }));
      await expect(client.listOpenPullRequests('tok', 'o', 'n')).resolves.toEqual([
        { number: 7, headSha: 'aaa', draft: false, headRepoFullName: 'o/n', updatedAt: new Date('2026-11-02T00:00:00Z') },
        { number: 8, headSha: 'bbb', draft: false, headRepoFullName: null, updatedAt: new Date('2026-11-02T00:00:00Z') },
      ]);
    });

    it('AC-5/6/7: rejects provider errors and malformed response shapes', async () => {
      forge.routes.set(`GET ${path}`, () => ({ status: 500, body: {} }));
      await expect(client.listOpenPullRequests('tok', 'o', 'n')).rejects.toMatchObject({ reason: 'provider_error' });
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: {} }));
      await expect(client.listOpenPullRequests('tok', 'o', 'n')).rejects.toMatchObject({ reason: 'provider_error' });
      const malformed = [
        { ...pr, number: '7' },
        { ...pr, head: { repo: { full_name: 'o/n' } } },
        { ...pr, draft: 'false' },
        { ...pr, updated_at: 7 },
      ];
      for (const item of malformed) {
        forge.routes.set(`GET ${path}`, () => ({ status: 200, body: [item] }));
        await expect(client.listOpenPullRequests('tok', 'o', 'n')).rejects.toMatchObject({ reason: 'provider_error' });
      }
    });

    it('AC-8: warns on a full page but not a shorter page', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn');
      warn.mockClear();
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: Array.from({ length: 99 }, (_, i) => ({ ...pr, number: i + 1 })) }));
      await client.listOpenPullRequests('tok', 'o', 'n');
      expect(warn).not.toHaveBeenCalled();
      forge.routes.set(`GET ${path}`, () => ({ status: 200, body: Array.from({ length: 100 }, (_, i) => ({ ...pr, number: i + 1 })) }));
      await client.listOpenPullRequests('tok', 'o', 'n');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('o/n'));
      warn.mockRestore();
    });
  });

  it('AC-9: fake forge retains path-only routing and exposes the raw query', async () => {
    forge.routes.set('POST /probe', (req) => {
      if (req.query === 'x=1') expect(req).toMatchObject({ method: 'POST', path: '/probe', query: 'x=1', headers: { authorization: 'Bearer tok' }, body: { value: 7 } });
      return { status: 200, body: {} };
    });
    await fetch(`${forge.url}/probe?x=1`, { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify({ value: 7 }) });
    expect(forge.requests[0]).toMatchObject({ method: 'POST', path: '/probe', query: 'x=1', headers: { authorization: 'Bearer tok' }, body: { value: 7 } });
    await fetch(`${forge.url}/probe`, { method: 'POST' });
    expect(forge.requests[1].query).toBe('');
  });

  describe('createBranch (US-005)', () => {
    const refsPath = '/repos/o/r/git/refs';

    it('AC-1: creates a branch with the requested ref and sha', async () => {
      forge.routes.set(`POST ${refsPath}`, () => ({ status: 201, body: {} }));
      await expect(client.createBranch('tok', 'o', 'r', 'feat/b', 'sha1')).resolves.toEqual({ kind: 'created' });
      expect(forge.requests[0]).toMatchObject({ method: 'POST', path: refsPath, headers: { authorization: 'Bearer tok' }, body: { ref: 'refs/heads/feat/b', sha: 'sha1' } });
    });

    it('AC-2: probes the head after a conflict and returns the observed sha', async () => {
      forge.routes.set(`POST ${refsPath}`, () => ({ status: 422, body: {} }));
      forge.routes.set('GET /repos/o/r/git/ref/heads/feat/b', () => ({ status: 200, body: { object: { sha: 'observed' } } }));
      await expect(client.createBranch('tok', 'o', 'r', 'feat/b', 'sha1')).resolves.toEqual({ kind: 'exists', sha: 'observed' });
      expect(forge.requests.map((request) => request.path)).toEqual([refsPath, '/repos/o/r/git/ref/heads/feat/b']);
    });

    it.each([[403, 'app_permissions_insufficient'], [404, 'repo_not_found'], [500, 'provider_error']] as const)(
      'AC status mapping: maps HTTP %s to %s', async (status, reason) => {
        forge.routes.set(`POST ${refsPath}`, () => ({ status, body: {} }));
        const error = await client.createBranch('tok', 'o', 'r', 'feat/b', 'sha1').catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(RepoCheckException);
        expect(error).toMatchObject({ reason });
      },
    );

    it('AC-7: treats a missing ref after 422 as refused', async () => {
      forge.routes.set(`POST ${refsPath}`, () => ({ status: 422, body: {} }));
      await expect(client.createBranch('tok', 'o', 'r', 'feat/b', 'sha1')).resolves.toEqual({ kind: 'refused' });
    });
  });

  describe('putFile (US-004)', () => {
    const route = 'PUT /repos/o/r/contents/.nax/features/a/spec.md';
    const content = Buffer.from('spec contents');
    const input = { branch: 'feat/a', content, blobSha: 'b1', message: 'm' };

    it('AC-2/11: sends one encoded-path PUT with the replacement body', async () => {
      forge.routes.set(route, () => ({ status: 201, body: { commit: { sha: 'commit-1' } } }));
      await client.putFile('tok', 'o', 'r', '.nax/features/a/spec.md', input);
      expect(forge.requests).toHaveLength(1);
      expect(forge.requests[0]).toMatchObject({ method: 'PUT', path: '/repos/o/r/contents/.nax/features/a/spec.md', headers: { authorization: 'Bearer tok' }, body: { message: 'm', branch: 'feat/a', sha: 'b1', content: content.toString('base64') } });
      forge.routes.set('PUT /repos/o/r/contents/a%20b/spec.md', () => ({ status: 201, body: { commit: { sha: 'c' } } }));
      await client.putFile('tok', 'o', 'r', 'a b/spec.md', input);
      expect(forge.requests.at(-1)?.path).toBe('/repos/o/r/contents/a%20b/spec.md');
    });

    it.each([200, 201])('AC-3/4: maps successful status %s to committed sha', async (status) => {
      forge.routes.set(route, () => ({ status, body: { commit: { sha: 'commit-1' } } }));
      await expect(client.putFile('tok', 'o', 'r', '.nax/features/a/spec.md', input)).resolves.toEqual({ kind: 'committed', commitSha: 'commit-1' });
    });
    it('AC-5: maps 409 to conflict', async () => {
      forge.routes.set(route, () => ({ status: 409, body: {} }));
      await expect(client.putFile('tok', 'o', 'r', '.nax/features/a/spec.md', input)).resolves.toEqual({ kind: 'conflict' });
    });
    it.each([[404, 'repo_not_found'], [403, 'app_permissions_insufficient'], [500, 'provider_error']] as const)('AC status mapping %s', async (status, reason) => {
      forge.routes.set(route, () => ({ status, body: {} }));
      await expect(client.putFile('tok', 'o', 'r', '.nax/features/a/spec.md', input)).rejects.toMatchObject({ reason });
    });
    it('AC-8: maps 422 to refused', async () => {
      forge.routes.set(route, () => ({ status: 422, body: {} }));
      await expect(client.putFile('tok', 'o', 'r', '.nax/features/a/spec.md', input)).resolves.toEqual({ kind: 'refused' });
    });
    it('AC-10: rejects malformed successful payloads', async () => {
      forge.routes.set(route, () => ({ status: 200, body: { commit: { sha: 7 } } }));
      await expect(client.putFile('tok', 'o', 'r', '.nax/features/a/spec.md', input)).rejects.toMatchObject({ reason: 'provider_error' });
    });
    it('AC-1 (missions US-003): without blobSha the request body has no sha key, which creates the file', async () => {
      forge.routes.set(route, () => ({ status: 201, body: { commit: { sha: 'commit-1' } } }));
      const created = { branch: 'feat/a', content, message: 'm' };
      await expect(client.putFile('tok', 'o', 'r', '.nax/features/a/spec.md', created)).resolves.toEqual({ kind: 'committed', commitSha: 'commit-1' });
      const body = forge.requests.at(-1)?.body as Record<string, unknown>;
      expect(body).not.toHaveProperty('sha');
      expect(body).toEqual({ message: 'm', branch: 'feat/a', content: content.toString('base64') });
    });
  });

  describe('.nax reads (fleet S3 §4.1)', () => {
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

    it('reads the branch head commit and sends the token', async () => {
      forge.routes.set('GET /repos/acme/app/git/ref/heads/trunk', () => ({ status: 200, body: { object: { sha: 'c0ffee1', type: 'commit' } } }));
      await expect(client.getBranchHead('ghs_t', 'acme', 'app', 'trunk')).resolves.toBe('c0ffee1');
      expect(forge.requests.at(-1)?.headers.authorization).toBe('Bearer ghs_t');
      forge.routes.clear();
      await expect(client.getBranchHead('ghs_t', 'acme', 'app', 'trunk')).rejects.toMatchObject({ reason: 'repo_not_found' });
    });

    it('AC-3: findBranchHead answers null when the forge answers 404, and the head otherwise', async () => {
      forge.routes.set('GET /repos/acme/app/git/ref/heads/mission/demo', () => ({ status: 404, body: { message: 'Not Found' } }));
      await expect(client.findBranchHead('ghs_t', 'acme', 'app', 'mission/demo')).resolves.toBeNull();
      expect(forge.requests.at(-1)?.headers.authorization).toBe('Bearer ghs_t');

      forge.routes.set('GET /repos/acme/app/git/ref/heads/mission/demo', () => ({ status: 200, body: { object: { sha: 'c0ffee2', type: 'commit' } } }));
      await expect(client.findBranchHead('ghs_t', 'acme', 'app', 'mission/demo')).resolves.toBe('c0ffee2');

      forge.routes.set('GET /repos/acme/app/git/ref/heads/mission/demo', () => ({ status: 500, body: {} }));
      await expect(client.findBranchHead('ghs_t', 'acme', 'app', 'mission/demo')).rejects.toMatchObject({ reason: 'provider_error' });
    });

    it('maps a tree and its truncated flag; drops non blob/tree entries', async () => {
      forge.routes.set('GET /repos/acme/app/git/trees/t1', () => ({
        status: 200,
        body: { truncated: false, tree: [
          { path: 'rules', type: 'tree', sha: 's1' }, { path: 'rules/a.md', type: 'blob', sha: 's2', size: 12 }, { path: 'sub', type: 'commit', sha: 's3' },
        ] },
      }));
      await expect(client.getTree('t', 'acme', 'app', 't1', true)).resolves.toEqual({
        truncated: false,
        entries: [{ path: 'rules', type: 'tree', sha: 's1', size: null }, { path: 'rules/a.md', type: 'blob', sha: 's2', size: 12 }],
      });
      expect(forge.requests.at(-1)?.path).toBe('/repos/acme/app/git/trees/t1');
    });

    describe('getSubtree', () => {
      const path = '/repos/acme/app/git/trees/c0ffee1%3A.nax';
      const tree = [{ path: 'context.md', type: 'blob', sha: 'k', size: 9 }];

      it('AC-1/2: requests the encoded commit subtree recursively and parses its body', async () => {
        forge.routes.set(`GET ${path}`, () => ({ status: 200, body: { tree, truncated: true } }));
        await expect(client.getSubtree('t', 'acme', 'app', 'c0ffee1', '.nax', true)).resolves.toEqual({
          entries: [{ path: 'context.md', type: 'blob', sha: 'k', size: 9 }], truncated: true,
        });
        expect(forge.requests.at(-1)).toMatchObject({ path, query: 'recursive=1' });
      });

      it('AC-3: omits the query when not recursive', async () => {
        forge.routes.set(`GET ${path}`, () => ({ status: 200, body: { tree: [] } }));
        await client.getSubtree('t', 'acme', 'app', 'c0ffee1', '.nax', false);
        expect(forge.requests.at(-1)).toMatchObject({ path, query: '' });
      });

      it.each([404, 422])('AC-4/5: returns null for %s', async (status) => {
        forge.routes.set(`GET ${path}`, () => ({ status, body: {} }));
        await expect(client.getSubtree('t', 'acme', 'app', 'c0ffee1', '.nax', true)).resolves.toBeNull();
      });

      it.each([
        { status: 500, body: {} },
        { status: 200, body: { notTree: [] } },
      ])('AC-6/7: maps other errors or malformed bodies to provider_error: %j', async (reply) => {
        forge.routes.set(`GET ${path}`, () => reply);
        await expect(client.getSubtree('t', 'acme', 'app', 'c0ffee1', '.nax', true)).rejects.toMatchObject({ reason: 'provider_error' });
      });
    });

    it('reads a file at a ref, decoding base64', async () => {
      forge.routes.set('GET /repos/acme/app/contents/.nax/rules/a.md', () => ({ status: 200, body: { type: 'file', sha: 'b1', size: 5, encoding: 'base64', content: b64('hello') } }));
      const file = await client.getFile('t', 'acme', 'app', '.nax/rules/a.md', 'c0ffee1');
      expect(file).toEqual({ sha: 'b1', size: 5, content: Buffer.from('hello') });
    });

    it('returns null for a missing file or a directory, provider_error for 500', async () => {
      await expect(client.getFile('t', 'acme', 'app', '.nax/x.md', 'r')).resolves.toBeNull();
      forge.routes.set('GET /repos/acme/app/contents/.nax', () => ({ status: 200, body: [{ type: 'file' }] }));
      await expect(client.getFile('t', 'acme', 'app', '.nax', 'r')).resolves.toBeNull();
      forge.routes.set('GET /repos/acme/app/contents/.nax/x.md', () => ({ status: 500, body: {} }));
      await expect(client.getFile('t', 'acme', 'app', '.nax/x.md', 'r')).rejects.toBeInstanceOf(RepoCheckException);
    });
  });
});

describe('commentOnPullRequest cache hit', () => {
  let forge: FakeForge;
  let vcsCfg: { githubApiUrl: string };
  let fleetHttp: FleetHttpClient;
  const fleetCfg = { githubAppId: '4242', githubAppPrivateKeyFile: keyFile, githubAppSlug: 'koda-fleet', httpTimeoutMs: 2000 };
  const repo: FleetRepoRef = {
    id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', githubInstallationId: 42n,
  };
  const farFuture = '2026-10-01T01:00:00.000Z';
  const cached = { jobId: 'j1', token: 'cached', username: 'x-access-token' as const, expiresAt: farFuture };

  beforeAll(async () => {
    forge = await startFakeForge();
    vcsCfg = { githubApiUrl: forge.url };
    fleetHttp = new FleetHttpClient(fleetCfg as never);
  });
  afterAll(() => forge.close());
  beforeEach(() => {
    forge.routes.clear();
    forge.requests.length = 0;
  });

  it('hits the broker cache instead of minting when jobId/leaseEpoch/repo are provided', async () => {
    forge.routes.set('POST /repos/acme/app/issues/7/comments', () => ({ status: 201, body: { id: 1 } }));
    const mint = vi.fn(async () => ({ ok: true as const, token: cached }));
    const broker = { mint } as unknown as GitTokenBroker;
    const client = new GitHubAppClient(fleetCfg as never, vcsCfg as never, fleetHttp, broker);
    await client.commentOnPullRequest(42n, 'acme', 'app', 7, 'body', { jobId: 'j1', leaseEpoch: 1, repo });
    expect(mint).toHaveBeenCalledWith({ jobId: 'j1', leaseEpoch: 1, repo }, expect.any(Date));
    expect(forge.requests.filter((r) => r.path.endsWith('/access_tokens'))).toHaveLength(0);
    const comment = forge.requests.find((r) => r.path === '/repos/acme/app/issues/7/comments');
    expect(comment?.headers.authorization).toBe('Bearer cached');
  });

  it('falls back to a fresh mint when no job context is provided', async () => {
    forge.routes.set('POST /app/installations/42/access_tokens', () => ({ status: 201, body: { token: 'ghs_fresh', expires_at: farFuture } }));
    forge.routes.set('POST /repos/acme/app/issues/7/comments', () => ({ status: 201, body: { id: 1 } }));
    const mint = vi.fn(async () => ({ ok: true as const, token: cached }));
    const broker = { mint } as unknown as GitTokenBroker;
    const client = new GitHubAppClient(fleetCfg as never, vcsCfg as never, fleetHttp, broker);
    await client.commentOnPullRequest(42n, 'acme', 'app', 7, 'body');
    expect(mint).not.toHaveBeenCalled();
    expect(forge.requests.filter((r) => r.path.endsWith('/access_tokens'))).toHaveLength(1);
    const comment = forge.requests.find((r) => r.path === '/repos/acme/app/issues/7/comments');
    expect(comment?.headers.authorization).toBe('Bearer ghs_fresh');
  });

  it('falls back to a fresh mint when only some opts are provided (no partial cache use)', async () => {
    forge.routes.set('POST /app/installations/42/access_tokens', () => ({ status: 201, body: { token: 'ghs_fresh', expires_at: farFuture } }));
    forge.routes.set('POST /repos/acme/app/issues/7/comments', () => ({ status: 201, body: { id: 1 } }));
    const mint = vi.fn(async () => ({ ok: true as const, token: cached }));
    const broker = { mint } as unknown as GitTokenBroker;
    const client = new GitHubAppClient(fleetCfg as never, vcsCfg as never, fleetHttp, broker);
    await client.commentOnPullRequest(42n, 'acme', 'app', 7, 'body', { jobId: 'j1' });
    expect(mint).not.toHaveBeenCalled();
    expect(forge.requests.filter((r) => r.path.endsWith('/access_tokens'))).toHaveLength(1);
  });
});
