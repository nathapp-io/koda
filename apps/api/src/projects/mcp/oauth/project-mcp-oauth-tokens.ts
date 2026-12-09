import { Inject, Injectable, Logger } from '@nestjs/common';
import { refreshMcpOAuthSession } from '@nathapp/nax-agent/mcp';
import { bookkeeping } from '../../../action-context/audit-coverage';
import { InstanceSecurityService } from '../../../auth/two-factor/instance-security.service';
import { ProviderCredentialsService } from '../../../fleet/provider-credentials/provider-credentials.service';
import {
  PROJECT_MCP_OAUTH_REPOSITORY, PROJECT_MCP_REPOSITORY,
  type IProjectMcpOAuthRepository, type IProjectMcpServerRepository, type ProjectMcpOAuthSession,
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
const utcNow = () => new Date();

/** On-demand, database-serialized refresh. Tokens are never cached across calls or API instances. */
@Injectable()
export class ProjectMcpOAuthTokens {
  private readonly logger = new Logger(ProjectMcpOAuthTokens.name);

  constructor(
    @Inject(PROJECT_MCP_REPOSITORY) private readonly servers: IProjectMcpServerRepository,
    @Inject(PROJECT_MCP_OAUTH_REPOSITORY) private readonly repository: IProjectMcpOAuthRepository,
    private readonly instanceSecurity: InstanceSecurityService,
    private readonly credentials: ProviderCredentialsService,
  ) {}

  /** Best-effort sync pre-pass: neither OAuth failures nor storage failures may crash a runner's sync. */
  async ensureFresh(projectId: string, serverId: string, refusedFingerprint?: string, now = utcNow): Promise<void> {
    try {
      const server = await this.servers.findByServerId(projectId, serverId);
      if (server === null || server.authKind !== 'oauth' || (server.oauthGrant ?? 'authorization_code') !== 'authorization_code') return;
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
    } catch {
      // No exception text: a downstream exception may contain token-request credentials.
      this.logger.warn('MCP OAuth refresh could not complete');
    }
  }

  /** Reuse and forced-attempt throttle are checked both before and after waiting for the row lock. */
  private canKeep(session: ProjectMcpOAuthSession, refused: string | undefined, now: Date): boolean {
    if (this.openEntry(session.encryptedEntry) === null || !this.tokenReadable(session) || session.encryptedAccessToken === null || session.accessTokenFingerprint === null) return false;
    const fresh = session.accessTokenExpiresAt === null || session.accessTokenExpiresAt.getTime() > now.getTime() + MCP_OAUTH_REFRESH_MARGIN_MS;
    if (!fresh) return false;
    if (session.accessTokenFingerprint !== refused) return true;
    return session.lastAttemptAt !== null && now.getTime() - session.lastAttemptAt.getTime() < MCP_OAUTH_ATTEMPT_MIN_INTERVAL_MS;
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

  private async invalidate(serverRowId: string, lastError: 'unreadable' | 'refresh_refused'): Promise<void> {
    await this.repository.upsertSession(serverRowId, {
      status: 'sign_in_required', lastError,
      encryptedEntry: null, encryptedAccessToken: null, accessTokenFingerprint: null, accessTokenExpiresAt: null,
    });
  }
}

/** OAuth lifetimes are seconds from savedAt, not from the time a caller happened to read the entry. */
function expiryOf(entry: McpOAuthStoredEntry): Date | null {
  const seconds = entry.tokens?.['expires_in'];
  const savedAt = Date.parse(entry.savedAt);
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || Number.isNaN(savedAt)) return null;
  const expiry = new Date(savedAt + seconds * 1000);
  return Number.isNaN(expiry.getTime()) ? null : expiry;
}
