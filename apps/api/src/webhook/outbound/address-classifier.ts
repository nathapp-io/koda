import * as net from 'net';

/** US-001: verdict for an outbound destination address (see the Design blocked-range table). */
export type AddressVerdict = 'allowed' | 'blocked';

/**
 * Module-level block list for the Design table's blocked ranges. One `BlockList` per
 * range-table keeps the lookup cost at one native call per address.
 *
 * `net.BlockList.check(string)` matches IPv4 against IPv4 rules and IPv6 against IPv6
 * rules, but in Node 22 it does not normalise `::ffff:0:0/96` mapped addresses to
 * their IPv4 form — so we wrap every address in a `net.SocketAddress`. With the
 * `SocketAddress` form, an IPv4 subnet (`127.0.0.0/8`) does match `::ffff:127.0.0.1`
 * (spike 2026-09-27).
 */
const BLOCKED_IPV4: ReadonlyArray<readonly [address: string, prefix: number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC1918 private
  ['100.64.0.0', 10], // CGNAT (RFC6598)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local + cloud metadata
  ['172.16.0.0', 12], // RFC1918 private
  ['192.168.0.0', 16], // RFC1918 private
  ['224.0.0.0', 3], // multicast + reserved + broadcast
];

/** `10.0.0.0` as the two groups an IPv6 address holds it in: `a00:0`. */
function asGroups(ipv4: string): string {
  const [a, b, c, d] = ipv4.split('.').map(Number) as [number, number, number, number];
  return `${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
}

const BLOCKED_RANGES: net.BlockList = (() => {
  const list = new net.BlockList();
  for (const [address, prefix] of BLOCKED_IPV4) {
    list.addSubnet(address, prefix, 'ipv4');
    // The IPv6 forms a gateway turns back into that IPv4 address. Only the blocked ones: on a network with
    // NAT64 every public IPv4 host is reached through this prefix.
    list.addSubnet(`64:ff9b::${asGroups(address)}`, 96 + prefix, 'ipv6'); // NAT64 (RFC6052)
    list.addSubnet(`2002:${asGroups(address)}::`, 16 + prefix, 'ipv6'); // 6to4 (RFC3056)
  }
  list.addAddress('::', 'ipv6'); // unspecified
  list.addAddress('::1', 'ipv6'); // loopback
  list.addSubnet('64:ff9b:1::', 48, 'ipv6'); // NAT64 for local use (RFC8215)
  list.addSubnet('fc00::', 7, 'ipv6'); // unique local (RFC4193)
  list.addSubnet('fe80::', 10, 'ipv6'); // link-local
  list.addSubnet('ff00::', 8, 'ipv6'); // multicast
  return list;
})();

/**
 * Builds a `BlockList` from a list of CIDR strings (`10.0.0.0/24`, `fd00::/8`).
 * An invalid CIDR is silently skipped — `webhookConfig` validates the strings
 * with `parseAllowedHosts`, which is the boot-time gate; a runtime call with a
 * bad CIDR is treated as "no override".
 */
function buildAllowedList(allowedCidrs: readonly string[]): net.BlockList {
  const list = new net.BlockList();
  for (const cidr of allowedCidrs) {
    const slash = cidr.indexOf('/');
    if (slash < 0) continue;
    const address = cidr.slice(0, slash);
    const prefixText = cidr.slice(slash + 1);
    // Digits-only, so `Number('')`/`Number('+5')`/`Number('5.0')` cannot slip through
    // as a valid prefix and turn the entry into an allow-all `/0`.
    if (!/^\d+$/.test(prefixText)) continue;
    const prefix = Number(prefixText);
    const ipVersion = net.isIP(address);
    if (ipVersion === 0) continue;
    const family: 'ipv4' | 'ipv6' = ipVersion === 4 ? 'ipv4' : 'ipv6';
    if (family === 'ipv4' && (prefix < 0 || prefix > 32)) continue;
    if (family === 'ipv6' && (prefix < 0 || prefix > 128)) continue;
    try {
      list.addSubnet(address, prefix, family);
    } catch {
      // Invalid socket address (e.g. malformed CIDR) — skip silently.
    }
  }
  return list;
}

/**
 * True when `address` is an IP literal inside one of the operator-allowed `allowedCidrs`
 * subnets. `classifyAddress` answers `allowed` for every public address, so its verdict
 * alone cannot tell "the operator allow-listed this address" apart from "nothing blocks
 * it" — this membership test is what US-002 step 5 needs. A non-IP literal or an empty
 * `allowedCidrs` is `false`.
 */
export function isInsideAllowedCidrs(address: string, allowedCidrs: readonly string[]): boolean {
  const ipVersion = net.isIP(address);
  if (ipVersion === 0 || allowedCidrs.length === 0) return false;
  const family: 'ipv4' | 'ipv6' = ipVersion === 4 ? 'ipv4' : 'ipv6';
  return buildAllowedList(allowedCidrs).check(new net.SocketAddress({ address, family }));
}

/**
 * Classifies an outbound destination IP (as returned by `URL.hostname` with brackets
 * removed, or by a DNS lookup). Fails closed: anything `net.isIP` does not recognise
 * is `blocked`.
 */
export function classifyAddress(address: string, allowedCidrs: readonly string[]): AddressVerdict {
  const ipVersion = net.isIP(address);
  if (ipVersion === 0) return 'blocked';
  const family: 'ipv4' | 'ipv6' = ipVersion === 4 ? 'ipv4' : 'ipv6';
  const sa = new net.SocketAddress({ address, family });

  // An allow-listed CIDR wins over the blocked ranges.
  if (allowedCidrs.length > 0) {
    const allowedList = buildAllowedList(allowedCidrs);
    if (allowedList.check(sa)) return 'allowed';
  }

  return BLOCKED_RANGES.check(sa) ? 'blocked' : 'allowed';
}
