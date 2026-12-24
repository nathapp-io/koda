import type { Readable } from 'node:stream';
import type { MockContent } from './mock-read.service';

export type BinaryReply = {
  type(contentType: string): BinaryReply;
  header(name: string, value: string): BinaryReply;
  send(body: Readable): unknown;
};

/**
 * Answers the bytes of one mock version, bypassing the JSON envelope. They are HTML written by a model, so they are
 * only ever a download: never `text/html`, never inline.
 */
export function sendMockContent(reply: BinaryReply, content: MockContent): unknown {
  return reply
    .type('application/octet-stream')
    .header('Content-Length', String(content.bytes))
    .header('Content-Disposition', `attachment; filename="${content.fileName}"`)
    .header('X-Content-Type-Options', 'nosniff')
    // A stored version never changes.
    .header('Cache-Control', 'private, max-age=86400')
    .send(content.body);
}
