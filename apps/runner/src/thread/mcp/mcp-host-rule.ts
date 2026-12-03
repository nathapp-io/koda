/**
 * thread-mcp US-010 — the instance MCP host allowlist's entry grammar and matching rule, for the runner.
 *
 * An entry names a host, and optionally a port: `mcp.lan`, `mcp.lan:8080`, `[fd00::5]`, `[fd00::5]:8443`.
 * A host is a DNS name or an IPv4 literal, which is never bracketed; an IPv6 literal is always
 * bracketed, with or without a port, exactly as a URL authority spells it. No scheme, no path, no user
 * info, and a port is 1 to 65535.
 *
 * The stored form is canonical — the `host` of `new URL('http://' + entry)`, which lowercases a name and
 * compresses an IPv6 literal — so two entries naming one host are one entry after
 * `normalizeMcpHostEntry` and the stored list can be compared with `url.hostname` directly.
 *
 * The rule is implemented twice on purpose: in `apps/api/src/projects/mcp/mcp-host-rule.ts` for the API
 * (the project URL rule and the instance allowlist it stores) and here for the runner's MCP fetch, which
 * reads that list. `apps/api` may import `@nathapp/fleet-protocol` for types only and the runner cannot
 * import the API, so the two copies are kept in step by the same vectors rather than by shared code.
 */

/** The most entries the allowlist may hold, in either direction. */
export const MAX_MCP_HOSTS = 50;

/**
 * The longest entry the grammar can produce: a 253-character DNS name plus `:65535`.
 *
 * Longer input is refused before the parser runs, so a body cannot spend the URL parser's time on a
 * value that cannot be a host.
 */
const MAX_ENTRY_LENGTH = 260;

/**
 * One entry: a bracketed IPv6 literal or a DNS name / IPv4 literal, then an optional port.
 *
 * - the bracketed alternative admits only the characters an IPv6 literal is written with; whether the
 *   value is a real IPv6 address is decided by the URL parser below, which refuses the others;
 * - the unbracketed alternative starts and ends with an alphanumeric, so `-x`, `.x` and `x.` are not
 *   hosts, and it admits no colon — that is what refuses an unbracketed IPv6 literal. Its labels are
 *   checked one by one by {@link isDnsName}: this shape alone still lets `mcp..lan` and `mcp.-lan` through;
 * - the optional port is 1 to 5 digits; the range is checked below, because `70000` is five digits and
 *   `0` is a number the URL parser accepts but the grammar does not.
 */
const HOST_ENTRY =
  /^(?:\[(?<ipv6>[0-9A-Fa-f:.]+)\]|(?<name>[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?))(?::(?<port>\d{1,5}))?$/;

/** One DNS label (RFC 1123): 1 to 63 characters, alphanumeric at both ends, hyphens only inside. */
const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** The longest name the DNS grammar admits, dots included. */
const MAX_DNS_NAME_LENGTH = 253;

/**
 * Whether `name` is a dotted DNS name — or a dotted IPv4 literal, which has the same shape (the URL parser
 * decides which of the two an all-numeric name is).
 *
 * Review B10: a host is a sequence of non-empty labels, so `mcp..lan` (an empty label) and `mcp.-lan` (a label
 * that starts with a hyphen) are not names. Both parse as URLs, so without this check they would be stored as
 * allowlist entries that no real host matches — and, worse, an admin would believe the host was allowlisted.
 */
function isDnsName(name: string): boolean {
  if (name.length > MAX_DNS_NAME_LENGTH) return false;
  return name.split('.').every((label) => DNS_LABEL.test(label));
}

/** The port a URL's scheme implies when the URL names none. */
const DEFAULT_PORTS: Readonly<Record<string, number>> = { 'http:': 80, 'https:': 443 };

/**
 * The canonical stored form of one allowlist entry, or `null` when the entry is not one.
 *
 * Canonical means the host of `new URL('http://' + entry)`: `MCP.lan:8080` becomes `mcp.lan:8080` and
 * `[FD00:0::5]:8443` becomes `[fd00::5]:8443`. The port the entry names is kept, even when it is the
 * default of the scheme the entry is parsed under — `new URL('http://mcp.lan:80').host` drops the `:80`,
 * and a stored `mcp.lan` would then admit every port, which is the opposite of what the entry asked for.
 *
 * Callers store this form and compare against `url.hostname`, so a resolver still refuses an entry the
 * grammar does not allow.
 */
export function normalizeMcpHostEntry(entry: string): string | null {
  if (entry.length === 0 || entry.length > MAX_ENTRY_LENGTH) return null;

  const match = HOST_ENTRY.exec(entry);
  if (match === null) return null;

  const name = match.groups?.['name'];
  if (name !== undefined && !isDnsName(name)) return null;

  const port = match.groups?.['port'];
  if (port !== undefined && !isPortInRange(port)) return null;

  let url: URL;
  try {
    // The entry is a bare authority, so a scheme has to be supplied to parse it. A scheme in the
    // entry itself turns the rest into a path (`https://mcp.lan` parses as the host `https`, with
    // `//mcp.lan` as the path), and the checks below refuse exactly that; the grammar above already
    // refuses the colon such an entry needs.
    url = new URL(`http://${entry}`);
  } catch {
    return null;
  }

  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (url.hostname === '') return null;

  // `hostname` is the canonical host and never carries a default port, so the named port is appended.
  return port === undefined ? url.hostname : `${url.hostname}:${Number(port)}`;
}

/**
 * Whether `url` names a host the allowlist admits.
 *
 * An entry matches when its host equals `url.hostname` — brackets kept for IPv6 — and, if the entry
 * names a port, that port equals the URL's effective port: the port it names, else its scheme's
 * default (443 for `https`, 80 for `http`). An entry without a port matches its host on any port, so
 * `mcp.lan` admits `https://mcp.lan` and `http://mcp.lan:9090` alike, while `mcp.lan:443` admits only
 * the first. An entry the grammar does not allow matches nothing.
 *
 * The entries are normalized here, so a caller may pass the stored list or the raw input.
 */
export function matchesMcpHost(url: URL, entries: readonly string[]): boolean {
  return entries.some((entry) => entryMatches(url, entry));
}

/** One entry against one URL; a malformed entry is a non-match, never an error. */
function entryMatches(url: URL, entry: string): boolean {
  const normalized = normalizeMcpHostEntry(entry);
  if (normalized === null) return false;

  const { host, port } = splitEntry(normalized);
  if (host !== url.hostname) return false;
  return port === null || port === effectivePort(url);
}

/** Splits a canonical entry into its host (brackets kept) and its port, `null` when it names none. */
function splitEntry(entry: string): { host: string; port: number | null } {
  // The colon inside `[fd00::5]` is part of the address, so a port is searched for only after the
  // closing bracket.
  const afterHost = entry.startsWith('[') ? entry.indexOf(']') + 1 : 0;
  const colon = entry.indexOf(':', afterHost);
  if (colon === -1) return { host: entry, port: null };
  return { host: entry.slice(0, colon), port: Number(entry.slice(colon + 1)) };
}

/** The port `url` reaches: the one it names, else its scheme's default, else none. */
function effectivePort(url: URL): number | null {
  if (url.port !== '') return Number(url.port);
  return DEFAULT_PORTS[url.protocol] ?? null;
}

/** Whether `port` — as written in the entry — is 1 to 65535. */
function isPortInRange(port: string): boolean {
  const value = Number(port);
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}
