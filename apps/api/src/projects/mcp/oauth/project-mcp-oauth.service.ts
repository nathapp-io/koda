import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { AppException, NotFoundAppException } from '@nathapp/nestjs-common';
import { beginMcpOAuthSignIn } from '@nathapp/nax-agent/mcp';
import { bookkeeping } from '../../../action-context/audit-coverage';
import { InstanceSecurityService } from '../../../auth/two-factor/instance-security.service';
import { ProviderCredentialsService } from '../../../fleet/provider-credentials/provider-credentials.service';
import {
  PROJECT_MCP_OAUTH_REPOSITORY,
  PROJECT_MCP_REPOSITORY,
  type IProjectMcpOAuthRepository,
  type IProjectMcpServerRepository,
  type ProjectMcpOAuthGrant,
  type ProjectMcpServer,
} from '../project-mcp.domain';
import { createMcpOAuthFetch } from './mcp-oauth-fetch';
import {
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_CLIENT_NAME,
  MCP_OAUTH_PENDING_TTL_MS,
  MCP_OAUTH_REQUEST_DEADLINE_MS,
} from './mcp-oauth.constants';

/* ---------------------------------------------------------------------------------------------------------
 * The nax-agent begin seam, declared here.
 *
 * These are the shapes nax-agent's `@nathapp/nax-agent/mcp` entry documents (`McpOAuthConfig`,
 * `McpOAuthEntry`, `McpOAuthPendingSignIn`, `McpOAuthBeginInput`, `McpOAuthBegun`). They are restated
 * rather than imported because that package's declaration files re-export through its own `#src/*`
 * import map, which this app's `moduleResolution: node` cannot follow — the symbols would arrive as
 * `any`, and a hand-written `oauth` payload would then be unchecked. The cast below is the one place the
 * two meet: everything the API builds is checked against these types first.
 * ------------------------------------------------------------------------------------------------------ */

/** What koda asks the authorization server for: the grant, an optional client id and an optional scope. */
export interface McpOAuthSignInSettings {
  grant: ProjectMcpOAuthGrant;
  clientId?: string;
  scope?: string;
}

/** One server's stored sign-in entry, as nax-agent sealed it. `tokens` is the SDK's stored token set. */
export interface McpOAuthStoredEntry {
  url: string;
  issuer?: string;
  clientInformation?: Record<string, unknown>;
  redirectUri?: string;
  tokens?: Record<string, unknown>;
  savedAt: string;
}

/** A begun sign-in waiting for its callback. Secret-grade: it carries the PKCE verifier. */
export interface McpOAuthPendingSignIn {
  serverUrl: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
  clientInformation?: Record<string, unknown>;
  /** The SDK's discovery state; the code exchange cannot run without it. */
  discoveryState: Record<string, unknown>;
}

/** Everything one begin needs. `entry` is the server's current sign-in, when it has one. */
export interface McpOAuthBeginInput {
  serverUrl: string;
  oauth?: McpOAuthSignInSettings;
  redirectUri: string;
  clientName: string;
  /** The host's address-guarded fetch, never the global one. */
  fetch: typeof fetch;
  signal?: AbortSignal;
  entry?: McpOAuthStoredEntry;
}

/** What a begin answers: where the browser goes, and the flow the host binds, expires and stores. */
export interface McpOAuthBegun {
  authorizationUrl: URL;
  pending: McpOAuthPendingSignIn;
}

/** The begin seam, typed as above. nax-agent's own signature is the same one. */
const beginSignIn = beginMcpOAuthSignIn as (input: McpOAuthBeginInput) => Promise<McpOAuthBegun>;

/** The connect a route hands over. `webPublicUrl` is read from config by the route, never from the environment. */
export interface ConnectProjectMcpOAuthInput {
  projectId: string;
  serverId: string;
  /** The user that began the sign-in; the callback refuses a browser signed in as anyone else. */
  startedById: string;
  /** `WEB_PUBLIC_URL`: the sign-in returns to `webPublicUrl` + {@link MCP_OAUTH_CALLBACK_PATH}. */
  webPublicUrl: string | null;
  /** The clock the pending row's expiry is measured from; the system clock unless a test passes one. */
  now?: () => Date;
}

/** The connect answer: the authorization server URL the browser navigates to. */
export interface ProjectMcpOAuthConnectAnswer {
  authorizationUrl: string;
}

/**
 * thread-mcp US-007 — the OAuth sign-in of a project MCP server.
 *
 * The module's OAuth face. {@link connect} begins one browser sign-in and stores the flow it must resume:
 * nax-agent runs the OAuth discovery and builds the authorization URL (through koda's own address-guarded
 * fetch, never the global one), and koda binds the answer to one server, one project and one user, seals it
 * (it carries the PKCE verifier, so it is secret-grade) and expires it after
 * {@link MCP_OAUTH_PENDING_TTL_MS}.
 *
 * The pending row is bookkeeping, not a domain write: beginning a sign-in changes nothing a user can see,
 * the callback and the Disconnect record the entries (`.nax/rules/api-data.md`'s audit-coverage rule), so
 * the insert runs under `bookkeeping('project.mcp-oauth-pending')` and the route records nothing.
 */
