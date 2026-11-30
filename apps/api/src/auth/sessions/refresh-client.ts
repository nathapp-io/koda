import { createHash } from 'node:crypto';
import { getClientIp } from '@nathapp/nestjs-common';

export interface RefreshClient {
  uaHash: string;
  ip: string | null;
}

/**
 * The little of a request this module reads.
 *
 * There is deliberately no `ip` field: Fastify's `req.ip` is the socket peer and never honours the
 * trusted-proxy list, because `createFastifyAdapter()` configures no `trustProxy` — behind the Nuxt
 * proxy it named the web container. The address comes from `getClientIp`, the resolver and list the
 * throttler already uses (and the peer it falls back to is `socket.remoteAddress`).
 */
export interface RefreshRequestLike {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
}

/** The client a refresh presents: the User-Agent hash and the address the trusted-proxy resolver reports. */
export function refreshClientFrom(req: RefreshRequestLike): RefreshClient {
  const userAgent = req.headers['user-agent'];
  // A repeated header arrives as an array; the first value is the client's.
  return refreshClientOf(Array.isArray(userAgent) ? userAgent[0] : userAgent, getClientIp(req));
}

export function refreshClientOf(userAgent: string | undefined, ip: string | undefined): RefreshClient {
  return {
    uaHash: createHash('sha256').update(userAgent ?? '').digest('hex'),
    ip: ip || null,
  };
}

/**
 * The client a *session* records (auth-sessions US-001): the raw User-Agent and the address, so a user
 * can be shown which device a session belongs to.
 *
 * It is deliberately not the `RefreshClient` above: a refresh only needs the hash (a recovery must
 * present the same one), and a hash cannot be displayed. `userAgent` is bounded, because a header is
 * client input of unbounded length, and an absent, empty or non-resolvable value is stored as `null`
 * rather than as an empty string, so "no device" has one representation.
 */
export interface SessionClient {
  userAgent: string | null;
  ip: string | null;
}

/** How much of a User-Agent a session keeps: enough for a browser string, bounded for the column. */
export const SESSION_USER_AGENT_MAX = 512;

/** The client a sign-in records: the bounded User-Agent and the trusted-proxy-resolved address. */
export function sessionClientFrom(req: RefreshRequestLike): SessionClient {
  const userAgent = req.headers['user-agent'];
  // A repeated header arrives as an array; the first value is the client's.
  const presented = Array.isArray(userAgent) ? userAgent[0] : userAgent;
  const ip = getClientIp(req);
  return {
    userAgent: presented ? presented.slice(0, SESSION_USER_AGENT_MAX) : null,
    ip: ip || null,
  };
}
