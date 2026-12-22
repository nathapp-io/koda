export interface PasskeyRelyingParty { rpId: string; origin: string }

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Where passkeys work, derived from the configured public web address only (never request headers).
 * Null when passkeys cannot work at this address.
 */
export function passkeyRelyingParty(webPublicUrl: string | null): PasskeyRelyingParty | null {
  if (webPublicUrl === null) return null;
  let url: URL;
  try {
    url = new URL(webPublicUrl);
  } catch {
    return null;
  }
  const host = url.hostname;
  if (host === '' || host.startsWith('[') || host.includes(':') || IPV4.test(host)) return null;
  if (url.protocol === 'https:') return { rpId: host, origin: url.origin };
  if (url.protocol === 'http:' && host === 'localhost') return { rpId: host, origin: url.origin };
  return null;
}
