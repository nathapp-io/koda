import { Inject, Injectable, Logger } from '@nestjs/common';
import { mintMcpClientCredentialsToken, refreshMcpOAuthSession } from '@nathapp/nax-agent/mcp';
import { bookkeeping } from '../../../action-context/audit-coverage';
import { InstanceSecurityService } from '../../../auth/two-factor/instance-security.service';
import { ProviderCredentialsService } from '../../../fleet/provider-credentials/provider-credentials.service';
import {
  PROJECT_MCP_OAUTH_REPOSITORY, PROJECT_MCP_REPOSITORY,
  type IProjectMcpOAuthRepository, type IProjectMcpServerRepository, type ProjectMcpOAuthGrantOutcome, type ProjectMcpOAuthSession,
  type ProjectMcpServer,
} from '../project-mcp.domain';
import type { McpOAuthSignInSettings, McpOAuthStoredEntry } from './project-mcp-oauth.service';
import { createMcpOAuthFetch } from './mcp-oauth-fetch';
import {
  MCP_OAUTH_ATTEMPT_MIN_INTERVAL_MS, MCP_OAUTH_CLIENT_NAME,
  MCP_OAUTH_REFRESH_MARGIN_MS, MCP_OAUTH_REQUEST_DEADLINE_MS,
} from './mcp-oauth.constants';

/** Typed seam: nax-agent's declarations use a #src import map that this app's node resolution cannot follow. */
interface McpOAuthRefreshInput {
  serverUrl: string;
  oauth?: McpOAuthSignInSettings;
  entry: McpOAuthStoredEntry;
  clientName: string;
  fetch: typeof fetch;
  signal?: AbortSignal;
  now?: () => Date;
}
const refreshSession = refreshMcpOAuthSession as (input: McpOAuthRefreshInput) => Promise<McpOAuthStoredEntry>;

/** The `client_credentials` seam, typed the same way: the secret is the vault key, never an environment value. */
interface McpClientCredentialsInput {
  clientId: string;
  clientSecret: string;
  issuer: string;
  scope?: string;
  serverUrl: string;
  fetch: typeof fetch;
  signal?: AbortSignal;
  now?: () => Date;
}
/** Only the access token and its expiry leave nax-agent: no secret, no client registration, nothing cached. */
interface McpMintedToken {
  accessToken: string;
  expiresAt?: Date;
}
const mintToken = mintMcpClientCredentialsToken as (input: McpClientCredentialsInput) => Promise<McpMintedToken>;
const utcNow = () => new Date();

/** On-demand, database-serialized refresh and mint. Tokens are never cached across calls or API instances. */
@Injectable()
export class ProjectMcpOAuthTokens {
  private readonly logger = new Logger(ProjectMcpOAuthTokens.name);

  constructor(
    @Inject(PROJECT_MCP_REPOSITORY) private readonly servers: IProjectMcpServerRepository,
    @Inject(PROJECT_MCP_OAUTH_REPOSITORY) private readonly repository: IProjectMcpOAuthRepository,
    private readonly instanceSecurity: InstanceSecurityService,
    private readonly credentials: ProviderCredentialsService,
  ) {}

  /** Read the current usable grant without refreshing, minting, or changing session state. */
  async currentGrant(projectId: string, serverId: string, now: Date): Promise<ProjectMcpOAuthGrantOutcome> {
    const server = await this.servers.findByServerId(projectId, serverId);
    if (server === null || server.authKind !== 'oauth') return { kind: 'not_oauth' };

    const session = await this.repository.findSession(server.id);
    if (session === null) {
      return (server.oauthGrant ?? 'authorization_code') === 'authorization_code'
        ? { kind: 'sign_in_required' }
        : { kind: 'none' };
    }
    if (session.status === 'sign_in_required') return { kind: 'sign_in_required' };
    if (session.encryptedAccessToken === null || session.accessTokenFingerprint === null) return { kind: 'none' };

    const key = this.open(session.encryptedAccessToken);
    if (key === null) return { kind: 'sign_in_required' };
    if (session.accessTokenExpiresAt !== null
      && session.accessTokenExpiresAt.getTime() <= now.getTime() + MCP_OAUTH_REFRESH_MARGIN_MS) {
      return { kind: 'none' };
    }
    return {
      kind: 'token', key, expiresAt: session.accessTokenExpiresAt, fingerprint: session.accessTokenFingerprint,
    };
  }

