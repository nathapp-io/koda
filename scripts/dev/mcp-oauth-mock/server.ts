/**
 * Mock MCP server + OAuth authorization server for koda's project-MCP sign-in live checks.
 *
 * Two listeners, one process:
 *   - RESOURCE (http, RS_PORT): the MCP endpoint `/mcp` (Streamable HTTP, JSON answers) and its
 *     RFC 9728 protected-resource metadata. Every MCP request needs `Authorization: Bearer <token>`;
 *     without a live token it answers 401 with `WWW-Authenticate: Bearer resource_metadata=...`.
 *   - AUTH SERVER (https, AS_PORT): RFC 8414 metadata, RFC 7591 dynamic client registration,
 *     `/authorize` (an Approve / Deny page; PKCE S256 required), `/token` (authorization_code,
 *     refresh_token, client_credentials).
 *
 * State lives in memory; a restart forgets every client and token (that is a "server lost my
 * session" test, not a bug). Tokens and secrets are never logged: the request log prints method,
 * path, status and the client id only.
 *
 * Env (all optional):
 *   MOCK_HOST            public host name both listeners answer as   (mcp-mock.localtest.me)
 *   RS_PORT / AS_PORT    resource http port / auth server https port (18943 / 18944)
 *   TLS_CERT / TLS_KEY   PEM files for the https listener           (certs/server.pem, certs/server-key.pem)
 *   ACCESS_TTL_SEC       access token lifetime                      (3600)
 *   AUTO_APPROVE=1       /authorize redirects at once, no page
 *   CC_CLIENT_ID / CC_CLIENT_SECRET   the one client_credentials client (unset = grant refused)
 *   SCOPE                scope advertised and granted               (mcp:read)
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const HOST = process.env.MOCK_HOST ?? 'mcp-mock.localtest.me';
const RS_PORT = Number(process.env.RS_PORT ?? 18943);
const AS_PORT = Number(process.env.AS_PORT ?? 18944);
const ACCESS_TTL_SEC = Number(process.env.ACCESS_TTL_SEC ?? 3600);
const AUTO_APPROVE = process.env.AUTO_APPROVE === '1';
const SCOPE = process.env.SCOPE ?? 'mcp:read';
const CC_CLIENT_ID = process.env.CC_CLIENT_ID ?? '';
const CC_CLIENT_SECRET = process.env.CC_CLIENT_SECRET ?? '';

const RS_ORIGIN = `http://${HOST}:${RS_PORT}`;
const AS_ISSUER = `https://${HOST}:${AS_PORT}`;
const MCP_URL = `${RS_ORIGIN}/mcp`;
const PRM_PATH = '/.well-known/oauth-protected-resource/mcp';

interface Client { id: string; secret: string | null; redirectUris: readonly string[]; name: string; authMethod: string }
interface PendingAuth { clientId: string; redirectUri: string; challenge: string; state: string; scope: string; resource: string | null }
interface CodeGrant extends PendingAuth { expiresAt: number }
interface AccessGrant { clientId: string; scope: string; grant: string; expiresAt: number }

const clients = new Map<string, Client>();
const pendingAuths = new Map<string, PendingAuth>();
const codes = new Map<string, CodeGrant>();
const accessTokens = new Map<string, AccessGrant>();
const refreshTokens = new Map<string, { clientId: string; scope: string }>();
const counters = { registered: 0, authorized: 0, denied: 0, tokensIssued: 0, refreshed: 0, clientCredentials: 0, mcpCalls: 0, mcpUnauthorized: 0, toolCalls: 0 };
const startedAt = new Date().toISOString();

const token = (bytes = 24): string => randomBytes(bytes).toString('base64url');
const now = (): number => Date.now();

function log(kind: string, req: Request, status: number, extra = ''): void {
  const url = new URL(req.url);
  process.stdout.write(`${new Date().toISOString()} ${kind} ${req.method} ${url.pathname} -> ${status}${extra ? ` ${extra}` : ''}\n`);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status);
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
}

// ---------------------------------------------------------------- resource server (http)

const protectedResourceMetadata = {
  resource: MCP_URL,
  authorization_servers: [AS_ISSUER],
  bearer_methods_supported: ['header'],
  scopes_supported: [SCOPE],
  resource_name: 'koda OAuth mock MCP server',
};

function unauthorized(req: Request, reason: string): Response {
  counters.mcpUnauthorized += 1;
  log('RS', req, 401, reason);
  return json({ jsonrpc: '2.0', error: { code: -32001, message: 'unauthorized' }, id: null }, 401, {
    'www-authenticate': `Bearer error="invalid_token", resource_metadata="${RS_ORIGIN}${PRM_PATH}", scope="${SCOPE}"`,
  });
}

function bearerGrant(req: Request): AccessGrant | string {
  const header = req.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return 'no bearer token';
  const grant = accessTokens.get(match[1]);
  if (!grant) return 'unknown token';
  if (grant.expiresAt <= now()) return 'expired token';
  return grant;
}

const TOOLS = [
  {
    name: 'whoami',
    description: 'Says which OAuth client and grant the bearer token belongs to. Use it to prove the MCP sign-in works.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'echo',
    description: 'Echoes the text back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  },
];

function rpcResult(id: unknown, result: unknown): unknown {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: unknown, code: number, message: string): unknown {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function handleRpc(message: Record<string, unknown>, grant: AccessGrant): unknown | null {
  const id = message.id;
  const method = typeof message.method === 'string' ? message.method : '';
  if (id === undefined) return null; // a notification: nothing to answer
  switch (method) {
    case 'initialize': {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const protocolVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
      return rpcResult(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'koda-oauth-mock', version: '1.0.0' } });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      counters.toolCalls += 1;
      const params = (message.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      if (params.name === 'whoami') {
        const secondsLeft = Math.round((grant.expiresAt - now()) / 1000);
        return rpcResult(id, { content: [{ type: 'text', text: `koda-oauth-mock: signed in as client ${grant.clientId} via ${grant.grant}, scope "${grant.scope}", token valid ${secondsLeft}s more.` }] });
      }
      if (params.name === 'echo') {
        return rpcResult(id, { content: [{ type: 'text', text: String(params.arguments?.text ?? '') }] });
      }
      return rpcError(id, -32602, `unknown tool ${String(params.name)}`);
    }
    default:
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

async function resourceServer(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'GET' && (url.pathname === PRM_PATH || url.pathname === '/.well-known/oauth-protected-resource')) {
    log('RS', req, 200);
    return json(protectedResourceMetadata);
  }
  if (req.method === 'GET' && url.pathname === '/_mock/state') {
    log('RS', req, 200);
    return json({
      startedAt, counters,
      clients: [...clients.values()].map((c) => ({ id: c.id, name: c.name, authMethod: c.authMethod, redirectUris: c.redirectUris })),
      liveAccessTokens: [...accessTokens.values()].filter((g) => g.expiresAt > now()).map((g) => ({ clientId: g.clientId, grant: g.grant, expiresAt: new Date(g.expiresAt).toISOString() })),
    });
  }
  if (url.pathname !== '/mcp') {
    log('RS', req, 404);
    return json({ error: 'not_found' }, 404);
  }
  const grant = bearerGrant(req);
  if (typeof grant === 'string') return unauthorized(req, grant);
  if (req.method === 'GET') {
    log('RS', req, 405, `client=${grant.clientId}`);
    return new Response(null, { status: 405, headers: { allow: 'POST, DELETE' } });
  }
  if (req.method === 'DELETE') {
    log('RS', req, 200, `client=${grant.clientId}`);
    return new Response(null, { status: 200 });
  }
  if (req.method !== 'POST') return new Response(null, { status: 405 });
  counters.mcpCalls += 1;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    log('RS', req, 400, 'bad json');
    return json(rpcError(null, -32700, 'parse error'), 400);
  }
  const messages = Array.isArray(body) ? body : [body];
  const answers = messages
    .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
    .map((m) => handleRpc(m, grant))
    .filter((a) => a !== null);
  const methods = messages.map((m) => (m as { method?: string }).method).join(',');
  if (answers.length === 0) {
    log('RS', req, 202, `client=${grant.clientId} ${methods}`);
    return new Response(null, { status: 202 });
  }
  log('RS', req, 200, `client=${grant.clientId} ${methods}`);
  return json(Array.isArray(body) ? answers : answers[0]);
}

// ---------------------------------------------------------------- authorization server (https)

const authServerMetadata = {
  issuer: AS_ISSUER,
  authorization_endpoint: `${AS_ISSUER}/authorize`,
  token_endpoint: `${AS_ISSUER}/token`,
  registration_endpoint: `${AS_ISSUER}/register`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
  scopes_supported: [SCOPE],
  authorization_response_iss_parameter_supported: true,
};

async function register(req: Request): Promise<Response> {
  let meta: Record<string, unknown>;
  try {
    meta = (await req.json()) as Record<string, unknown>;
  } catch {
    log('AS', req, 400);
    return oauthError('invalid_client_metadata', 'body is not JSON');
  }
  const redirectUris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
  if (redirectUris.length === 0) {
    log('AS', req, 400, 'no redirect_uris');
    return oauthError('invalid_redirect_uri', 'redirect_uris is required');
  }
  const authMethod = typeof meta.token_endpoint_auth_method === 'string' ? meta.token_endpoint_auth_method : 'none';
  const client: Client = {
    id: `mock-client-${token(6)}`,
    secret: authMethod === 'none' ? null : token(),
    redirectUris,
    name: typeof meta.client_name === 'string' ? meta.client_name : 'unnamed',
    authMethod,
  };
  clients.set(client.id, client);
  counters.registered += 1;
  log('AS', req, 201, `client=${client.id} auth=${authMethod} redirect=${redirectUris.join(',')}`);
  return json({
    client_id: client.id,
    ...(client.secret ? { client_secret: client.secret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(now() / 1000),
    redirect_uris: client.redirectUris,
    client_name: client.name,
    token_endpoint_auth_method: authMethod,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }, 201);
}

function redirectWith(redirectUri: string, params: Record<string, string>): Response {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  return new Response(null, { status: 302, headers: { location: target.href, 'cache-control': 'no-store' } });
}

function approve(pending: PendingAuth): Response {
  const code = token();
  codes.set(code, { ...pending, expiresAt: now() + 120_000 });
  counters.authorized += 1;
  return redirectWith(pending.redirectUri, { code, state: pending.state, iss: AS_ISSUER });
}

function authorize(req: Request): Response {
  const q = new URL(req.url).searchParams;
  const client = clients.get(q.get('client_id') ?? '');
  if (!client) {
    log('AS', req, 400, 'unknown client');
    return new Response('Unknown client_id. Was the client registered with this mock since it last started?', { status: 400 });
  }
  const redirectUri = q.get('redirect_uri') ?? '';
  if (!client.redirectUris.includes(redirectUri)) {
    log('AS', req, 400, `client=${client.id} redirect_uri not registered`);
    return new Response('redirect_uri is not registered for this client.', { status: 400 });
  }
  if (q.get('response_type') !== 'code') return redirectWith(redirectUri, { error: 'unsupported_response_type', state: q.get('state') ?? '', iss: AS_ISSUER });
  const challenge = q.get('code_challenge') ?? '';
  if (challenge === '' || q.get('code_challenge_method') !== 'S256') {
    log('AS', req, 302, `client=${client.id} no S256 challenge`);
    return redirectWith(redirectUri, { error: 'invalid_request', error_description: 'PKCE S256 required', state: q.get('state') ?? '', iss: AS_ISSUER });
  }
  const pending: PendingAuth = {
    clientId: client.id, redirectUri, challenge, state: q.get('state') ?? '', scope: q.get('scope') ?? SCOPE, resource: q.get('resource'),
  };
  if (AUTO_APPROVE) {
    log('AS', req, 302, `client=${client.id} auto-approved`);
    return approve(pending);
  }
  const requestId = token(12);
  pendingAuths.set(requestId, pending);
  log('AS', req, 200, `client=${client.id} consent page`);
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Mock sign-in</title>
<style>body{font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem}button{font-size:1rem;padding:.5rem 1.25rem;margin-right:.5rem}</style></head>
<body><h1>koda OAuth mock</h1>
<p><strong>${escapeHtml(client.name)}</strong> (<code>${escapeHtml(client.id)}</code>) asks for <code>${escapeHtml(pending.scope)}</code>
${pending.resource ? `on <code>${escapeHtml(pending.resource)}</code>` : ''}.</p>
<form method="post" action="/authorize/decide"><input type="hidden" name="request" value="${requestId}">
<button id="approve" name="decision" value="approve">Approve</button><button id="deny" name="decision" value="deny">Deny</button></form>
</body></html>`;
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function decide(req: Request): Promise<Response> {
  const form = await req.formData();
  const requestId = String(form.get('request') ?? '');
  const pending = pendingAuths.get(requestId);
  pendingAuths.delete(requestId);
  if (!pending) {
    log('AS', req, 400, 'unknown or used request');
    return new Response('This sign-in request is unknown or already answered.', { status: 400 });
  }
  if (form.get('decision') !== 'approve') {
    counters.denied += 1;
    log('AS', req, 302, `client=${pending.clientId} denied`);
    return redirectWith(pending.redirectUri, { error: 'access_denied', state: pending.state, iss: AS_ISSUER });
  }
  log('AS', req, 302, `client=${pending.clientId} approved`);
  return approve(pending);
}

function clientAuth(req: Request, form: URLSearchParams): { id: string; secret: string | null } {
  const basic = /^Basic\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
  if (basic) {
    const [id, secret] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
    return { id: decodeURIComponent(id ?? ''), secret: decodeURIComponent(secret ?? '') };
  }
  return { id: form.get('client_id') ?? '', secret: form.get('client_secret') };
}

function issue(clientId: string, scope: string, grant: string, withRefresh: boolean): Response {
  const access = token();
  accessTokens.set(access, { clientId, scope, grant, expiresAt: now() + ACCESS_TTL_SEC * 1000 });
  counters.tokensIssued += 1;
  const body: Record<string, unknown> = { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_SEC, scope };
  if (withRefresh) {
    const refresh = token();
    refreshTokens.set(refresh, { clientId, scope });
    body.refresh_token = refresh;
  }
  return json(body);
}

async function tokenEndpoint(req: Request): Promise<Response> {
  const form = new URLSearchParams(await req.text());
  const grantType = form.get('grant_type') ?? '';
  const auth = clientAuth(req, form);

  if (grantType === 'client_credentials') {
    if (CC_CLIENT_ID === '' || auth.id !== CC_CLIENT_ID || !safeEqual(auth.secret ?? '', CC_CLIENT_SECRET)) {
      log('AS', req, 401, `client_credentials refused client=${auth.id}`);
      return oauthError('invalid_client', 'client authentication failed', 401);
    }
    counters.clientCredentials += 1;
    log('AS', req, 200, `client=${auth.id} client_credentials`);
    return issue(auth.id, form.get('scope') ?? SCOPE, 'client_credentials', false);
  }

  const client = clients.get(auth.id);
  if (!client) {
    log('AS', req, 401, `unknown client=${auth.id}`);
    return oauthError('invalid_client', 'unknown client', 401);
  }
  if (client.secret !== null && !safeEqual(auth.secret ?? '', client.secret)) {
    log('AS', req, 401, `client=${client.id} bad secret`);
    return oauthError('invalid_client', 'client authentication failed', 401);
  }

  if (grantType === 'authorization_code') {
    const code = form.get('code') ?? '';
    const grant = codes.get(code);
    codes.delete(code); // single use, whatever happens next
    if (!grant || grant.expiresAt <= now() || grant.clientId !== client.id) {
      log('AS', req, 400, `client=${client.id} bad code`);
      return oauthError('invalid_grant', 'code is unknown, used, expired or not this client\'s');
    }
    if ((form.get('redirect_uri') ?? '') !== grant.redirectUri) {
      log('AS', req, 400, `client=${client.id} redirect_uri mismatch`);
      return oauthError('invalid_grant', 'redirect_uri does not match the authorization request');
    }
    const verifier = form.get('code_verifier') ?? '';
    const computed = createHash('sha256').update(verifier).digest('base64url');
    if (verifier === '' || !safeEqual(computed, grant.challenge)) {
      log('AS', req, 400, `client=${client.id} PKCE mismatch`);
      return oauthError('invalid_grant', 'PKCE verification failed');
    }
    log('AS', req, 200, `client=${client.id} authorization_code`);
    return issue(client.id, grant.scope, 'authorization_code', true);
  }

  if (grantType === 'refresh_token') {
    const presented = form.get('refresh_token') ?? '';
    const stored = refreshTokens.get(presented);
    if (!stored || stored.clientId !== client.id) {
      log('AS', req, 400, `client=${client.id} bad refresh token`);
      return oauthError('invalid_grant', 'refresh token is unknown or not this client\'s');
    }
    refreshTokens.delete(presented); // rotate
    counters.refreshed += 1;
    log('AS', req, 200, `client=${client.id} refresh_token`);
    return issue(client.id, stored.scope, 'refresh_token', true);
  }

  log('AS', req, 400, `unsupported grant ${grantType}`);
  return oauthError('unsupported_grant_type', `grant_type ${grantType} is not supported`);
}

async function authServer(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
    log('AS', req, 200);
    return json(authServerMetadata);
  }
  if (req.method === 'POST' && url.pathname === '/register') return register(req);
  if (req.method === 'GET' && url.pathname === '/authorize') return authorize(req);
  if (req.method === 'POST' && url.pathname === '/authorize/decide') return decide(req);
  if (req.method === 'POST' && url.pathname === '/token') return tokenEndpoint(req);
  log('AS', req, 404);
  return json({ error: 'not_found' }, 404);
}

// ---------------------------------------------------------------- listeners

const tlsCert = process.env.TLS_CERT ?? `${import.meta.dir}/certs/server.pem`;
const tlsKey = process.env.TLS_KEY ?? `${import.meta.dir}/certs/server-key.pem`;

Bun.serve({ port: RS_PORT, hostname: '0.0.0.0', fetch: resourceServer });
Bun.serve({ port: AS_PORT, hostname: '0.0.0.0', fetch: authServer, tls: { cert: Bun.file(tlsCert), key: Bun.file(tlsKey) } });

process.stdout.write(`koda-oauth-mock: MCP ${MCP_URL}  AS ${AS_ISSUER}  access TTL ${ACCESS_TTL_SEC}s  auto-approve ${AUTO_APPROVE}  client_credentials ${CC_CLIENT_ID ? 'on' : 'off'}\n`);
