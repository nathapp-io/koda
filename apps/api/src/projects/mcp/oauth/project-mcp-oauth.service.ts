import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { AppException, NotFoundAppException } from '@nathapp/nestjs-common';
import { beginMcpOAuthSignIn, finishMcpOAuthSignIn } from '@nathapp/nax-agent/mcp';
import { bookkeeping } from '../../../action-context/audit-coverage';
import { AuditRecorder } from '../../../audit/audit-recorder.service';
import type { KodaPrincipal } from '../../../auth/principal/koda-principal.types';
import { InstanceSecurityService } from '../../../auth/two-factor/instance-security.service';
import { ProviderCredentialsService } from '../../../fleet/provider-credentials/provider-credentials.service';
import { PermissionService } from '../../../permissions/permission.service';
import { ProjectAccessService } from '../../project-access.service';
import {
  PROJECT_MCP_OAUTH_REPOSITORY,
  PROJECT_MCP_REPOSITORY,
  type IProjectMcpOAuthRepository,
  type IProjectMcpServerRepository,
  type ProjectMcpOAuthGrant,
  type ProjectMcpOAuthPending,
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
 * The nax-agent sign-in seam, declared here.
 *
 * These are the shapes nax-agent's `@nathapp/nax-agent/mcp` entry documents (`McpOAuthConfig`,
 * `McpOAuthEntry`, `McpOAuthPendingSignIn`, `McpOAuthBeginInput`, `McpOAuthBegun`, `McpOAuthFinishInput`).
 * They are restated rather than imported because that package's declaration files re-export through its own
 * `#src/*` import map, which this app's `moduleResolution: node` cannot follow — the symbols would arrive as
 * `any`, and a hand-written `oauth` payload would then be unchecked. The casts below are the one place the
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

/** One callback's query, as the browser carried it back from the authorization server. */
export interface McpOAuthCallbackQuery {
  code?: string;
  state?: string;
  iss?: string;
  error?: string;
}

/** Everything one finish needs: the flow the callback redeems, and the query it arrived with. */
export interface McpOAuthFinishInput {
  pending: McpOAuthPendingSignIn;
  oauth?: McpOAuthSignInSettings;
  clientName: string;
  callback: McpOAuthCallbackQuery;
  /** The host's address-guarded fetch, never the global one. */
  fetch: typeof fetch;
  signal?: AbortSignal;
  now?: () => Date;
}

/** The begin and the finish seams, typed as above. nax-agent's own signatures are the same ones. */
const beginSignIn = beginMcpOAuthSignIn as (input: McpOAuthBeginInput) => Promise<McpOAuthBegun>;
const finishSignIn = finishMcpOAuthSignIn as (input: McpOAuthFinishInput) => Promise<McpOAuthStoredEntry>;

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
 * Why a callback did not connect the server, from a fixed set (spec §"The callback redirects"): a state that
 * cannot be redeemed, a browser signed in as someone else, a sign-in this user may no longer complete, and a
 * finish the authorization server (or the vault) refused. Never an authorization server's own text.
 */
export type ProjectMcpOAuthCallbackError = 'expired' | 'wrong_user' | 'refused' | 'not_found';

/** The callback a route hands over: the signed-in browser, and the query it came back with. */
export interface FinishProjectMcpOAuthInput {
  /** The browser's principal. The callback only completes the sign-in its own starting user began. */
  principal: KodaPrincipal;
  callback: McpOAuthCallbackQuery;
}

