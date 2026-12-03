import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Readable } from 'stream';
import { registerBundleContentParser, registerLogContentParser } from './bundle-content-parser';
import { registerRawBodyHook } from './raw-body.hook';

/** One registered parser, as Fastify calls it for a body of its content type. */
type Parser = (req: unknown, payload: unknown, done: (err: Error | null, body?: unknown) => void) => void;

/** A `FastifyLike` double that records the parser each content type is registered with. */
function collectParsers(register: (fastify: never) => void): Record<string, Parser> {
  const parsers: Record<string, Parser> = {};
  register({ addContentTypeParser: (type: string, parser: Parser) => { parsers[type] = parser; } } as never);
  return parsers;
}

describe('registerBundleContentParser (production adapter, plan D12)', () => {
  it('hands a 2 MiB gzip body to the handler as a stream, past the 1 MiB JSON cap', async () => {
    const fastify = new FastifyAdapter().getInstance();
    registerRawBodyHook(fastify as never);
    registerBundleContentParser(fastify as never);
    fastify.put('/up', async (req) => {
      let bytes = 0;
      for await (const chunk of req.body as AsyncIterable<Buffer>) bytes += chunk.length;
      return { bytes, stream: req.body instanceof Readable };
    });
    const res = await fastify.inject({ method: 'PUT', url: '/up', headers: { 'content-type': 'application/gzip' }, payload: Buffer.alloc(2 * 1024 * 1024) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ bytes: 2 * 1024 * 1024, stream: true });
    await fastify.close();
  });

  // thread-images US-004 AC-14: the four image types join the same registration function, and the
  // gzip parser beside them must keep handing the untouched stream to `done` — a parser that
  // buffered, replaced or consumed the payload would break every bundle upload.
  it('AC-14: after the image types register, application/gzip still passes the payload stream to done unchanged', () => {
    const parsers = collectParsers(registerBundleContentParser);
    expect(Object.keys(parsers).sort()).toEqual(['application/gzip', 'image/gif', 'image/jpeg', 'image/png', 'image/webp']);

    const payload = Readable.from([Buffer.from('a gzip body')]);
    const done = vi.fn();
    parsers['application/gzip']?.({}, payload, done);

    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(null, payload);
  });
});

describe('registerLogContentParser (production adapter, S2a 1a)', () => {
  it('hands a 2 MiB octet-stream body to the handler as a stream, past the 1 MiB JSON cap', async () => {
    const fastify = new FastifyAdapter().getInstance();
    registerRawBodyHook(fastify as never);
    registerLogContentParser(fastify as never);
    fastify.put('/up', async (req) => {
      let bytes = 0;
      for await (const chunk of req.body as AsyncIterable<Buffer>) bytes += chunk.length;
      return { bytes, stream: req.body instanceof Readable };
    });
    const res = await fastify.inject({ method: 'PUT', url: '/up', headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(2 * 1024 * 1024) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ bytes: 2 * 1024 * 1024, stream: true });
    await fastify.close();
  });

  // thread-images US-004 AC-15: the log parser is untouched by the image registration, and must keep
  // passing the original payload stream to `done`.
  it('AC-15: application/octet-stream still passes the payload stream to done unchanged', () => {
    const parsers = collectParsers(registerLogContentParser);
    expect(Object.keys(parsers)).toEqual(['application/octet-stream']);

    const payload = Readable.from([Buffer.from('a log chunk')]);
    const done = vi.fn();
    parsers['application/octet-stream']?.({}, payload, done);

    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(null, payload);
  });
});
