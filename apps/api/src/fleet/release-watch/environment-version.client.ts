import * as http from 'node:http';
import * as https from 'node:https';
import { Injectable } from '@nestjs/common';
import { EBLOCKED_DESTINATION, OutboundUrlGuard } from '../../webhook/outbound/outbound-url-guard';
import { parseVersion } from './release-version';

/** What one read of an environment's address answers: its version, or why there is none. */
export type VersionRead = { version: string } | { error: 'blocked' | 'unreachable' | 'no_version' };

/** The deadline of one read for the whole exchange: the connection, the status and the last byte. */
export const VERSION_READ_TIMEOUT_MS = 5000;

/** The longest body a read keeps; a longer answer is not a version this client can read. */
export const VERSION_BODY_MAX_BYTES = 65536;

/** A JSON object: never an array, which the field does not index. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The field walked through own properties of objects only, or null when it is missing: a name the
 * prototype carries, such as `constructor`, is not the answer's own text.
 */
function textAt(body: unknown, field: string): string | null {
  let node: unknown = body;
  for (const key of field.split('.')) {
    if (!isObject(node) || !Object.prototype.hasOwnProperty.call(node, key)) return null;
    node = node[key];
  }
  return typeof node === 'string' ? node : null;
}

/** The guard's connect-time refusal keeps its own code; every other failure is an unreachable address. */
function errorOf(error: unknown): 'blocked' | 'unreachable' {
  const errno = error as NodeJS.ErrnoException;
  return errno?.code === EBLOCKED_DESTINATION ? 'blocked' : 'unreachable';
}

/** The body of a 200 outgrew what a read keeps: the answer is cut off, so it is not a version. */
class BodyTooLargeError extends Error {
  constructor() {
    super('body longer than a read keeps');
    this.name = 'BodyTooLargeError';
  }
}

/** One answer: the status, and the body when the status was 200. */
interface Answer {
  status: number;
  body: string;
}

@Injectable()
export class EnvironmentVersionClient {
  constructor(private readonly guard: OutboundUrlGuard) {}

  async read(url: string, versionField: string): Promise<VersionRead> {
    let target: URL;
    try {
      target = new URL(url);
      this.guard.assertStaticTarget(target);
    } catch {
      return { error: 'blocked' };
    }

    let answer: Answer;
    try {
      answer = await this.get(target);
    } catch (error) {
      return { error: errorOf(error) };
    }
    // Only a 200 carries a version: a redirect is not followed and any other status is the
    // address's own answer, not a version of the environment.
    if (answer.status !== 200) return { error: 'unreachable' };

    let parsed: unknown;
    try {
      parsed = JSON.parse(answer.body);
    } catch {
      return { error: 'no_version' };
    }
    const text = textAt(parsed, versionField);
    if (text === null) return { error: 'no_version' };
    const version = text.trim();
    if (parseVersion(version) === null) return { error: 'no_version' };
    return { version };
  }

  private get(target: URL): Promise<Answer> {
    return new Promise<Answer>((resolve, reject) => {
      let settled = false;
      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        finish();
      };

      const transport = target.protocol === 'https:' ? https : http;
      const request = transport.request(
        target,
        {
          method: 'GET',
          agent: false,
          headers: { accept: 'application/json' },
          lookup: this.guard.createLookup(),
          // One deadline for the whole exchange, so an address that answers the status and then
          // stalls halfway through the body still ends as unreachable.
          signal: AbortSignal.timeout(VERSION_READ_TIMEOUT_MS),
        },
        (response) => {
          const status = response.statusCode ?? 0;
          if (status !== 200) {
            // The body of a refusal is not read and the Location of a redirect is not followed.
            settle(() => resolve({ status, body: '' }));
            response.destroy();
            request.destroy();
            return;
          }

          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > VERSION_BODY_MAX_BYTES) {
              settle(() => reject(new BodyTooLargeError()));
              response.destroy();
              request.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', (error: unknown) => settle(() => reject(error)));
          response.on('close', () => {
            if (!response.complete) settle(() => reject(new Error('the body ended early')));
          });
          response.on('end', () =>
            settle(() => resolve({ status, body: Buffer.concat(chunks).toString('utf8') })),
          );
        },
      );

      request.on('error', (error: unknown) => settle(() => reject(error)));
      request.end();
    });
  }
}