  /** Best-effort sync pre-pass: neither OAuth failures nor storage failures may crash a runner's sync. */
  async ensureFresh(projectId: string, serverId: string, refusedFingerprint?: string, now = utcNow): Promise<void> {
    try {
      const server = await this.servers.findByServerId(projectId, serverId);
      if (server === null || server.authKind !== 'oauth') return;
      if ((server.oauthGrant ?? 'authorization_code') === 'client_credentials') {
        await this.mintGrant(projectId, server, refusedFingerprint, now);
        return;
      }
      await this.refreshGrant(server, refusedFingerprint, now);
    } catch {
      // No exception text: a downstream exception may contain token-request credentials.
      this.logger.warn('MCP OAuth token could not be brought up to date');
    }
  }

  /**
   * The `authorization_code` half: a person signed in once, and the stored entry is what renews the token.
   *
   * Nothing is refreshed for a server with no session or one that needs a sign-in: only a human can answer
   * that, so the sync pre-pass leaves it alone until a Connect does.
   */
  private async refreshGrant(server: ProjectMcpServer, refusedFingerprint: string | undefined, now: () => Date): Promise<void> {
    const session = await this.repository.findSession(server.id);
    if (session === null || session.status === 'sign_in_required') return;
    if (this.canKeep(session, refusedFingerprint, now())) return;

    // lockSession opens the sanctioned withTransaction(timeout: 15000), holding FOR UPDATE until commit.
    // Every write, including attempts, refusals and unreadable state, is runner bookkeeping.
    await bookkeeping('runner.mcp-oauth-token', () => this.repository.lockSession(server.id, async (locked) => {
      const current = await this.servers.findByRowId(server.id);
      if (current === null || current.endpointChangedAt?.getTime() !== server.endpointChangedAt?.getTime()) return;
      if (locked === null || locked.status === 'sign_in_required') return;
      const attemptedAt = now();
      if (this.canKeep(locked, refusedFingerprint, attemptedAt)) return;

      const entry = this.openEntry(locked.encryptedEntry);
      if (entry === null || !this.tokenReadable(locked)) {
        await this.invalidate(server.id, 'unreadable');
        return;
      }
      await this.repository.upsertSession(server.id, { lastAttemptAt: attemptedAt });
      const signal = AbortSignal.timeout(MCP_OAUTH_REQUEST_DEADLINE_MS);
      let replacement: McpOAuthStoredEntry;
      try {
        replacement = await refreshSession({
          serverUrl: current.url,
          oauth: {
            grant: current.oauthGrant ?? 'authorization_code',
            ...(current.oauthClientId === null ? {} : { clientId: current.oauthClientId }),
            ...(current.oauthScope === null ? {} : { scope: current.oauthScope }),
          },
          entry,
          clientName: MCP_OAUTH_CLIENT_NAME,
          fetch: createMcpOAuthFetch(await this.instanceSecurity.mcpPrivateHosts()),
          signal,
          now,
        });
      } catch {
        // nax-agent reduces *all* failures to auth-required. Only our deadline proves a transient lapse.
        if (!signal.aborted) await this.invalidate(server.id, 'refresh_refused');
        return;
      }
      // Also discard a late success: an elapsed deadline must not replace the prior token or status.
      if (signal.aborted) return;
      const accessToken = replacement.tokens?.['access_token'];
      if (typeof accessToken !== 'string' || accessToken.length === 0) {
        await this.invalidate(server.id, 'refresh_refused');
        return;
      }
      let encryptedEntry: string;
      let sealed: { encryptedKey: string; fingerprint: string };
      try {
        encryptedEntry = this.credentials.sealSecret(JSON.stringify(replacement)).encryptedKey;
        sealed = this.credentials.sealSecret(accessToken);
      } catch {
        await this.invalidate(server.id, 'unreadable');
        return;
      }
      await this.repository.upsertSession(server.id, {
        encryptedEntry,
        encryptedAccessToken: sealed.encryptedKey,
        accessTokenFingerprint: sealed.fingerprint,
        accessTokenExpiresAt: expiryOf(replacement),
        status: 'connected', lastError: null, lastRefreshAt: now(),
      });
    }));
  }

