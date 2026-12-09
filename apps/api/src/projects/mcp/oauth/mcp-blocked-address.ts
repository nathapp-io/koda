import * as net from 'node:net';

/**
 * thread-mcp US-006 — whether an address is one an OAuth authorization server may not be reached at.
 *
 * The ranges are the ones the runner refuses to connect to a repository's MCP server at
 * (`apps/runner/src/thread/mcp/blocked-address.ts`, US-010 and its review round 2/R3): the "not on the
 * internet" table (this network, the RFC1918 blocks, CGNAT, loopback, link-local and cloud metadata,
 * multicast/reserved/broadcast, and the IPv6 equivalents), plus `192.0.0.0/24`, `198.18.0.0/15`,
 * `fec0::/10`, `64:ff9b:1::/48` and Teredo, and NAT64, 6to4 and IPv4-compatible IPv6 classified as the
 * IPv4 address they carry.
 *
 * The API's outbound webhook classifier (`apps/api/src/webhook/outbound/address-classifier.ts`) is not
 * used here and is not changed: its table lacks those ranges. The two apps share no runtime package, so
 * the runner's table is repeated rather than imported, and the two copies are kept in step by the same
 * vectors on both sides.
 *
 * There is no allow-list here, unlike the API classifier: the OAuth allowlist is a HOST allowlist that
 * the fetch applies before it looks at any address (see `mcp-oauth-fetch.ts`).
 */

/**
 * One `BlockList` for the whole table, so a lookup costs one native call. Addresses are handed to it as
 * a `net.SocketAddress` with an explicit family: `BlockList.check(string)` does not read an IPv6 string
 * as IPv6 under every runtime, while the `SocketAddress` form is unambiguous.
 */
const BLOCKED_RANGES: net.BlockList = (() => {
  const list = new net.BlockList();
  list.addSubnet('0.0.0.0', 8, 'ipv4'); // "this network"
  list.addSubnet('10.0.0.0', 8, 'ipv4'); // RFC1918 private
  list.addSubnet('100.64.0.0', 10, 'ipv4'); // CGNAT (RFC6598)
  list.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback
  list.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local + cloud metadata
  list.addSubnet('172.16.0.0', 12, 'ipv4'); // RFC1918 private
  list.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF protocol assignments
  list.addSubnet('198.18.0.0', 15, 'ipv4'); // benchmarking
  list.addSubnet('192.168.0.0', 16, 'ipv4'); // RFC1918 private
  list.addSubnet('224.0.0.0', 3, 'ipv4'); // multicast + reserved + broadcast
  list.addAddress('::', 'ipv6'); // unspecified
  list.addAddress('::1', 'ipv6'); // loopback
  list.addSubnet('fc00::', 7, 'ipv6'); // unique local (RFC4193)
  list.addSubnet('fe80::', 10, 'ipv6'); // link-local
  list.addSubnet('fec0::', 10, 'ipv6'); // deprecated site-local
  list.addSubnet('64:ff9b:1::', 48, 'ipv6'); // local-use NAT64, RFC 8215
  list.addSubnet('2001::', 32, 'ipv6'); // Teredo: tunnels to an IPv4 peer
  list.addSubnet('ff00::', 8, 'ipv6'); // multicast
  return list;
})();

/** Two hextets as an `a.b.c.d` IPv4 address. */
function ipv4Of(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/**
 * The IPv4 address an IPv6 address carries, in `a.b.c.d` form; null for anything else. Covered forms:
 * IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96` (`::` and `::1` included, which map into the blocked
 * `0.0.0.0/8`), NAT64 `64:ff9b::/96` and 6to4 `2002::/16`. Each reaches the IPv4 address it carries, so
 * it is classified as that address.
 */
function embeddedIpv4(ip: string): string | null {
  const h = expandIpv6(ip);
  if (h === null || h.length !== 8) return null;
  const at = (index: number): number => h[index] ?? 0;
  const zeroUpTo = (end: number): boolean => h.slice(0, end).every((hextet) => hextet === 0);
  if (zeroUpTo(5) && at(5) === 0xffff) return ipv4Of(at(6), at(7));
  if (zeroUpTo(6)) return ipv4Of(at(6), at(7));
  if (at(0) === 0x64 && at(1) === 0xff9b && h.slice(2, 6).every((hextet) => hextet === 0)) return ipv4Of(at(6), at(7));
  if (at(0) === 0x2002) return ipv4Of(at(1), at(2));
  return null;
}

/**
 * The eight hextets of an IPv6 address, `::` expanded, an embedded dotted IPv4 pair counted as two;
 * null when `ip` is not an IPv6 address this function can read.
 */
function expandIpv6(ip: string): number[] | null {
  if (!ip.includes(':')) return null;

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const groupsOf = (text: string): number[] | null => {
    if (text === '') return [];
    const groups: number[] = [];
    for (const group of text.split(':')) {
      const octets = group.split('.');
      if (octets.length === 4) {
        const numbers = octets.map(Number);
        if (numbers.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
        groups.push(((numbers[0] ?? 0) << 8) | (numbers[1] ?? 0), ((numbers[2] ?? 0) << 8) | (numbers[3] ?? 0));
        continue;
      }
      if (!/^[0-9A-Fa-f]{1,4}$/.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };

  const head = groupsOf(halves[0] ?? '');
  const tail = halves.length === 2 ? groupsOf(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;

  const missing = 8 - head.length - tail.length;
  // A single `::` may stand for none, one or several zero hextets; without one the address is exact.
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

/**
 * True when `ip` is inside one of the blocked ranges.
 *
 * An IPv6 address inside `::ffff:0:0/96` — written dotted (`::ffff:10.0.0.1`) or hex (`::ffff:7f00:1`),
 * which is the form `URL.hostname` and a resolver produce — is classified as its IPv4 address.
 *
 * Fails closed: a value `net.isIP` does not recognise is reported as blocked, exactly as the API's
 * classifier does, so a resolver that answers something unreadable cannot open the door.
 */
export function isBlockedAddress(ip: string): boolean {
  const mapped = embeddedIpv4(ip);
  if (mapped !== null) return isBlockedAddress(mapped);

  const version = net.isIP(ip);
  if (version === 0) return true;
  const family: 'ipv4' | 'ipv6' = version === 4 ? 'ipv4' : 'ipv6';
  return BLOCKED_RANGES.check(new net.SocketAddress({ address: ip, family }));
}
