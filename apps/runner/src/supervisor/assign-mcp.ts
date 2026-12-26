import type { ThreadMcpAssign, ThreadMcpServerAssign, ThreadMcpTokenScheme } from '@nathapp/fleet-protocol';

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
/** A tool pin: nax's 64 character form, or the 16 character form of an approval made before nax 0.96.16. */
const MCP_TOOL_PIN_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/;
const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{0,43}$/;

function httpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function stringRecord(value: unknown): value is Record<string, string> {
  return isObj(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

function cleanServer(value: unknown): ThreadMcpServerAssign | null {
  if (!isObj(value)) return null;
  const { id, url, headers, tokenHeader, tokenScheme, allowedTools, timeoutMs, instructions, approvedTools, readOnlyTools, transport, auth } = value;
  if ('auth' in value && auth !== 'oauth') return null;
  if (auth === 'oauth' && tokenHeader !== null) return null;
  if (typeof id !== 'string' || !PROJECT_ID.test(id) || id.includes('__') || id === 'web' || id === 'koda') return null;
  if (!httpUrl(url) || !stringRecord(headers)) return null;
  if (tokenHeader !== null && typeof tokenHeader !== 'string') return null;
  if (tokenScheme !== 'bearer' && tokenScheme !== 'raw') return null;
  if (allowedTools !== null && !strings(allowedTools)) return null;
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) return null;
  if (instructions !== null && typeof instructions !== 'string') return null;
  if (!stringRecord(approvedTools) || Object.values(approvedTools).some((hash) => !MCP_TOOL_PIN_RE.test(hash))) return null;
  if (!strings(readOnlyTools)) return null;
  if (transport !== undefined && transport !== 'http' && transport !== 'sse') return null;
  return {
    id, url, headers: { ...headers }, tokenHeader, tokenScheme: tokenScheme as ThreadMcpTokenScheme,
    ...(auth === 'oauth' ? { auth } : {}),
    ...(transport === 'sse' ? { transport } : {}),
    allowedTools: allowedTools === null ? null : [...allowedTools], timeoutMs, instructions,
    approvedTools: { ...approvedTools }, readOnlyTools: [...readOnlyTools],
  };
}

/** Re-validates the optional MCP block from a THREAD ASSIGN; malformed servers are isolated and dropped. */
export function cleanThreadMcp(raw: unknown): ThreadMcpAssign | undefined {
  if (!isObj(raw) || !Array.isArray(raw.servers)) return undefined;
  return {
    servers: raw.servers.map(cleanServer).filter((server): server is ThreadMcpServerAssign => server !== null),
    privateHosts: strings(raw.privateHosts) ? [...raw.privateHosts] : [],
  };
}
