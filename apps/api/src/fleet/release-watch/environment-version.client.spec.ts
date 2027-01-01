/**
 * US-005 — `EnvironmentVersionClient.read`: one guarded GET of an environment's address, and what
 * its answer says about the version.
 *
 * Every case runs a real `node:http` server bound to 127.0.0.1 and the real `OutboundUrlGuard`;
 * only the DNS seam (`DnsResolver`) is stubbed, so no test performs a real lookup or reaches past
 * the loopback interface. A destination hostname is reached by allow-listing it (`allowedHostnames`)
 * and resolving it to 127.0.0.1 through the stub.
 */
import type { Mock } from 'vitest';
import * as http from 'node:http';
import { Logger } from '@nestjs/common';
import { IWebhookConfig } from '../../config/webhook.config';
import { OutboundUrlGuard } from '../../webhook/outbound/outbound-url-guard';
import {
  EnvironmentVersionClient,
  VERSION_BODY_MAX_BYTES,
  VERSION_READ_TIMEOUT_MS,
  VersionRead,
} from './environment-version.client';

const LOOPBACK = '127.0.0.1';
const ALLOWED_HOST = 'allowed.test';

/** Destination allow-lists stay empty unless a case says otherwise. */
const BASE_CONFIG: IWebhookConfig = {
  allowedHostnames: [],
  allowedCidrs: [],
  deliveryTimeoutMs: 2000,
};

type ResolveMock = Mock<(...args: [string]) => Promise<string[]>>;

interface ClientHarness {
  client: EnvironmentVersionClient;
  resolve: ResolveMock;
}

function makeClient(
  options: { config?: Partial<IWebhookConfig>; addresses?: readonly string[] } = {},
): ClientHarness {
  const addresses = options.addresses ?? [LOOPBACK];
  const resolve = vi.fn<(...args: [string]) => Promise<string[]>>(
    (): Promise<string[]> => Promise.resolve([...addresses]),
  );
  const config: IWebhookConfig = { ...BASE_CONFIG, ...options.config };
  const guard = new OutboundUrlGuard(config, { resolve });
  return { client: new EnvironmentVersionClient(guard), resolve };
}

interface RecordedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
}