  /**
   * thread-mcp US-013 — the `client_credentials` half: no human signs in, so koda mints with the project's
   * issued vault key `mcp-<serverId>` as the client secret.
   *
   * The secret is read before anything is written, so a server the vault holds no usable key for gets no
   * mint and — on a server that never had a session — no session row either (spec §"`client_credentials` with
   * no vault secret: no mint"). A server that has no session yet gets a tokenless `sign_in_required` row
   * first, because the lock is taken *on that row*: two callers then serialise and the second one re-reads,
   * and reuses, what the first minted.
   *
   * A refusal marks the session `sign_in_required` with `client_credentials_refused` and clears the token; a
   * fired local deadline changes nothing but the attempt stamp, so a slow authorization server is not read
   * as a wrong secret.
   */
  private async mintGrant(
    projectId: string,
    server: ProjectMcpServer,
    refusedFingerprint: string | undefined,
    now: () => Date,
  ): Promise<void> {
    const clientSecret = await this.clientSecret(projectId, server);
    if (clientSecret === null) return;
    // Validation requires both for a `client_credentials` server; a row without them cannot be minted for.
    if (server.oauthClientId === null || server.oauthIssuer === null) return;

    const session = await this.repository.findSession(server.id);
    if (session !== null && this.mintPaused(session, refusedFingerprint, now())) return;
    if (session === null) {
      // Insert-if-absent, never an upsert: a caller racing another caller's first mint must not put the session
      // that mint just wrote back into `sign_in_required`.
      await bookkeeping('runner.mcp-oauth-token', () => this.repository.createSessionIfAbsent(server.id));
    }

    await bookkeeping('runner.mcp-oauth-token', () => this.repository.lockSession(server.id, async (locked) => {
      // Settings are re-read under the lock (spec §"Settings are re-read inside the lock"): a PATCH that moved
      // the endpoint while this call waited means the mint belongs to an endpoint the project no longer holds.
      const current = await this.servers.findByRowId(server.id);
      if (current === null || current.endpointChangedAt?.getTime() !== server.endpointChangedAt?.getTime()) return;
      if (locked === null) return;
      // The per-lock fork, so no narrowing from the first read above is trusted: a settings write may have
      // emptied the client id or the issuer, and a mint without both must not be attempted.
      if (current.oauthClientId === null || current.oauthIssuer === null) return;
      const clientId = current.oauthClientId;
      const issuer = current.oauthIssuer;
      const attemptedAt = now();
      if (this.mintPaused(locked, refusedFingerprint, attemptedAt)) return;
      if (!this.tokenReadable(locked)) {
        await this.invalidate(server.id, 'unreadable');
        return;
      }
      await this.repository.upsertSession(server.id, { lastAttemptAt: attemptedAt });
      const signal = AbortSignal.timeout(MCP_OAUTH_REQUEST_DEADLINE_MS);
      let minted: McpMintedToken;
      try {
        minted = await mintToken({
          clientId,
          clientSecret,
          issuer,
          ...(current.oauthScope === null ? {} : { scope: current.oauthScope }),
          serverUrl: current.url,
          fetch: createMcpOAuthFetch(await this.instanceSecurity.mcpPrivateHosts()),
          signal,
          now,
        });
      } catch {
        // nax-agent reduces every refusal to auth-required. Only our own deadline proves a transient lapse.
        if (!signal.aborted) await this.invalidate(server.id, 'client_credentials_refused');
        return;
      }
      // Also discard a late success: an elapsed deadline must not replace the prior token or status.
      if (signal.aborted) return;
      const accessToken = minted.accessToken;
      if (typeof accessToken !== 'string' || accessToken.length === 0) {
        await this.invalidate(server.id, 'client_credentials_refused');
        return;
      }
      let sealed: { encryptedKey: string; fingerprint: string };
      try {
        sealed = this.credentials.sealSecret(accessToken);
      } catch {
        await this.invalidate(server.id, 'unreadable');
        return;
      }
      await this.repository.upsertSession(server.id, {
        encryptedAccessToken: sealed.encryptedKey,
        accessTokenFingerprint: sealed.fingerprint,
        accessTokenExpiresAt: minted.expiresAt ?? null,
        status: 'connected', lastError: null, lastRefreshAt: now(),
      });
    }));
  }

