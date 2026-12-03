import * as dns from 'node:dns';
import * as net from 'node:net';
import { errorMessage } from '../../errors';
import { isBlockedAddress } from './blocked-address';
import { matchesMcpHost } from './mcp-host-rule';

/**
 * thread-mcp US-010 — the `fetch` every runner MCP HTTP request goes through.
 *
 * An MCP server is reachable at whatever address it names, and a thread's servers are partly chosen by a
 * repository's own config. So before a request leaves the runner it is checked against the instance
 * allowlist and the outbound address table:
 *
 * 1. the URL's host is allowlisted when `matchesMcpHost` admits it, and an allowlisted host is the
 *    instance owner's decision — it skips both the `http` restriction and the address check, which is
 *    what lets a repo server on `mcp.lan:8080` work;
 * 2. `https` always passes this step; `http` only for an allowlisted host; any other scheme refuses;
 * 3. an IP literal (an IPv6 hostname with its brackets stripped first) is classified directly — it is
 *    never resolved; a name is resolved and refused when ANY address is blocked, because a host that
 *    answers one public and one private address is not a public host;
 * 4. the request is made with `redirect: 'manual'` and a 3xx answer refuses, so a redirect cannot walk
 *    the request past these checks.
 *
 * The DNS answer is not pinned to the connection, so a host whose DNS changes between the check and the
 * connection is not caught; the check runs on every connection, which is the mitigation the design takes.
 */

/** Why an MCP request was refused: the host is not allowed, or it answered a redirect. */
export class McpAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpAddressError';
  }
}

/** The addresses a name resolves to, lowercase-agnostic and in no particular order. */
export type McpLookup = (host: string) => Promise<readonly string[]>;

/** The transport seam: the global `fetch` unless a caller injects one. */
export type McpFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface McpFetchOptions {
  /** The instance MCP host allowlist, in stored (canonical) form. May be empty. */
  readonly privateHosts: readonly string[];
  /** Resolves a name; `dns.promises.lookup(host, { all: true })` unless a caller injects one. */
  readonly lookup?: McpLookup;
  /** The transport; the global `fetch` unless a caller injects one. */
  readonly fetch?: McpFetchFn;
}

/** `dns.promises.lookup` with `all: true`, reduced to the addresses the check needs. */
const defaultLookup: McpLookup = async (host) => {
  const records = await dns.promises.lookup(host, { all: true });
  return records.map((record) => record.address);
};

/**
 * A `fetch` that refuses an MCP request whose host the instance allowlist does not admit and whose
 * addresses are blocked, and that never follows a redirect.
 *
 * The returned value is typed as `typeof fetch` because that is what an MCP client (and the runner's
 * pool) expects; it is the request handler with no other property of the global function.
 */
export function createMcpFetch(options: McpFetchOptions): typeof fetch {
  const lookup = options.lookup ?? defaultLookup;
  const transport = options.fetch ?? fetch;

  const mcpFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const requested = input instanceof Request ? input.url : input instanceof URL ? input.href : input;

    let url: URL;
    try {
      url = new URL(requested);
    } catch (error) {
      throw new McpAddressError(`MCP server URL ${requested} is not a URL: ${errorMessage(error)}`);
    }
    if (url.hostname === '') throw new McpAddressError(`MCP server URL ${requested} names no host`);

    const host = url.hostname;
    const allowlisted = matchesMcpHost(url, options.privateHosts);
    const scheme = url.protocol.replace(/:$/, '');

    if (scheme !== 'https' && (scheme !== 'http' || !allowlisted)) {
      throw new McpAddressError(`MCP host ${host} is not allowed over ${scheme}`);
    }

    if (!allowlisted) {
      // An IP literal is classified as written: asking a resolver about `127.0.0.1` could answer
      // anything, and the address in the URL is the one the connection goes to.
      const literal = ipLiteralOf(host);
      const blocked = literal === null ? (await lookup(host)).some(isBlockedAddress) : isBlockedAddress(literal);
      if (blocked) throw new McpAddressError(`MCP host ${host} is not allowed`);
    }

    const response = await transport(input, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      throw new McpAddressError(`MCP server ${host} redirected; redirects are not followed`);
    }
    return response;
  };

  return mcpFetch as typeof fetch;
}

/** The address an IP-literal host names, brackets removed; null when the host is a name. */
function ipLiteralOf(hostname: string): string | null {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return net.isIP(bare) === 0 ? null : bare;
}
