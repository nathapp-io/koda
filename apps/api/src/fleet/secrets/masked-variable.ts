/** The rules of a masked secret: where its value may be sent, and what that value may be. */
export const MASK_HOSTS_MAX = 10;

const HOST_MAX_LENGTH = 253;
/** Letters, digits and inner hyphens, at most 63. No `u` flag, so no non-ASCII character folds into a letter. */
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
/** A last label that URL parsers read as a number, decimal or hexadecimal, and so the host as an address. */
const NUMBER_LABEL = /^(?:[0-9]+|0x[0-9a-f]*)$/i;
/** Printable ASCII: what a header can hold. */
const MASKABLE_VALUE = /^[\x20-\x7E]{1,8192}$/;

/** A name of two labels or more; a last label that is a number would make it an address. */
function isHostName(host: unknown): host is string {
  if (typeof host !== 'string' || host.length > HOST_MAX_LENGTH) return false;
  const labels = host.split('.');
  return labels.length >= 2
    && labels.every((label) => HOST_LABEL.test(label))
    && !NUMBER_LABEL.test(labels[labels.length - 1] ?? '');
}

/** The hosts lower-cased, in the order given; null when one is not allowed, repeated, or the count is wrong. */
export function parseMaskHosts(hosts: unknown): string[] | null {
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > MASK_HOSTS_MAX) return null;
  if (!hosts.every(isHostName)) return null;
  const lowered = hosts.map((host) => host.toLowerCase());
  return new Set(lowered).size === lowered.length ? lowered : null;
}

/** Whether nax's helper can carry the value and a header can hold it. */
export function isMaskableValue(value: string): boolean {
  return MASKABLE_VALUE.test(value);
}
