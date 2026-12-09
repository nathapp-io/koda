import type { NathApplication } from '@nathapp/nestjs-app';
import { McpAuthRequiredError } from '@nathapp/nax-agent/mcp';
import { assertAuditCoverage, openAuditScope, UnauditedWriteError } from '../../../src/action-context/audit-coverage';
import { InstanceSecurityService } from '../../../src/auth/two-factor/instance-security.service';
import { ProviderCredentialsService } from '../../../src/fleet/provider-credentials/provider-credentials.service';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaProjectMcpRepository } from '../../../src/projects/mcp/prisma-project-mcp.repository';
import { PrismaProjectMcpOAuthRepository } from '../../../src/projects/mcp/oauth/prisma-project-mcp-oauth.repository';
import { canRunDbTests } from '../../helpers/test-environment';
import { bootHttpApp } from '../../helpers/http-app';
import { fixtureDb, expectGuardActive, withTestActor } from '../../helpers/action-context';
import { resetDb } from '../../helpers/reset-db';

const seams = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@nathapp/nax-agent/mcp', async (original) => ({
  ...await original<typeof import('@nathapp/nax-agent/mcp')>(), refreshMcpOAuthSession: seams.refresh,
}));
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const NOW = new Date('2027-01-01T00:00:00Z');
const clock = () => NOW;
const URL = 'https://mcp.example.com/mcp';
const ENTRY = { url: URL, savedAt: NOW.toISOString(), tokens: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 60 } };
const NEXT = { ...ENTRY, tokens: { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 } };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

describeIntegration('ProjectMcpOAuthTokens (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let repo: PrismaProjectMcpOAuthRepository;
  let credentials: ProviderCredentialsService;
  let tokens: import('../../../src/projects/mcp/oauth/project-mcp-oauth-tokens').ProjectMcpOAuthTokens;
  let otherTokens: typeof tokens;
  let projectId: string;
  let count = 0;

  beforeAll(async () => {
    vi.stubEnv('PROVIDER_CREDENTIAL_ENCRYPTION_KEY', 'abcdef0123456789'.repeat(4));
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, listen: false });
    db = fixtureDb(app);
    await expectGuardActive(app);
    repo = app.get(PrismaProjectMcpOAuthRepository);
    credentials = app.get(ProviderCredentialsService);
    const { ProjectMcpOAuthTokens } = await import('../../../src/projects/mcp/oauth/project-mcp-oauth-tokens');
    tokens = app.get(ProjectMcpOAuthTokens);
    // Two service instances: no shared process-local token cache can supply the serialization.
    otherTokens = new ProjectMcpOAuthTokens(app.get(PrismaProjectMcpRepository), repo, app.get(InstanceSecurityService), credentials);
    projectId = (await db.project.create({ data: { name: 'refresh', slug: 'refresh', key: 'RFR' } })).id;
  }, 60_000);
  beforeEach(() => { seams.refresh.mockReset().mockResolvedValue(NEXT); });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  const givenSession = async () => {
    const serverId = `docs-${++count}`;
    const server = await db.projectMcpServer.create({ data: { projectId, serverId, url: URL, authKind: 'oauth', oauthGrant: 'authorization_code' } });
    await db.projectMcpOAuthSession.create({ data: {
      serverRowId: server.id, status: 'connected', encryptedEntry: credentials.sealSecret(JSON.stringify(ENTRY)).encryptedKey,
      encryptedAccessToken: credentials.sealSecret('at-1').encryptedKey, accessTokenFingerprint: credentials.fingerprint('at-1'),
      accessTokenExpiresAt: new Date(NOW.getTime() + 60_000),
    } });
    return server;
  };
  const asRunner = <T>(fn: () => Promise<T>) => withTestActor({ type: 'RUNNER', id: 'runner-refresh' }, fn);

  it('AC-11: concurrent refreshes across service instances use the session row lock exactly once', async () => {
    const server = await givenSession();
    const enteredRefresh = deferred();
    const bothLocksEntered = deferred();
    const release = deferred();
    let lockCalls = 0;
    const lock = repo.lockSession.bind(repo);
    vi.spyOn(repo, 'lockSession').mockImplementation((id, cb) => {
      if (++lockCalls === 2) bothLocksEntered.resolve();
      return lock(id, cb);
    });
    seams.refresh.mockImplementation(async () => { enteredRefresh.resolve(); await release.promise; return NEXT; });
    const pending = Promise.all([
      asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock)),
      asRunner(() => otherTokens.ensureFresh(projectId, server.serverId, undefined, clock)),
    ]);
    try {
      await Promise.race([
        Promise.all([enteredRefresh.promise, bothLocksEntered.promise]),
        pending.then(() => { throw new Error('refreshes settled before both lock attempts entered'); }),
      ]);
      expect(seams.refresh).toHaveBeenCalledTimes(1);
    } finally { release.resolve(); }
    await pending;
    expect(lockCalls).toBe(2);
    expect(seams.refresh).toHaveBeenCalledTimes(1);
    const session = await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: server.id } });
    expect(session.accessTokenFingerprint).toBe(credentials.fingerprint('at-2'));
    expect(credentials.openSecret(session.encryptedAccessToken ?? '')).toBe('at-2');
  }, 30_000);

  it('AC-13: refresh writes are bookkeeping under real audit coverage in throw mode', async () => {
    const server = await givenSession();
    // Sentinel: the same guarded repository write without bookkeeping must fail coverage.
    await expect(openAuditScope('runner.oauth-refresh', async (scope) => {
      await asRunner(() => repo.upsertSession(server.id, { lastError: 'sentinel' }));
      assertAuditCoverage(scope, 'throw');
    })).rejects.toBeInstanceOf(UnauditedWriteError);
    await expect(openAuditScope('runner.oauth-refresh', async (scope) => {
      await asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock));
      assertAuditCoverage(scope, 'throw');
      expect(scope.writes).toEqual([]);
    })).resolves.toBeUndefined();
    expect(seams.refresh).toHaveBeenCalledTimes(1);
    expect(await repo.findSession(server.id)).toMatchObject({ status: 'connected', lastError: null, accessTokenFingerprint: credentials.fingerprint('at-2'), lastAttemptAt: NOW });
  }, 30_000);

  it('persists refresh refusal under the same bookkeeping boundary', async () => {
    const server = await givenSession();
    seams.refresh.mockRejectedValue(new McpAuthRequiredError('needs sign-in', { stage: 'mcp' }));
    await openAuditScope('runner.oauth-refresh', async (scope) => {
      await asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock));
      assertAuditCoverage(scope, 'throw');
    });
    expect(await repo.findSession(server.id)).toMatchObject({ status: 'sign_in_required', lastError: 'refresh_refused', encryptedEntry: null, encryptedAccessToken: null, lastAttemptAt: NOW });
  }, 30_000);
});
