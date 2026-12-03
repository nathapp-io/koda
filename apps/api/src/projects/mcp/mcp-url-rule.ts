import * as net from 'net';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { classifyAddress } from '../../webhook/outbound/address-classifier';
import { matchesMcpHost } from './mcp-host-rule';

export const MAX_PROJECT_MCP_URL_LENGTH = 2048;

/** Validates an MCP endpoint without resolving or connecting to it. */
export function assertProjectMcpUrl(value: string, allowedHosts: readonly string[]): void {
  const reject = (): never => {
    throw new ValidationAppException({ field: 'url', property: 'url' }, 'projects.mcpUrlInvalid');
  };
  if (value.length > MAX_PROJECT_MCP_URL_LENGTH) return reject();

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return reject();
  }
  if (url.username !== '' || url.password !== '' || url.hostname === '') return reject();

  const allowed = matchesMcpHost(url, [...allowedHosts]);
  if (url.protocol === 'http:') {
    if (!allowed) return reject();
  } else if (url.protocol !== 'https:') {
    return reject();
  }

  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  if (host.toLowerCase() === 'localhost' && !allowed) return reject();
  if (net.isIP(host) !== 0 && classifyAddress(host, []) === 'blocked' && !allowed) return reject();
}
