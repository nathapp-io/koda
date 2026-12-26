import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import sodium from 'libsodium-wrappers';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GitHubAppClient } from '../git-broker/github-app-client';
import type { GitTokenBroker } from '../git-broker/git-token.broker';
import { FakeForge, FakeReply, startFakeForge } from '../../../test/helpers/fake-forge';
import { CiSyncError } from './ci-forge';
import type { CiDestination } from './ci-target.domain';
import { GitHubCiSecretsClient } from './github-ci-secrets.client';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyDir = mkdtempSync(join(tmpdir(), 'gh-ci-'));
const keyFile = join(keyDir, 'app.pem');
writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));

const VALUE = 'plain-value-$HOME-0123456789';
const TOKEN = 'sentinel-minted-ci-token';
const UPDATED_AT = '2026-10-06T01:02:03Z';
const MINT = 'POST /app/installations/7/access_tokens';

const repoTarget: CiDestination = {
  kind: 'GITHUB_REPO', installationId: 7n, owner: 'acme', repo: 'app', environment: '', name: 'DEPLOY_VALUE',
};
const envTarget: CiDestination = { ...repoTarget, kind: 'GITHUB_ENVIRONMENT', environment: 'prod/eu west' };

const REPO_SECRETS = '/repos/acme/app/actions/secrets';
const ENV_SECRETS = '/repos/acme/app/environments/prod%2Feu%20west/secrets';

