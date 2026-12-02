type Done = (err: Error | null, body?: unknown) => void;
type FastifyLike = { addContentTypeParser: (type: string, parser: (req: unknown, payload: unknown, done: Done) => void) => void };

/**
 * thread-images US-004: the four image types a thread upload accepts. Each parser only passes the raw
 * stream through, exactly as the bundle and log ones do, so the upload service meters the bytes itself
 * (`readCappedBody`) and sniffs the type from them — the declared `Content-Type` never decides the
 * stored `mime`. Any other content type keeps Fastify's own 415.
 */
const IMAGE_CONTENT_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/**
 * Fleet bundle uploads (spec §3.3, plan D12): pass the raw application/gzip stream to the
 * handler unbuffered. The size cap is enforced by the ArtifactStore while streaming; the
 * JSON raw-body hook only buffers application/json, so it never touches these bodies.
 */
export function registerBundleContentParser(fastify: FastifyLike): void {
  fastify.addContentTypeParser('application/gzip', (_req, payload, done) => done(null, payload));
  for (const type of IMAGE_CONTENT_TYPES) {
    fastify.addContentTypeParser(type, (_req, payload, done) => done(null, payload));
  }
}

/** Fleet log uploads (S2a §2.2): raw stream; LogUploadService counts the bytes itself (plan D312). */
export function registerLogContentParser(fastify: FastifyLike): void {
  fastify.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
}
