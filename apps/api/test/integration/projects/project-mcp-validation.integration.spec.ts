import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

describeIfDb('US-004 project MCP validation (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let token: string;
  let projectSequence = 0;
  const server = () => app.getHttpServer();
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const createProject = async (slug: string, _key: string) => {
    resetThrottle(app);
    projectSequence += 1;
    const key = `V${String.fromCharCode(64 + projectSequence)}`;
    await request(server()).post('/api/projects').set(auth()).send({ name: slug, slug, key }).expect(201);
  };
  const createServer = (slug: string, body: Record<string, unknown>) =>
    request(server()).post(`/api/projects/${slug}/mcp-servers`).set(auth()).send({ serverId: 'docs', ...body });
  const setHosts = async (hosts: string[]) => {
    resetThrottle(app);
    await request(server()).patch('/api/admin/security/mcp-hosts').set(auth()).send({ hosts }).expect(200);
  };
  const invalidCreate = async (slug: string, body: Record<string, unknown>) => {
    await createProject(slug, slug.slice(0, 3).toUpperCase());
    const response = await createServer(slug, body).expect(400);
    expect(response.body.message).toBeTruthy();
    const project = await db.project.findUniqueOrThrow({ where: { slug } });
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    const response = await request(server()).post('/api/auth/register')
      .send({ email: 'root@koda.test', name: 'Root', password: TEST_PASSWORD }).expect(201);
    token = data<{ accessToken: string }>(response).accessToken;
  }, 60_000);
  afterAll(async () => { await app?.close(); });

  beforeEach(async () => { await setHosts([]); });

  it('AC-1: refuses unallowlisted HTTP host', async () => {
    await setHosts([]);
    await invalidCreate('validation-http-deny', { url: 'http://mcp.example.com/mcp' });
  });
  it('AC-2: accepts allowlisted HTTP host and port', async () => {
    await setHosts(['mcp.lan:8080']);
    await createProject('validation-http-allow', 'VHA');
    await createServer('validation-http-allow', { url: 'http://mcp.lan:8080/mcp' }).expect(201);
  });
  it('AC-3: blocks unallowlisted loopback IPv4 literal', async () => {
    await setHosts([]);
    await invalidCreate('validation-ipv4', { url: 'https://127.0.0.1/mcp' });
  });
  it('AC-4: blocks unallowlisted localhost', async () => {
    await setHosts([]);
    await invalidCreate('validation-localhost', { url: 'https://localhost/mcp' });
  });
  it('AC-5: blocks unallowlisted loopback IPv6 literal', async () => {
    await setHosts([]);
    await invalidCreate('validation-ipv6', { url: 'https://[::1]/mcp' });
  });
  it('AC-6: refuses URL user info', async () => {
    await invalidCreate('validation-userinfo', { url: 'https://user:pw@mcp.example.com/mcp' });
  });
  it('AC-7: refuses a URL longer than 2048 characters', async () => {
    await invalidCreate('validation-long-url', { url: `https://mcp.example.com/${'x'.repeat(2025)}` });
  });
  it('AC-8: refuses a configured token header duplicated in headers', async () => {
    await invalidCreate('validation-token-header', {
      url: 'https://mcp.example.com/mcp', tokenHeader: 'Authorization', headers: { authorization: 'x' },
    });
  });
  it('AC-9: refuses more than 10 headers', async () => {
    await invalidCreate('validation-many-headers', {
      url: 'https://mcp.example.com/mcp', headers: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`x-${i}`, 'v'])),
    });
  });
  it('AC-10: refuses invalid header names', async () => {
    await invalidCreate('validation-bad-header', { url: 'https://mcp.example.com/mcp', headers: { 'bad name': 'x' } });
  });
  it('AC-11: refuses unsupported token scheme', async () => {
    await invalidCreate('validation-token-scheme', { url: 'https://mcp.example.com/mcp', tokenScheme: 'basic' });
  });
  it('AC-12: refuses timeout below 1000ms', async () => {
    await invalidCreate('validation-timeout', { url: 'https://mcp.example.com/mcp', timeoutMs: 999 });
  });
  it('AC-13: refuses more than 100 allowed tools', async () => {
    await invalidCreate('validation-tools', { url: 'https://mcp.example.com/mcp', allowedTools: Array.from({ length: 101 }, (_, i) => `tool-${i}`) });
  });
  it('AC-14: refuses instructions longer than 2000 characters', async () => {
    await invalidCreate('validation-instructions', { url: 'https://mcp.example.com/mcp', instructions: 'x'.repeat(2001) });
  });
  it('AC-15: PATCH validates URL against instance allowlist', async () => {
    await setHosts([]);
    await createProject('validation-patch', 'VPA');
    await createServer('validation-patch', { url: 'https://mcp.example.com/mcp' }).expect(201);
    const response = await request(server()).patch('/api/projects/validation-patch/mcp-servers/docs')
      .set(auth()).send({ url: 'http://mcp.example.com/mcp' }).expect(400);
    expect(response.body.message).toBeTruthy();
    const project = await db.project.findUniqueOrThrow({ where: { slug: 'validation-patch' } });
    expect((await db.projectMcpServer.findUniqueOrThrow({ where: { projectId_serverId: { projectId: project.id, serverId: 'docs' } } })).url)
      .toBe('https://mcp.example.com/mcp');
  });
});

function describeIfDb(name: string, fn: () => void): void {
  (canRunDbTests() ? describe : describe.skip)(name, fn);
}
