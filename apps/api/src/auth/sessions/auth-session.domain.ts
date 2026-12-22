/**
 * auth-sessions US-001 — the session store's domain contract and its module-private DI token.
 *
 * The domain types are plain shapes: no Prisma model or client type leaves the repository, and the
 * service's callers (login and refresh) see only these. The token is provided and consumed inside
 * `AuthSessionsModule`; it is never exported.
 */

/** The repository's DI token. Module-private: `AuthSessionsModule` exports only the service. */
export const AUTH_SESSION_REPOSITORY = Symbol('AUTH_SESSION_REPOSITORY');

/**
 * Why a session ended. This feature writes `logout`, `reuse` and `user-revoke`; `password-change` and
 * `password-reset` belong to the follow-up `auth-passwords` feature.
 */
export type SessionRevokeReason = 'logout' | 'reuse' | 'password-change' | 'password-reset' | 'user-revoke' | 'two-factor-reset' | 'passkeys-removed';

/** One sign-in as the service sees it. `id` is the refresh JWT's `sid`. */
export interface AuthSessionDomain {
  id: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  /** The device that signed in (auth-sessions US-001), or null when the client presented none. */
  userAgent: string | null;
  /** The address the sign-in came from, or null when none was resolvable. */
  ip: string | null;
  /** When the session was last used: its sign-in time until a rotation moves it. */
  lastActiveAt: Date;
  revokedAt: Date | null;
  revokedReason: SessionRevokeReason | null;
}

/** One issued refresh JWT as the service sees it. `id` is the token's `jti`. */
export interface RefreshTokenDomain {
  id: string;
  sessionId: string;
  createdAt: Date;
  usedAt: Date | null;
  /**
   * auth-passwords US-005: the sha256 hex of the User-Agent that first used this token, or null for a row
   * written before the binding existed. Only a recovery presenting the same hash may re-rotate it.
   */
  usedUaHash: string | null;
}

/** The session `start` writes; `createdAt` stays the column default, which is the login's own time. */
export interface NewAuthSession {
  id: string;
  userId: string;
  expiresAt: Date;
  /**
   * auth-sessions US-001: the client the sign-in presented. `lastActiveAt` is left to the column default,
   * which is the same statement's `now()`, so a new session's last activity is its sign-in time.
   */
  userAgent: string | null;
  ip: string | null;
}

/**
 * A refresh token to insert. `createdAt` is passed by a rotation so the row carries the rotation's
 * explicit `now`; a session start leaves it to the column default.
 */
export interface NewRefreshToken {
  id: string;
  sessionId: string;
  createdAt?: Date;
}
