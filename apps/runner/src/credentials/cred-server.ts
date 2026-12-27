// apps/runner/src/credentials/cred-server.ts
import { chmod, lstat, rename, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { newSocketToken, removeSocketToken, stagingPathFor, tokenMatches, writeSocketToken } from './socket-token';

export type CredentialReply =
  | { ok: true; username: string; token: string; expiresAt: string; protocol: string; host: string }
  | { ok: false; reason: string };

/**
 * US-008: what a provider-key socket answers for one provider. `expiresAt` is epoch milliseconds (the sync wire
 * carries ISO); `account` is the nax account label the key is stored under.
 */
export type ProviderReply =
  | { ok: true; key: string; expiresAt: number; account: string }
  | { ok: false; reason: 'none' | 'revoked' | 'error' | 'bad request' };

/** What a provider-key socket answers for one named secret. `value` is secret: never logged or put in an error. */
export type SecretReply =
  | { ok: true; value: string }
  | { ok: false; reason: 'none' | 'error' | 'bad request' };

/**
 * D79: a request is the socket's token (64 bytes), a space, then `get\n` (4), `provider <id>\n` (at most 58) or
 * `secret <name>\n` (at most 136); anything this long without a newline is not a client of ours.
 */
export const MAX_REQUEST_BYTES = 256;

/** A nax provider id (spec US-006): the same rule the API validates a request with. */
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,47}$/;

/** The name of a secret nax may ask for. */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const PROVIDER_PREFIX = 'provider ';
const SECRET_PREFIX = 'secret ';

/**
 * The connection a request line arrives on. A `node:net` Socket satisfies it, and so does a test's stand-in: the line
 * protocol is the part worth testing, and a nax sandbox forbids binding a socket at all.
 */
export interface RequestSocket {
  setEncoding(encoding: 'utf8'): void;
  on(event: 'error' | 'data', listener: (chunk: string) => void): unknown;
  end(reply: string): unknown;
}

interface Replies<T> {
  readonly badRequest: T;
  readonly error: T;
}

/**
 * One request line in, one JSON reply line out (D79). `request` answers a line or returns null when the line is not
 * one this socket speaks; a rejection answers `error` and never the error's message: it could carry a token.
 */
export function serveRequest<T>(socket: RequestSocket, request: (line: string) => Promise<T> | null, replies: Replies<T>): void {
  let buffered = '';
  let received = false;   // US-006: the request line is settled (dispatched or refused); later chunks are not ours
  let answered = false;
  const answer = (value: T): void => {
    if (answered) return;
    answered = true;
    socket.end(`${JSON.stringify(value)}\n`);
  };
  socket.setEncoding('utf8');
  socket.on('error', () => undefined);   // a client that hangs up early is not our problem
  socket.on('data', (chunk: string) => {
    // The receipt fence is separate from the answered one: a reply still pending must not let a second line dispatch
    // another request, nor buffer chunks nothing will ever read (US-006).
    if (received) return;
    buffered += chunk;
    const newline = buffered.indexOf('\n');
    if (newline < 0) {
      if (Buffer.byteLength(buffered, 'utf8') > MAX_REQUEST_BYTES) {
        received = true;
        buffered = '';
        answer(replies.badRequest);
      }
      return;
    }
    received = true;
    const line = buffered.slice(0, newline).trim();
    buffered = '';
    const pending = request(line);
    if (pending === null) {
      answer(replies.badRequest);
      return;
    }
    pending.then(answer, () => answer(replies.error));
  });
}

type CredentialReplies = Replies<CredentialReply>;
type ProviderReplies = Replies<ProviderReply>;

const CREDENTIAL_REPLIES: CredentialReplies = { badRequest: { ok: false, reason: 'bad request' }, error: { ok: false, reason: 'error' } };
const PROVIDER_REPLIES: ProviderReplies = { badRequest: { ok: false, reason: 'bad request' }, error: { ok: false, reason: 'error' } };

/** What follows the socket's token on a request line, or null when the line does not start with that token. */
function afterToken(line: string, token: string): string | null {
  const space = line.indexOf(' ');
  return space > 0 && tokenMatches(token, line.slice(0, space)) ? line.slice(space + 1) : null;
}

/** The git-only protocol (D79): `<token> get\n` and nothing else. */
export function serveCredentialRequests(socket: RequestSocket, token: string, reply: () => Promise<CredentialReply>): void {
  serveRequest(socket, (line) => (afterToken(line, token) === 'get' ? reply() : null), CREDENTIAL_REPLIES);
}

