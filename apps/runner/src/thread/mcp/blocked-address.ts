import * as net from 'node:net';

/**
 * thread-mcp US-010 — whether an address is one an MCP server may not be reached at.
 *
 * The ranges are exactly the ones `apps/api/src/webhook/outbound/address-classifier.ts` blocks for an
 * outbound webhook: the "not on the internet" table (this network, the RFC1918 blocks, CGNAT, loopback,
 * link-local and cloud metadata, multicast/reserved/broadcast, and the IPv6 equivalents). The runner
 * cannot import `apps/api`, so the table is repeated here; the two lists are kept in step by the same
 * vectors on both sides.
 *
 * There is no allow-list here, unlike the API classifier: the MCP allowlist is a HOST allowlist that the
 * fetch applies before it looks at any address (see `mcp-fetch.ts`).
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
  list.addSubnet('192.168.0.0', 16, 'ipv4'); // RFC1918 private
  list.addSubnet('224.0.0.0', 3, 'ipv4'); // multicast + reserved + broadcast
  list.addAddress('::', 'ipv6'); // unspecified
  list.addAddress('::1', 'ipv6'); // loopback
  list.addSubnet('fc00::', 7, 'ipv6'); // unique local (RFC4193)
  list.addSubnet('fe80::', 10, 'ipv6'); // link-local
  list.addSubnet('ff00::', 8, 'ipv6'); // multicast
  return list;
})();

/** The IPv4 address an `::ffff:0:0/96` IPv6 address maps, in `a.b.c.d` form; null for anything else. */
function mappedIpv4(ip: string): string | null {
  const hextets = expandIpv6(ip);
  if (hextets === null || hextets.length !== 8) return null;
  if (hextets.slice(0, 5).some((hextet) => hextet !== 0) || hextets[5] !== 0xffff) return null;
  const high = hextets[6] ?? 0;
  const low = hextets[7] ?? 0;
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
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
        groups.push((((numbers[0] ?? 0) << 8) | (numbers[1] ?? 0)), (((numbers[2] ?? 0) << 8) | (numbers[3] ?? 0)));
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
  const mapped = mappedIpv4(ip);
  if (mapped !== null) return isBlockedAddress(mapped);

  const version = net.isIP(ip);
  if (version === 0) return true;
  const family: 'ipv4' | 'ipv6' = version === 4 ? 'ipv4' : 'ipv6';
  return BLOCKED_RANGES.check(new net.SocketAddress({ address: ip, family }));
}