describe('GitHubCiSecretsClient', () => {
  const config = { githubAppId: '4242', githubAppPrivateKeyFile: keyFile, githubAppSlug: 'koda-fleet', httpTimeoutMs: 2000 };
  let forge: FakeForge;
  let client: GitHubCiSecretsClient;
  let keys: { publicKey: Uint8Array; privateKey: Uint8Array };
  let logged: unknown[];

  const soon = () => Date.now() + 5000;
  const reply = (route: string, answer: FakeReply) => forge.routes.set(route, () => answer);
  const caught = (promise: Promise<unknown>): Promise<CiSyncError> =>
    promise.then(() => { throw new Error('expected a failure'); }, (error: CiSyncError) => error);
  const mints = () => forge.requests.filter((r) => r.path.endsWith('/access_tokens'));

  function healthy(secrets: string, name = 'DEPLOY_VALUE'): void {
    reply(MINT, { status: 201, body: { token: TOKEN, expires_at: '2026-10-06T02:00:00Z' } });
    reply(`GET ${secrets}/public-key`, {
      status: 200,
      body: { key_id: 'key-1', key: sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL) },
    });
    reply(`PUT ${secrets}/${name}`, { status: 201 });
    reply(`GET ${secrets}/${name}`, { status: 200, body: { name, updated_at: UPDATED_AT } });
    reply(`DELETE ${secrets}/${name}`, { status: 204 });
  }

  beforeAll(async () => {
    await sodium.ready;
    keys = sodium.crypto_box_keypair();
    forge = await startFakeForge();
    const http = new FleetHttpClient(config as never);
    const app = new GitHubAppClient(config as never, { githubApiUrl: forge.url } as never, http, { mint: vi.fn() } as unknown as GitTokenBroker);
    client = new GitHubCiSecretsClient(app, http, { githubApiUrl: `${forge.url}/` } as never);
  });
  afterAll(() => forge.close());
  beforeEach(() => {
    forge.routes.clear();
    forge.requests.length = 0;
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['repository', repoTarget, REPO_SECRETS, 'secrets'],
    ['environment', envTarget, ENV_SECRETS, 'environments'],
  ] as const)('writes a sealed %s secret and answers its updated_at', async (_label, target, secrets, permission) => {
    healthy(secrets);

    await expect(client.put(target, VALUE, { replace: false }, soon())).resolves.toEqual({ updatedAt: new Date(UPDATED_AT) });

    expect(forge.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      MINT, `GET ${secrets}/public-key`, `PUT ${secrets}/DEPLOY_VALUE`, `GET ${secrets}/DEPLOY_VALUE`,
    ]);
    expect(mints()[0].body).toEqual({ repositories: ['app'], permissions: { [permission]: 'write', metadata: 'read' } });
    expect(forge.requests[1].headers.authorization).toBe(`Bearer ${TOKEN}`);

    const sent = forge.requests[2].body as { encrypted_value: string; key_id: string };
    expect(Object.keys(sent).sort()).toEqual(['encrypted_value', 'key_id']);
    expect(sent.key_id).toBe('key-1');
    const opened = sodium.crypto_box_seal_open(
      sodium.from_base64(sent.encrypted_value, sodium.base64_variants.ORIGINAL), keys.publicKey, keys.privateKey,
    );
    expect(sodium.to_string(opened)).toBe(VALUE);
    expect(JSON.stringify(forge.requests)).not.toContain(VALUE);
    expect(logged).toEqual([]);
  });

  it('percent-encodes every path segment taken from data', async () => {
    reply(MINT, { status: 201, body: { token: TOKEN, expires_at: UPDATED_AT } });
    const target: CiDestination = { ...envTarget, owner: 'a c', repo: 'r?x', environment: 'q#1', name: 'N/M' };

    await client.exists(target, soon());

    expect(forge.requests[1].path).toBe('/repos/a%20c/r%3Fx/environments/q%231/secrets/N%2FM');
  });

  it.each(['.', '..'])('refuses the path segment "%s" before any request', async (environment) => {
    const error = await caught(client.put({ ...envTarget, environment }, VALUE, { replace: false }, soon()));

    expect(error.failure).toBe('destination_missing');
    expect(forge.requests).toEqual([]);
  });

  it('answers whether the secret exists', async () => {
    healthy(REPO_SECRETS);
    await expect(client.exists(repoTarget, soon())).resolves.toEqual({ exists: true, updatedAt: new Date(UPDATED_AT) });

    reply(`GET ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 404, body: { message: 'Not Found' } });
    await expect(client.exists(repoTarget, soon())).resolves.toEqual({ exists: false, updatedAt: null });
  });

  it('removes a secret with one mint, and a missing one is success', async () => {
    healthy(ENV_SECRETS);
    await expect(client.remove(envTarget, soon())).resolves.toBeUndefined();
    expect(mints()).toHaveLength(1);
    expect(forge.requests.at(-1)).toMatchObject({ method: 'DELETE', path: `${ENV_SECRETS}/DEPLOY_VALUE` });

    reply(`DELETE ${ENV_SECRETS}/DEPLOY_VALUE`, { status: 404, body: { message: 'Not Found' } });
    await expect(client.remove(envTarget, soon())).resolves.toBeUndefined();
  });

  it.each([
    ['public key 401', `GET ${ENV_SECRETS}/public-key`, { status: 401 }, 'token_invalid'],
    ['public key 403', `GET ${ENV_SECRETS}/public-key`, { status: 403 }, 'permission_missing'],
    ['public key 404', `GET ${ENV_SECRETS}/public-key`, { status: 404 }, 'destination_missing'],
    ['public key 500', `GET ${ENV_SECRETS}/public-key`, { status: 500 }, 'provider_error'],
    ['public key without a key', `GET ${ENV_SECRETS}/public-key`, { status: 200, body: {} }, 'provider_error'],
    ['public key that cannot seal', `GET ${ENV_SECRETS}/public-key`, { status: 200, body: { key_id: 'k', key: 'AAAA' } }, 'provider_error'],
    ['public key not JSON', `GET ${ENV_SECRETS}/public-key`, { status: 200, rawBody: '<html>' }, 'provider_error'],
    ['public key redirect', `GET ${ENV_SECRETS}/public-key`, { status: 302, headers: { location: '/elsewhere' } }, 'provider_unreachable'],
    ['write 403', `PUT ${ENV_SECRETS}/DEPLOY_VALUE`, { status: 403, body: { message: 'upstream detail' } }, 'permission_missing'],
    ['write 404', `PUT ${ENV_SECRETS}/DEPLOY_VALUE`, { status: 404 }, 'destination_missing'],
    ['write 422', `PUT ${ENV_SECRETS}/DEPLOY_VALUE`, { status: 422, body: { message: 'upstream detail' } }, 'provider_error'],
    ['mint 404', MINT, { status: 404 }, 'permission_missing'],
    ['mint 403', MINT, { status: 403 }, 'permission_missing'],
    ['mint 422', MINT, { status: 422 }, 'permission_missing'],
    ['mint 500', MINT, { status: 500 }, 'provider_error'],
  ] as const)('%s', async (_label, route, answer, failure) => {
    healthy(ENV_SECRETS);
    reply(route, answer);

    const error = await caught(client.put(envTarget, VALUE, { replace: true }, soon()));

    expect(error).toBeInstanceOf(CiSyncError);
    expect(error.failure).toBe(failure);
    expect(error.message).toBe(failure);
    expect(error.cause).toBeUndefined();
    const seen = `${error.stack} ${JSON.stringify(error)} ${JSON.stringify(logged)}`;
    for (const hidden of [VALUE, TOKEN, 'upstream detail']) expect(seen).not.toContain(hidden);
    expect(mints()).toHaveLength(1);
  });

  it.each<[string, FakeReply]>([
    ['403', { status: 403, body: { message: 'upstream detail' } }],
    ['404', { status: 404 }],
    ['500', { status: 500 }],
    ['redirect', { status: 302, headers: { location: '/elsewhere' } }],
    ['answer without updated_at', { status: 200, body: {} }],
    ['timeout', { status: 200, body: { updated_at: UPDATED_AT }, delayMs: 1500 }],
  ])('counts an accepted write as done when the read back is a %s', async (_label, answer) => {
    healthy(REPO_SECRETS);
    reply(`GET ${REPO_SECRETS}/DEPLOY_VALUE`, answer);

    await expect(client.put(repoTarget, VALUE, { replace: false }, Date.now() + 500)).resolves.toEqual({ updatedAt: null });

    expect(forge.requests.map((r) => r.method)).toContain('PUT');
    expect(`${JSON.stringify(logged)}`).not.toContain('upstream detail');
  });

  it.each([
    ['API rate limit exceeded for installation ID 7.', 'provider_error'],
    ['You have exceeded a secondary Rate Limit.', 'provider_error'],
    ['Resource not accessible by integration', 'permission_missing'],
  ])('reads a 403 saying "%s" as %s', async (message, failure) => {
    for (const route of [`GET ${REPO_SECRETS}/public-key`, `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, `DELETE ${REPO_SECRETS}/DEPLOY_VALUE`]) {
      healthy(REPO_SECRETS);
      reply(route, { status: 403, body: { message } });
      const method = route.split(' ')[0];
      const operation = method === 'DELETE' ? client.remove(repoTarget, soon()) : client.put(repoTarget, VALUE, { replace: false }, soon());

      const error = await caught(operation);

      expect(error.failure).toBe(failure);
      expect(`${error.stack} ${JSON.stringify(error)} ${JSON.stringify(logged)}`).not.toContain(message);
    }
  });

  it.each<[string, string, FakeReply, boolean]>([
    ['the mint refused', MINT, { status: 403 }, false],
    ['the public key failing', `GET ${REPO_SECRETS}/public-key`, { status: 500 }, false],
    ['the write refused with 401', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 401 }, false],
    ['the write refused with 422', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 422 }, false],
    ['the write rate limited', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 403, body: { message: 'API rate limit' } }, false],
    ['the write answering 408', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 408 }, true],
    ['the write answering 500', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 500 }, true],
    ['the write timing out', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 201, delayMs: 1500 }, true],
    ['the write redirected', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 302, headers: { location: '/x' } }, true],
    ['the write answering no JSON', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 201, rawBody: '<html>' }, true],
  ])('says whether something may be left behind: %s', async (_label, route, answer, leftBehind) => {
    healthy(REPO_SECRETS);
    reply(route, answer);

    const error = await caught(client.put(repoTarget, VALUE, { replace: false }, Date.now() + 500));

    expect(error.leftBehind).toBe(leftBehind);
  });

  it.each<[string, string, boolean]>([
    ['the mint', MINT, false],
    ['the public key', `GET ${REPO_SECRETS}/public-key`, false],
    ['the write', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, true],
  ])('says whether a write was sent when %s is refused', async (_label, route, writeSent) => {
    healthy(REPO_SECRETS);
    reply(route, { status: 403 });

    const error = await caught(client.put(repoTarget, VALUE, { replace: true }, soon()));

    expect(error.writeSent).toBe(writeSent);
  });

  it.each<[string, 'put' | 'remove', string, FakeReply, boolean]>([
    ['the public key failing', 'put', `GET ${REPO_SECRETS}/public-key`, { status: 500 }, false],
    ['the write refused', 'put', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 422 }, false],
    ['the write rate limited', 'put', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`,
      { status: 403, body: { message: 'API rate limit' } }, false],
    ['the write answering 408', 'put', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 408 }, true],
    ['the write answering 500', 'put', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 500 }, true],
    ['the write timing out', 'put', `PUT ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 201, delayMs: 1500 }, true],
    ['the delete refused', 'remove', `DELETE ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 403 }, false],
    ['the delete failing', 'remove', `DELETE ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 500 }, true],
    ['the delete timing out', 'remove', `DELETE ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 204, delayMs: 1500 }, true],
  ])('says whether a write is still unanswered: %s', async (_label, method, route, answer, unsettled) => {
    healthy(REPO_SECRETS);
    reply(route, answer);
    const deadline = Date.now() + 500;
    const operation = method === 'remove'
      ? client.remove(repoTarget, deadline)
      : client.put(repoTarget, VALUE, { replace: false }, deadline);

    const error = await caught(operation);

    expect(error.unsettled).toBe(unsettled);
  });

  it('asks GitHub nothing for a value over 48 KB', async () => {
    healthy(REPO_SECRETS);

    const error = await caught(client.put(repoTarget, '\u00e9'.repeat(24 * 1024 + 1), { replace: false }, soon()));

    expect([error.failure, error.leftBehind, error.writeSent]).toEqual(['value_too_long', false, false]);
    expect(forge.requests).toEqual([]);
  });

  it.each(['exists', 'remove'] as const)('maps a refused %s', async (method) => {
    healthy(REPO_SECRETS);
    reply(`GET ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 403 });
    reply(`DELETE ${REPO_SECRETS}/DEPLOY_VALUE`, { status: 403 });

    await expect(client[method](repoTarget, soon())).rejects.toMatchObject({ failure: 'permission_missing' });
  });

  it('calls nothing once the deadline has passed', async () => {
    healthy(REPO_SECRETS);

    await expect(client.put(repoTarget, VALUE, { replace: false }, Date.now() - 1))
      .rejects.toMatchObject({ failure: 'provider_unreachable' });

    expect(forge.requests).toEqual([]);
  });

  it.each([
    ['the mint', MINT],
    ['a later request', `GET ${REPO_SECRETS}/public-key`],
  ])('bounds %s by what is left of the deadline', async (_label, route) => {
    healthy(REPO_SECRETS);
    reply(route, { status: 201, body: {}, delayMs: 1500 });
    const started = Date.now();

    await expect(client.put(repoTarget, VALUE, { replace: false }, started + 300))
      .rejects.toMatchObject({ failure: 'provider_unreachable' });

    expect(Date.now() - started).toBeLessThan(1200);
  });

  it('refuses a GitLab destination', async () => {
    const target: CiDestination = { kind: 'GITLAB_PROJECT', apiBase: forge.url, projectId: 1, token: 't', name: 'N', protected: false };

    await expect(client.exists(target, soon())).rejects.toMatchObject({ failure: 'provider_error' });
    expect(forge.requests).toEqual([]);
  });
});