interface TestServer {
  readonly port: number;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

type Responder = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A loopback HTTP server that records every request it receives. */
async function startServer(respond: Responder): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers });
      respond(req, res);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => resolve());
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the test server did not bind a TCP port');
  }

  return {
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A port nothing is listening on (bind a server, note its port, close it). */
async function closedPort(): Promise<number> {
  const server = await startServer(() => undefined);
  const { port } = server;
  await server.close();
  return port;
}

/** Answers a JSON body with a 200. */
function answersJson(body: string): Responder {
  return (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  };
}

function answersWith(status: number, headers: http.OutgoingHttpHeaders = {}, body = ''): Responder {
  return (_req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  };
}

describe('US-005: EnvironmentVersionClient.read', () => {
  const started: TestServer[] = [];

  async function server(respond: Responder): Promise<TestServer> {
    const created = await startServer(respond);
    started.push(created);
    return created;
  }

  afterEach(async () => {
    for (const open of started.splice(0)) {
      await open.close();
    }
  });

  describe('AC-1: a 200 with {"version":"0.7.0"} answers the version', () => {
    it('AC-1: read answers {"version":"0.7.0"} for a 200 that carries {"version":"0.7.0"}', async () => {
      const target = await server(answersJson('{"version":"0.7.0"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      const answer: VersionRead = await client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version');

      expect(answer).toEqual({ version: '0.7.0' });
    });

    it('AC-1: the request is one GET that accepts JSON and carries no credentials', async () => {
      const target = await server(answersJson('{"version":"0.7.0"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version');

      expect(target.requests).toHaveLength(1);
      expect(target.requests[0].method).toBe('GET');
      expect(target.requests[0].url).toBe('/version');
      expect(target.requests[0].headers.accept).toBe('application/json');
      expect(target.requests[0].headers.authorization).toBeUndefined();
    });

    it('AC-1 boundary: the text of the field is answered trimmed', async () => {
      const target = await server(answersJson('{"version":"  0.7.0\\n"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(
        client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version'),
      ).resolves.toEqual({ version: '0.7.0' });
    });
  });

  describe('AC-2: a nested field is walked by dots', () => {
    it('AC-2: read with the field app.version answers v1.2.3 for {"app":{"version":"v1.2.3"}}', async () => {
      const target = await server(answersJson('{"app":{"version":"v1.2.3"}}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(
        client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'app.version'),
      ).resolves.toEqual({ version: 'v1.2.3' });
    });

    it('AC-2 boundary: a field three objects deep answers its version', async () => {
      const target = await server(answersJson('{"a":{"b":{"version":"2.0.1"}}}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(
        client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'a.b.version'),
      ).resolves.toEqual({ version: '2.0.1' });
    });
  });

  describe('AC-3: the guard refuses the address before any request', () => {
    it('AC-3: read of a blocked IP literal answers blocked, never resolves it and sends no request', async () => {
      const target = await server(answersJson('{"version":"0.7.0"}'));
      const { client, resolve } = makeClient();

      await expect(client.read(`https://${LOOPBACK}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'blocked',
      });

      expect(resolve).not.toHaveBeenCalled();
      expect(target.requests).toHaveLength(0);
    });

    it('AC-3 boundary: a scheme other than http and https answers blocked without a request', async () => {
      const target = await server(answersJson('{"version":"0.7.0"}'));
      const { client, resolve } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`ftp://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'blocked',
      });

      expect(resolve).not.toHaveBeenCalled();
      expect(target.requests).toHaveLength(0);
    });

    it('AC-3 boundary: an address with credentials or a text that is not a URL answers blocked', async () => {
      const target = await server(answersJson('{"version":"0.7.0"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(
        client.read(`http://user:pw@${ALLOWED_HOST}:${target.port}/version`, 'version'),
      ).resolves.toEqual({ error: 'blocked' });
      await expect(client.read('not a url', 'version')).resolves.toEqual({ error: 'blocked' });
      expect(target.requests).toHaveLength(0);
    });
  });

  describe('AC-4: the guard refuses the resolved address while connecting', () => {
    it('AC-4: read of a hostname that resolves to the loopback answers blocked and sends no request', async () => {
      const target = await server(answersJson('{"version":"0.7.0"}'));
      const { client, resolve } = makeClient({ addresses: [LOOPBACK] });

      await expect(client.read(`https://rebind.test:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'blocked',
      });

      expect(resolve).toHaveBeenCalledWith('rebind.test');
      expect(target.requests).toHaveLength(0);
    });

    it('AC-4 boundary: an IPv6 loopback answer is refused the same way', async () => {
      const target = await server(answersJson('{"version":"0.7.0"}'));
      const { client } = makeClient({ addresses: ['::1'] });

      await expect(client.read(`https://rebind.test:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'blocked',
      });
      expect(target.requests).toHaveLength(0);
    });
  });

  describe('AC-5: a redirect is not followed', () => {
    it('AC-5: read of a 302 answers unreachable and never requests its Location', async () => {
      const target = await server(answersWith(302, { Location: '/elsewhere' }));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });

      expect(target.requests).toHaveLength(1);
      expect(target.requests.map((request) => request.url)).toEqual(['/version']);
    });

    it('AC-5 boundary: a 301 to another address answers unreachable and that address is never asked', async () => {
      const elsewhere = await server(answersJson('{"version":"0.7.0"}'));
      const target = await server(
        answersWith(301, { Location: `http://${ALLOWED_HOST}:${elsewhere.port}/version` }),
      );
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });

      expect(target.requests).toHaveLength(1);
      expect(elsewhere.requests).toHaveLength(0);
    });
  });

  describe('AC-6: any status but 200 is unreachable', () => {
    it('AC-6: read of a 503 whose body carries a version answers unreachable', async () => {
      const target = await server(answersWith(503, { 'content-type': 'application/json' }, '{"version":"0.7.0"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });
      expect(target.requests).toHaveLength(1);
    });

    it('AC-6 boundary: a 204 and a 404 answer unreachable rather than no_version', async () => {
      const empty = await server(answersWith(204));
      const missing = await server(answersWith(404, {}, '{"version":"0.7.0"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${empty.port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });
      await expect(client.read(`http://${ALLOWED_HOST}:${missing.port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });
    });
  });

  describe('AC-7: a body longer than 65536 bytes is unreachable', () => {
    it('AC-7: read answers unreachable when the body is longer than 65536 bytes', async () => {
      const padded = `{"version":"0.7.0","pad":"${'x'.repeat(65536)}"}`;
      const target = await server(answersJson(padded));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });
    });

    it('AC-7 boundary: a body of exactly 65536 bytes answers the version', async () => {
      const bare = '{"version":"0.7.0"}';
      const exact = bare + ' '.repeat(65536 - bare.length);
      expect(Buffer.byteLength(exact)).toBe(65536);
      const target = await server(answersJson(exact));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(
        client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version'),
      ).resolves.toEqual({ version: '0.7.0' });
    });

    it('AC-7 boundary: a body that crosses the limit over several chunks answers unreachable', async () => {
      const target = await server((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write(`{"version":"0.7.0","pad":"`);
        for (let index = 0; index < 4; index += 1) res.write('x'.repeat(20000));
        res.end('"}');
      });
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });
    });
  });

  describe('AC-8: a body that has not ended after 5 seconds is unreachable', () => {
    it(
      'AC-8: read answers unreachable when the body has not ended after 5 seconds',
      async () => {
        const target = await server((_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{"version":"0.7.0"');
          // The rest of the body never arrives.
        });
        const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

        const beganAt = Date.now();
        const answer = await client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version');
        const elapsed = Date.now() - beganAt;

        expect(answer).toEqual({ error: 'unreachable' });
        expect(elapsed).toBeGreaterThanOrEqual(4500);
        expect(elapsed).toBeLessThan(10000);
      },
      15_000,
    );

    it(
      'AC-8 boundary: an answer that arrives inside the 5 seconds is still read',
      async () => {
        const target = await server((_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{"version":');
          setTimeout(() => res.end('"0.7.0"}'), 200);
        });
        const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

        await expect(
          client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version'),
        ).resolves.toEqual({ version: '0.7.0' });
      },
      15_000,
    );
  });

  describe('AC-9: a body that is not JSON is no_version', () => {
    it('AC-9: read answers no_version for a body that is not JSON', async () => {
      const target = await server((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('<html>not json at all</html>');
      });
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'no_version',
      });
    });

    it('AC-9 boundary: an empty body is no_version, not unreachable', async () => {
      const target = await server(answersWith(200));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'no_version',
      });
    });
  });

  describe('AC-10: a missing or non-text field is no_version', () => {
    it('AC-10: read answers no_version when the field is absent', async () => {
      const target = await server(answersJson('{"name":"web"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'no_version',
      });
    });

    it('AC-10: read answers no_version when the field is a number', async () => {
      const target = await server(answersJson('{"version":7}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'no_version',
      });
    });

    it('AC-10 boundary: a nested field that is missing, an object or null is no_version', async () => {
      const absent = await server(answersJson('{"app":{}}'));
      const nested = await server(answersJson('{"app":{"version":{"text":"0.7.0"}}}'));
      const nothing = await server(answersJson('{"app":{"version":null}}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      for (const target of [absent, nested, nothing]) {
        await expect(
          client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'app.version'),
        ).resolves.toEqual({ error: 'no_version' });
      }
    });

    it('AC-10 boundary: a body that is not an object answers no_version', async () => {
      const target = await server(answersJson('"0.7.0"'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'no_version',
      });
    });
  });

  describe('AC-11: a text that parseVersion refuses is no_version', () => {
    it('AC-11: read answers no_version for the text not a version', async () => {
      const target = await server(answersJson('{"version":"not a version"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'no_version',
      });
    });

    it('AC-11 boundary: a two-number text, a package tag and an empty text are no_version', async () => {
      const twoNumbers = await server(answersJson('{"version":"1.2"}'));
      const packageTag = await server(answersJson('{"version":"web@1.2.3"}'));
      const empty = await server(answersJson('{"version":"   "}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      for (const target of [twoNumbers, packageTag, empty]) {
        await expect(
          client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version'),
        ).resolves.toEqual({ error: 'no_version' });
      }
    });
  });

  describe('AC-12: only own properties of objects are walked', () => {
    it('AC-12: read answers no_version for the field constructor.name', async () => {
      const target = await server(answersJson('{"version":"0.7.0"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(
        client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'constructor.name'),
      ).resolves.toEqual({ error: 'no_version' });
    });

    it('AC-12 boundary: a prototype-named field and a field through an array are answered no_version', async () => {
      const prototype = await server(answersJson('{"version":"0.7.0"}'));
      const array = await server(answersJson('{"apps":[{"version":"0.7.0"}]}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(
        client.read(`http://${ALLOWED_HOST}:${prototype.port}/version`, '__proto__.version'),
      ).resolves.toEqual({ error: 'no_version' });
      await expect(
        client.read(`http://${ALLOWED_HOST}:${array.port}/version`, 'apps.0.version'),
      ).resolves.toEqual({ error: 'no_version' });
    });
  });

  describe('a failed read keeps the address out of the log', () => {
    it('a read that answers an error logs neither the address nor the body', async () => {
      const target = await server(answersJson('{"version":"not a version","secret":"s3cr3t"}'));
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });
      const levels = [
        Logger.prototype.log,
        Logger.prototype.warn,
        Logger.prototype.error,
        Logger.prototype.debug,
      ];
      const spies = levels.map((level) => level as unknown as Mock);
      for (const spy of spies) spy.mockClear();

      await expect(
        client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version'),
      ).resolves.toEqual({ error: 'no_version' });

      const calls = spies.flatMap((spy) => spy.mock.calls as unknown[][]);
      const logged = calls.map((call) => call.join(' ')).join('\n');
      expect(logged).not.toContain(ALLOWED_HOST);
      expect(logged).not.toContain('s3cr3t');
      expect(logged).toBe('');
    });
  });

  describe('the bounds of one read', () => {
    it('a read is bounded by 5 seconds and 65536 bytes of body', () => {
      expect(VERSION_READ_TIMEOUT_MS).toBe(5000);
      expect(VERSION_BODY_MAX_BYTES).toBe(65536);
    });
  });

  describe('a read that reaches nothing is unreachable, not a rejection', () => {
    it('an address with no listener answers unreachable instead of rejecting', async () => {
      const port = await closedPort();
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });
    });

    it('a connection reset before the body ends answers unreachable instead of rejecting', async () => {
      const target = await server((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"version":');
        req.socket.destroy();
      });
      const { client } = makeClient({ config: { allowedHostnames: [ALLOWED_HOST] } });

      await expect(client.read(`http://${ALLOWED_HOST}:${target.port}/version`, 'version')).resolves.toEqual({
        error: 'unreachable',
      });
    });
  });
});