/** Where the callback sends the browser next: a relative `Location`, which the web app resolves itself. */
export interface ProjectMcpOAuthCallbackAnswer {
  location: string;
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
 * {@link finish} redeems that flow (thread-mcp US-009): it takes the pending row, checks the browser and the
 * key, exchanges the code through nax-agent and stores the session it answers, in one audited transaction.
 *
 * The pending row is bookkeeping, not a domain write: beginning or redeeming a sign-in changes nothing a user
 * can see, the session the callback writes records the entry (`.nax/rules/api-data.md`'s audit-coverage rule),
 * so the pending writes run under `bookkeeping('project.mcp-oauth-pending')` and only the session is audited.
 */
@Injectable()
export class ProjectMcpOAuthService {
  private readonly logger = new Logger(ProjectMcpOAuthService.name);

  constructor(
    @Inject(PROJECT_MCP_REPOSITORY) private readonly servers: IProjectMcpServerRepository,
    @Inject(PROJECT_MCP_OAUTH_REPOSITORY) private readonly repository: IProjectMcpOAuthRepository,
    private readonly instanceSecurity: InstanceSecurityService,
    private readonly credentials: ProviderCredentialsService,
    private readonly access: ProjectAccessService,
    private readonly permissions: PermissionService,
    private readonly audit: AuditRecorder,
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
    // Branch review B1: the flow is bound to the endpoint version and the sign-in generation the server had
    // when this call read it. A PATCH (or a Disconnect) that committed while the begin ran makes that binding
    // stale, and `createPending` then stores nothing — the browser was sent to authorize an endpoint the project
    // no longer holds, so there is nothing worth redeeming. The refusal is the begin's own: the sign-in did not
    // begin for the configuration Connect answered, and the caller can simply press it again.
    const stored = await bookkeeping('project.mcp-oauth-pending', () =>
      this.repository.createPending({
        state: begun.pending.state,
        serverRowId: server.id,
        projectId: input.projectId,
        startedById: input.startedById,
        encryptedPending: this.credentials.sealSecret(JSON.stringify(begun.pending)).encryptedKey,
        expiresAt: new Date(now.getTime() + MCP_OAUTH_PENDING_TTL_MS),
        endpointChangedAt: server.endpointChangedAt,
        oauthGeneration: server.oauthGeneration,
      }),
    );
    if (stored === null) {
      this.logger.warn(`MCP OAuth sign-in for server row ${server.id} discarded: its configuration changed during the begin`);
      throw new AppException(HttpStatus.BAD_GATEWAY, {}, 'projects.mcpOAuthBeginFailed', HttpStatus.BAD_GATEWAY);
    }

    return { authorizationUrl: begun.authorizationUrl.href };
  }

  /**
   * Redeems one pending browser sign-in into the server's stored session (thread-mcp US-009).
   *
   * The order is the spec's: the state is taken first, in one statement, so it is redeemed at most once even
   * when two callbacks race for it; then the rows it names are read, the browser is checked against the user who
   * began the sign-in, and the key is asked for again — a person whose `project.mcp.connect` was revoked between
   * Connect and the callback may not complete it. Only then is the code exchanged, through koda's own
   * address-guarded fetch and under {@link MCP_OAUTH_REQUEST_DEADLINE_MS}.
   *
   * A finish the authorization server refused, and a vault that cannot seal, answer the same `refused` redirect:
   * neither writes anything, and neither leaks the authorization server's own text into the URL. Every answer is
   * a relative `Location`; the caller redirects, it never renders.
   *
   * The session and its audit entry are one transaction, so a failed audit leaves no half-connected server.
   */
  async finish(input: FinishProjectMcpOAuthInput): Promise<ProjectMcpOAuthCallbackAnswer> {
    const { callback, principal } = input;
    const state = callback.state;
    // v0.5.7 pre-release review: the take is scoped to the principal that began the sign-in, so a callback opened by
    // anyone else leaves the row in place for its starter instead of spending it.
    const pending =
      state === undefined
        ? null
        : await bookkeeping('project.mcp-oauth-pending', () => this.repository.takePending(state, principal.id));
    if (pending === null) return state === undefined ? { location: failedLocation('expired') } : this.unredeemed(state);
    // Nothing left to name: the browser's home is the only place a state no row answers can be sent.
    if (pending.expiresAt.getTime() <= utcNow().getTime()) return { location: failedLocation('expired') };

    const [server, slug] = await Promise.all([
      this.servers.findByRowId(pending.serverRowId),
      this.access.findSlugById(pending.projectId),
    ]);
    // The server or the project was removed between Connect and this callback: the pending row cascades away
    // with either, so this is that race, and there is no settings page left to name.
    if (server === null || slug === null) return { location: failedLocation('not_found') };

    const refused = (error: ProjectMcpOAuthCallbackError): ProjectMcpOAuthCallbackAnswer => ({
      location: failedSettingsLocation(slug, server.serverId, error),
    });

    if (pending.startedById !== principal.id) return refused('wrong_user');
    const decision = await this.permissions.can(principal, 'project.mcp.connect', {
      projectId: pending.projectId,
    });
    if (!decision.allowed) return refused('not_found');
    // Branch reviews B1 and B4: the sign-in is bound to the configuration it began under, and to the sign-in
    // generation of that moment. Both are compared by value under the server row's lock again below, so a
    // settings PATCH or a Disconnect that commits between this read and the session write still refuses.
    if (!sameBinding(server, pending)) return refused('refused');

    // Branch review B3: the vault can be switched off between Connect and the callback, and `openSecret` refuses
    // with its 503 before it even looks at the ciphertext. A callback that cannot reach its own sealed state is
    // a refused sign-in, exactly like one that does not decrypt: the pending row is already consumed, and the
    // browser is sent to the fixed refusal rather than a 503 it cannot act on.
    let signIn: McpOAuthPendingSignIn | null;
    try {
      signIn = this.openedPending(pending);
    } catch (error) {
      this.logger.warn(error instanceof Error ? error.message : 'MCP OAuth pending sign-in could not be opened');
      return refused('refused');
    }
    if (signIn === null) return refused('refused');

    let entry: McpOAuthStoredEntry;
    try {
      entry = await finishSignIn({
        pending: signIn,
        oauth: signInSettingsOf(server),
        clientName: MCP_OAUTH_CLIENT_NAME,
        callback: callbackOf(callback),
        fetch: createMcpOAuthFetch(await this.instanceSecurity.mcpPrivateHosts()),
        signal: AbortSignal.timeout(MCP_OAUTH_REQUEST_DEADLINE_MS),
      });
    } catch (error) {
      // Deliberately no cause in the redirect, and the message is nax-agent's own redacted one.
      this.logger.warn(error instanceof Error ? error.message : 'MCP OAuth sign-in finish failed');
      return refused('refused');
    }

    const accessToken = accessTokenOf(entry);
    if (accessToken === null) return refused('refused');

    let sealedEntry: string;
    let sealedToken: { encryptedKey: string; fingerprint: string };
    try {
      // The whole entry is stored for the next refresh; the access token alone is what a grant is read from.
      sealedEntry = this.credentials.sealSecret(JSON.stringify(entry)).encryptedKey;
      sealedToken = this.credentials.sealSecret(accessToken);
    } catch (error) {
      this.logger.warn(error instanceof Error ? error.message : 'MCP OAuth sign-in sealing failed');
      return refused('refused');
    }

    const connectedAt = utcNow();
    const connected = await this.audit.audited(
      async () => {
        // Match PATCH's server-row lock ordering: whichever transaction gets this row first wins. If PATCH
        // committed while OAuth was exchanging the code, its newer marker prevents this stale session write —
        // and if a Disconnect committed, the generation it advanced does the same (branch review B4).
        const current = await this.servers.lockByServerId(pending.projectId, server.serverId);
        if (current === null || !sameBinding(current, pending)) return null;
        return this.repository.upsertSession(server.id, {
          status: 'connected',
          encryptedEntry: sealedEntry,
          encryptedAccessToken: sealedToken.encryptedKey,
          accessTokenFingerprint: sealedToken.fingerprint,
          accessTokenExpiresAt: accessTokenExpiryOf(entry),
          lastError: null,
          connectedById: principal.id,
          connectedAt,
        });
      },
      (result) => result === null ? [] : [{
        key: 'project.mcp.connect',
        resourceType: 'project_mcp_server',
        resourceId: server.id,
        projectId: pending.projectId,
        summary: `connected oauth for mcp server ${server.serverId}`,
      }],
    );
    if (connected === null) return refused('refused');

    return { location: connectedLocation(slug, server.serverId) };
  }

  /**
   * The answer for a state this principal could not take: `wrong_user` on the server's settings page when a live
   * row began by someone else holds it (the row is left untouched), else the fixed expired location.
   */
  private async unredeemed(state: string): Promise<ProjectMcpOAuthCallbackAnswer> {
    const held = await this.repository.findPending(state);
    if (held === null || held.expiresAt.getTime() <= utcNow().getTime()) return { location: failedLocation('expired') };
    const [server, slug] = await Promise.all([
      this.servers.findByRowId(held.serverRowId),
      this.access.findSlugById(held.projectId),
    ]);
    if (server === null || slug === null) return { location: failedLocation('not_found') };
    return { location: failedSettingsLocation(slug, server.serverId, 'wrong_user') };
  }

  /**
   * Removes koda's OAuth state for a project server. The audited transaction makes the sign-in generation advance,
   * session deletion, pending cleanup and its audit entry atomic; when there was no session, pending cleanup is
   * bookkeeping only.
   *
   * Branch review B4: the generation is advanced in every case, first in the transaction. A callback that already
   * redeemed its pending row and is exchanging the code reads that generation under the server row's lock before
   * it upserts, so it refuses instead of reconnecting a server this call just disconnected. Taking the server row
   * first is also the order the callback takes it, so a Disconnect and a finishing callback cannot deadlock.
   */
  async disconnect(projectId: string, serverId: string): Promise<void> {
    const server = await this.servers.findByServerId(projectId, serverId);
    if (server === null) throw new NotFoundAppException({}, 'projects.mcpServerNotFound');

    const deletedSession = await this.audit.audited(
      async () => {
        // The fence first, so the server row is locked before the session row — the order the callback takes.
        // Bookkeeping, because a generation counter is not a domain write: the entry below describes the session
        // this call removed, and a Disconnect of a server with no session removes nothing at all.
        await bookkeeping('project.mcp-oauth-pending', () => this.servers.bumpOAuthGeneration(server.id));
        const deleted = await this.repository.deleteSession(server.id);
        if (deleted) await this.repository.deletePendingForServer(server.id);
        return deleted;
      },
      (deleted) => deleted ? [{
        key: 'project.mcp.connect',
        resourceType: 'project_mcp_server',
        resourceId: server.id,
        projectId,
        summary: `disconnected oauth for mcp server ${server.serverId}`,
      }] : [],
    );

    if (!deletedSession) {
      await bookkeeping('project.mcp-oauth-pending', () => this.repository.deletePendingForServer(server.id));
    }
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

  /**
   * The pending sign-in a callback redeemed, opened. It carries the PKCE verifier, so the column is ciphertext;
   * a row that cannot be opened or no longer holds a flow is a lost sign-in, never a crash.
   */
  private openedPending(pending: ProjectMcpOAuthPending): McpOAuthPendingSignIn | null {
    const opened = this.credentials.openSecret(pending.encryptedPending);
    if (opened === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(opened);
    } catch {
      return null;
    }
    return isPendingSignIn(parsed) ? parsed : null;
  }
}

/** The system clock. */
const utcNow = (): Date => new Date();

/**
 * Branch reviews B1 and B4: whether a server still holds the configuration and the sign-in generation the
 * pending row was begun under. Timestamps compare by value, so a marker the settings PATCH rewrote is a
 * difference — and because the row is read under `FOR UPDATE` at the write, the comparison cannot pass on a
 * snapshot taken before the edit committed.
 */
function sameBinding(server: ProjectMcpServer, pending: ProjectMcpOAuthPending): boolean {
  const current = server.endpointChangedAt?.getTime() ?? null;
  const captured = pending.endpointChangedAt?.getTime() ?? null;
  return current === captured && server.oauthGeneration === pending.oauthGeneration;
}

/** Whether a parsed pending row holds the flow nax-agent needs to exchange the code. */
function isPendingSignIn(value: unknown): value is McpOAuthPendingSignIn {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const flow = value as Record<string, unknown>;
  return (
    typeof flow['serverUrl'] === 'string' &&
    typeof flow['redirectUri'] === 'string' &&
    typeof flow['state'] === 'string' &&
    typeof flow['codeVerifier'] === 'string' &&
    typeof flow['discoveryState'] === 'object' &&
    flow['discoveryState'] !== null
  );
}

/**
 * The query a finish takes: only the fields the browser actually carried, so an absent `error` is absent rather
 * than `undefined` (nax-agent reads `callback.error` and `callback.code` directly).
 */
function callbackOf(callback: McpOAuthCallbackQuery): McpOAuthCallbackQuery {
  return {
    ...(callback.code === undefined ? {} : { code: callback.code }),
    ...(callback.state === undefined ? {} : { state: callback.state }),
    ...(callback.iss === undefined ? {} : { iss: callback.iss }),
    ...(callback.error === undefined ? {} : { error: callback.error }),
  };
}

/** The access token of a finished entry, or null when the authorization server issued none this app can use. */
function accessTokenOf(entry: McpOAuthStoredEntry): string | null {
  const token = entry.tokens?.['access_token'];
  return typeof token === 'string' && token.length > 0 ? token : null;
}

/**
 * When the stored access token expires: `savedAt` plus the SDK's `expires_in` seconds, or null when the
 * authorization server named no lifetime — the session then has no expiry, and every read treats it as current.
 */
function accessTokenExpiryOf(entry: McpOAuthStoredEntry): Date | null {
  const expiresIn = entry.tokens?.['expires_in'];
  const savedAt = Date.parse(entry.savedAt);
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || Number.isNaN(savedAt)) return null;
  return new Date(savedAt + expiresIn * 1000);
}

/** `/?mcpOAuth=failed&mcpOAuthError=<error>`: the browser's home, for a sign-in with no project left to name. */
function failedLocation(error: ProjectMcpOAuthCallbackError): string {
  return `/?mcpOAuth=failed&mcpOAuthError=${error}`;
}

/** `/<slug>/settings?tab=project&mcpOAuth=connected&mcpServer=<serverId>`. */
function connectedLocation(slug: string, serverId: string): string {
  return `/${encodeURIComponent(slug)}/settings?tab=project&mcpOAuth=connected&mcpServer=${encodeURIComponent(serverId)}`;
}

/** `/<slug>/settings?tab=project&mcpOAuth=failed&mcpOAuthError=<error>&mcpServer=<serverId>`. */
function failedSettingsLocation(
  slug: string,
  serverId: string,
  error: ProjectMcpOAuthCallbackError,
): string {
  return `/${encodeURIComponent(slug)}/settings?tab=project&mcpOAuth=failed&mcpOAuthError=${error}&mcpServer=${encodeURIComponent(serverId)}`;
}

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