  /**
   * The plaintext of the project's vault key `mcp-<serverId>`, or null when the vault is off, holds no active
   * key for that server, or the stored ciphertext cannot be opened: in every one of those the authorization
   * server must not be asked, because there is no secret to prove koda's identity with.
   */
  private async clientSecret(projectId: string, server: ProjectMcpServer): Promise<string | null> {
    const credential = await this.credentials.resolve({
      projectId,
      repoId: null,
      providerId: `mcp-${server.serverId}`,
    });
    if (credential === null) return null;
    return this.credentials.issueKey(credential);
  }

  /**
   * Whether this call must leave the stored token alone: it is still usable, or the attempt throttle is closed.
   *
   * Two cases wait for `lastAttemptAt` to be at least `MCP_OAUTH_ATTEMPT_MIN_INTERVAL_MS` old — a forced
   * re-mint of a token that is not yet within the refresh margin, and any retry on a session that needs a
   * sign-in — so a runner repeating a fingerprint, or a wrong client secret, costs the authorization server at
   * most one request per interval per server.
   */
  private mintPaused(session: ProjectMcpOAuthSession, refused: string | undefined, now: Date): boolean {
    if (session.status === 'sign_in_required') return withinAttemptInterval(session.lastAttemptAt, now);
    if (session.encryptedAccessToken === null || session.accessTokenFingerprint === null) return false;
    if (!this.tokenReadable(session)) return false;
    const expiresAt = session.accessTokenExpiresAt;
    if (expiresAt !== null && expiresAt.getTime() <= now.getTime() + MCP_OAUTH_REFRESH_MARGIN_MS) return false;
    if (session.accessTokenFingerprint !== refused) return true;
    return withinAttemptInterval(session.lastAttemptAt, now);
  }

  /** Reuse and forced-attempt throttle are checked both before and after waiting for the row lock. */
  private canKeep(session: ProjectMcpOAuthSession, refused: string | undefined, now: Date): boolean {
    if (this.openEntry(session.encryptedEntry) === null || !this.tokenReadable(session) || session.encryptedAccessToken === null || session.accessTokenFingerprint === null) return false;
    const fresh = session.accessTokenExpiresAt === null || session.accessTokenExpiresAt.getTime() > now.getTime() + MCP_OAUTH_REFRESH_MARGIN_MS;
    if (!fresh) return false;
    if (session.accessTokenFingerprint !== refused) return true;
    return withinAttemptInterval(session.lastAttemptAt, now);
  }

  private tokenReadable(session: ProjectMcpOAuthSession): boolean {
    if (session.encryptedAccessToken === null) return true; // No token yet: the entry may still refresh.
    return this.open(session.encryptedAccessToken) !== null;
  }

  private open(ciphertext: string): string | null {
    try { return this.credentials.openSecret(ciphertext); } catch { return null; }
  }

  private openEntry(ciphertext: string | null): McpOAuthStoredEntry | null {
    if (ciphertext === null) return null;
    const plaintext = this.open(ciphertext);
    if (plaintext === null) return null;
    try {
      const entry: unknown = JSON.parse(plaintext);
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
      const fields = entry as Record<string, unknown>;
      if (typeof fields['url'] !== 'string' || typeof fields['savedAt'] !== 'string') return null;
      return entry as McpOAuthStoredEntry;
    } catch { return null; }
  }

  private async invalidate(
    serverRowId: string,
    lastError: 'unreadable' | 'refresh_refused' | 'client_credentials_refused',
  ): Promise<void> {
    await this.repository.upsertSession(serverRowId, {
      status: 'sign_in_required', lastError,
      encryptedEntry: null, encryptedAccessToken: null, accessTokenFingerprint: null, accessTokenExpiresAt: null,
    });
  }
}

/** Whether the last attempt is younger than the interval, so a forced attempt or a retry must wait. */
function withinAttemptInterval(lastAttemptAt: Date | null, now: Date): boolean {
  return lastAttemptAt !== null && now.getTime() - lastAttemptAt.getTime() < MCP_OAUTH_ATTEMPT_MIN_INTERVAL_MS;
}

/** OAuth lifetimes are seconds from savedAt, not from the time a caller happened to read the entry. */
function expiryOf(entry: McpOAuthStoredEntry): Date | null {
  const seconds = entry.tokens?.['expires_in'];
  const savedAt = Date.parse(entry.savedAt);
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || Number.isNaN(savedAt)) return null;
  const expiry = new Date(savedAt + seconds * 1000);
  return Number.isNaN(expiry.getTime()) ? null : expiry;
}