/**
 * US-008: `<token> provider <providerId>\n`, and `<token> secret <name>\n` when the socket serves secrets; anything
 * else is a bad request, never a lookup.
 */
export function serveProviderRequests(
  socket: RequestSocket,
  token: string,
  providerReply: (providerId: string) => Promise<ProviderReply>,
  secretReply?: (name: string) => Promise<SecretReply>,
): void {
  serveRequest<ProviderReply | SecretReply>(socket, (line) => {
    const request = afterToken(line, token);
    if (request?.startsWith(PROVIDER_PREFIX)) {
      const providerId = request.slice(PROVIDER_PREFIX.length);
      return PROVIDER_ID_PATTERN.test(providerId) ? providerReply(providerId) : null;
    }
    if (request?.startsWith(SECRET_PREFIX) && secretReply) {
      const name = request.slice(SECRET_PREFIX.length);
      return SECRET_NAME_PATTERN.test(name) ? secretReply(name) : null;
    }
    return null;
  }, PROVIDER_REPLIES);
}

/** For each path with a server being published or removed, a promise that resolves once the last one queued for it has ended. */
const publishing = new Map<string, Promise<void>>();

/** Runs `task` after every task queued for `path` before it has ended, however each of them ended. */
function oneAtATime<T>(path: string, task: () => Promise<T>): Promise<T> {
  const run = (publishing.get(path) ?? Promise.resolve()).then(task);
  const ended: Promise<void> = run.then(() => undefined, () => undefined).then(() => {
    if (publishing.get(path) === ended) publishing.delete(path);
  });
  publishing.set(path, ended);
  return run;
}

/** One job's credential socket (design §3.1, D79). */
export class CredentialServer {
  private constructor(
    private readonly server: Server,
    private readonly open: Set<Socket>,
    readonly path: string,
    private readonly inode: number,
    private readonly token: string,
    private readonly tokenInode: number,
  ) {}

  /**
   * Listens on a private staging name in the same directory, makes it 0600, then renames it onto `path`. Closing a
   * node:net unix server unlinks the name it was bound to, so a server bound to `path` itself would delete a newer
   * server's socket when it closes late (a crashed daemon's servers close while the restarted one listens, D90).
   * The rename also replaces a stale file a dead daemon left at `path`. The server's own token is in place beside
   * `path` before the socket is, and no other server of this process publishes on `path` in between.
   */
  static async listen(path: string, reply: () => Promise<CredentialReply>): Promise<CredentialServer> {
    return CredentialServer.bind(path, (socket, token) => serveCredentialRequests(socket, token, reply));
  }

  /** US-008: a job's provider-key socket, separate from its git credential socket and open for the whole job. */
  static async listenProviderKeys(
    path: string,
    providerReply: (providerId: string) => Promise<ProviderReply>,
    secretReply?: (name: string) => Promise<SecretReply>,
  ): Promise<CredentialServer> {
    return CredentialServer.bind(path, (socket, token) => serveProviderRequests(socket, token, providerReply, secretReply));
  }

  private static async bind(path: string, accept: (socket: Socket, token: string) => void): Promise<CredentialServer> {
    const token = newSocketToken();
    const open = new Set<Socket>();
    const server = createServer((socket) => {
      open.add(socket);
      socket.on('close', () => open.delete(socket));
      accept(socket, token);
    });
    const staging = stagingPathFor(path);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(staging, () => {
        server.off('error', reject);
        resolve();
      });
    });
    return oneAtATime(path, async () => {
      let tokenInode: number | null = null;
      try {
        await chmod(staging, 0o600);
        tokenInode = await writeSocketToken(path, token);
        await rename(staging, path);
        return new CredentialServer(server, open, path, (await lstat(path)).ino, token, tokenInode);
      } catch (error) {
        server.close();
        if (tokenInode !== null) await removeSocketToken(path, token, tokenInode);
        throw error;
      }
    });
  }

  /**
   * Ends every open connection (a reply still waiting for a token is dropped) and stops listening (which unlinks only
   * the staging name, long renamed away). The public file is removed only while its inode is still this server's, so a
   * newer server on the same path keeps its socket (D90), and its token likewise. No server of this process publishes
   * on the path between that check and the removal.
   */
  async close(): Promise<void> {
    for (const socket of this.open) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await oneAtATime(this.path, async () => {
      const current = await lstat(this.path).catch(() => null);
      if (current?.ino === this.inode) await rm(this.path, { force: true });
      await removeSocketToken(this.path, this.token, this.tokenInode);
    });
  }
}