@Injectable()
export class ProjectMcpOAuthService {
  private readonly logger = new Logger(ProjectMcpOAuthService.name);

  constructor(
    @Inject(PROJECT_MCP_REPOSITORY) private readonly servers: IProjectMcpServerRepository,
    @Inject(PROJECT_MCP_OAUTH_REPOSITORY) private readonly repository: IProjectMcpOAuthRepository,
    private readonly instanceSecurity: InstanceSecurityService,
    private readonly credentials: ProviderCredentialsService,
  ) {}

  /**
   * Begins one sign-in for a project's server and stores the begun flow.
   *
   * The server is read first, because a `serverId` the project does not hold has no URL to begin against:
   * that is the 404 the settings card cannot have asked for. The web URL is read on every call rather than
   * cached, so an installation that configures it does not need a restart.
   */
  async connect(input: ConnectProjectMcpOAuthInput): Promise<ProjectMcpOAuthConnectAnswer> {
    const server = await this.servers.findByServerId(input.projectId, input.serverId);
    if (server === null) throw new NotFoundAppException({}, 'projects.mcpServerNotFound');

    const grant = server.oauthGrant ?? 'authorization_code';
    if (server.authKind !== 'oauth' || grant !== 'authorization_code') {
      throw new AppException(HttpStatus.BAD_REQUEST, {}, 'projects.mcpOAuthNotInteractive', HttpStatus.BAD_REQUEST);
    }
    this.credentials.assertEnabled();
    const redirectUri = `${this.webPublicUrl(input.webPublicUrl)}${MCP_OAUTH_CALLBACK_PATH}`;
    // The allowlist and the stored entry are independent reads: neither is needed to start the other.
    const [privateHosts, session] = await Promise.all([
      this.instanceSecurity.mcpPrivateHosts(),
      this.repository.findSession(server.id),
    ]);
    const entry = this.openedEntry(session?.encryptedEntry ?? null);

    let begun: McpOAuthBegun;
    try {
      begun = await beginSignIn({
        serverUrl: server.url,
        oauth: signInSettingsOf(server),
        redirectUri,
        clientName: MCP_OAUTH_CLIENT_NAME,
        fetch: createMcpOAuthFetch(privateHosts),
        signal: AbortSignal.timeout(MCP_OAUTH_REQUEST_DEADLINE_MS),
        ...(entry === null ? {} : { entry }),
      });
      if (!(begun.authorizationUrl instanceof URL) || begun.authorizationUrl.protocol !== 'https:') {
        throw new Error('authorization URL protocol refused');
      }
    } catch (error) {
      this.logger.warn(error instanceof Error ? error.message : 'MCP OAuth sign-in begin failed');
      throw new AppException(HttpStatus.BAD_GATEWAY, {}, 'projects.mcpOAuthBeginFailed', HttpStatus.BAD_GATEWAY);
    }

    const now = (input.now ?? utcNow)();
    await bookkeeping('project.mcp-oauth-pending', () =>
      this.repository.createPending({
        state: begun.pending.state,
        serverRowId: server.id,
        projectId: input.projectId,
        startedById: input.startedById,
        encryptedPending: this.credentials.sealSecret(JSON.stringify(begun.pending)).encryptedKey,
        expiresAt: new Date(now.getTime() + MCP_OAUTH_PENDING_TTL_MS),
      }),
    );

    return { authorizationUrl: begun.authorizationUrl.href };
  }

  /**
   * The installation's public web URL, without a trailing slash (`EMAIL_CFG`), or a 503 when it is unset:
   * a sign-in returns to a browser at that URL, and there is no usable default for it.
   *
   * The refusal is raised here rather than in the route so it stays beside the flow it protects: it is the
   * last thing connect needs before it can build a redirect, and it writes nothing.
   */
  private webPublicUrl(configured: string | null): string {
    const url = configured?.trim();
    if (!url) {
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        {},
        'projects.mcpOAuthWebUrlMissing',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return url.endsWith('/') ? url.slice(0, -1) : url;
  }

  /**
   * The stored entry, opened. An entry that cannot be opened is a lost sign-in, never a crash: the begin
   * runs without it, which registers a client afresh on the next authorization-server round trip.
   */
  private openedEntry(encryptedEntry: string | null): McpOAuthStoredEntry | null {
    if (encryptedEntry === null) return null;
    const opened = this.credentials.openSecret(encryptedEntry);
    if (opened === null) return null;
    try {
      return JSON.parse(opened) as McpOAuthStoredEntry;
    } catch {
      return null;
    }
  }
}

/** The system clock. */
const utcNow = (): Date => new Date();

/**
 * The OAuth settings of one server, as nax-agent takes them: the grant, and only the fields the server
 * actually sets — an absent client id or scope is absent, not `undefined`, so the flow's defaults apply.
 */
function signInSettingsOf(server: ProjectMcpServer): McpOAuthSignInSettings {
  return {
    grant: server.oauthGrant ?? 'authorization_code',
    ...(server.oauthClientId === null ? {} : { clientId: server.oauthClientId }),
    ...(server.oauthScope === null ? {} : { scope: server.oauthScope }),
  };
}
