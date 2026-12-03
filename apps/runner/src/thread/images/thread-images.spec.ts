import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { ThreadImageRef } from '@nathapp/fleet-protocol';
import {
  IMAGES_CHECKSUM_MISMATCH_REASON, IMAGES_FETCH_FAILED_REASON, IMAGES_TOO_LARGE_REASON, encodedCharsOf, prepareTurnImages,
  type ThreadImageFetcher,
} from './thread-images';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 4, 5, 6]);

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function ref(id: string, mime: string, bytes: Uint8Array, sha = sha256(bytes)): ThreadImageRef {
  return { id, mime, sha256: sha, sizeBytes: bytes.byteLength };
}

/** A fetcher answering each image id from `bytes`, and rejecting an id it does not know. */
function fetcherFor(bytes: Record<string, Uint8Array>, calls: Array<[string, string, number]> = []): ThreadImageFetcher {
  return {
    async fetch(args) {
      calls.push([args.jobId, args.imageId, args.leaseEpoch]);
      const found = bytes[args.imageId];
      if (found === undefined) throw new Error('404 threadNotFound');
      return found;
    },
  };
}

describe('prepareTurnImages (US-012)', () => {
  test('US-012 AC-1: two refs answer two attachments in ref order, with the ref mime and the base64 of the bytes', async () => {
    const refs = [ref('img-1', 'image/png', PNG), ref('img-2', 'image/gif', GIF)];
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, refs, fetcher: fetcherFor({ 'img-1': PNG, 'img-2': GIF }),
    });
    expect(result).toEqual({
      ok: true,
      images: [
        { mimeType: 'image/png', data: Buffer.from(PNG).toString('base64') },
        { mimeType: 'image/gif', data: Buffer.from(GIF).toString('base64') },
      ],
    });
  });

  test('US-012 AC-2: bytes that hash differently from ref.sha256 answer the checksum refusal', async () => {
    const other = new Uint8Array([9, 9, 9]);
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, refs: [ref('img-1', 'image/png', PNG)], fetcher: fetcherFor({ 'img-1': other }),
    });
    expect(result).toEqual({ ok: false, reason: IMAGES_CHECKSUM_MISMATCH_REASON });
    expect(IMAGES_CHECKSUM_MISMATCH_REASON).toBe('An image did not match its checksum; resend the message.');
  });

  test('US-012 AC-3: a fetcher that rejects answers the fetch refusal', async () => {
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, refs: [ref('img-1', 'image/png', PNG)], fetcher: fetcherFor({}),
    });
    expect(result).toEqual({ ok: false, reason: IMAGES_FETCH_FAILED_REASON });
    expect(IMAGES_FETCH_FAILED_REASON).toBe('An image could not be fetched; resend the message.');
  });

  test('US-012: each ref is fetched in order with the job id and the lease epoch', async () => {
    const calls: Array<[string, string, number]> = [];
    const refs = [ref('img-1', 'image/png', PNG), ref('img-2', 'image/gif', GIF)];
    await prepareTurnImages({ jobId: 'job-9', leaseEpoch: 3, refs, fetcher: fetcherFor({ 'img-1': PNG, 'img-2': GIF }, calls) });
    expect(calls).toEqual([['job-9', 'img-1', 3], ['job-9', 'img-2', 3]]);
  });

  test('US-012: a runner with no fetch transport refuses instead of sending the turn without its images', async () => {
    const result = await prepareTurnImages({ jobId: 'job-1', leaseEpoch: 7, refs: [ref('img-1', 'image/png', PNG)] });
    expect(result).toEqual({ ok: false, reason: IMAGES_FETCH_FAILED_REASON });
  });

  test('US-012: the first failing ref answers its refusal and the later ones are not fetched', async () => {
    const calls: Array<[string, string, number]> = [];
    const refs = [ref('img-1', 'image/png', PNG), ref('img-2', 'image/gif', GIF)];
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, refs, fetcher: fetcherFor({ 'img-1': new Uint8Array([7]) }, calls),
    });
    expect(result).toEqual({ ok: false, reason: IMAGES_CHECKSUM_MISMATCH_REASON });
    expect(calls.map(([, imageId]) => imageId)).toEqual(['img-1']);
  });
});

/**
 * B4: the raw message budget is not the encoded budget. Each image pads to a multiple of four base64 characters on its
 * own, so a set that totals the accepted 15,728,640 raw bytes can encode to 20,971,524 characters — four over the
 * 20,971,520 nax-agent accepts — and the session would refuse the whole attachment set.
 */
describe('prepareTurnImages keeps the encoded total inside nax-agent\'s cap (B4)', () => {
  /** The reviewer's set: 3,932,092 + 3 x 3,932,160 + 68 bytes = 15,728,640 raw, 20,971,524 encoded. */
  const sizes = [3_932_092, 3_932_160, 3_932_160, 3_932_160, 68];

  function refOfSize(id: string, sizeBytes: number): ThreadImageRef {
    return { id, mime: 'image/png', sha256: 'a'.repeat(64), sizeBytes };
  }

  test('B4: encodedCharsOf counts each image\'s own padding', () => {
    // One image of three bytes is four characters; one of four bytes is eight, because it pads on its own.
    expect(encodedCharsOf([{ sizeBytes: 3 }, { sizeBytes: 3 }])).toBe(8);
    expect(encodedCharsOf([{ sizeBytes: 4 }])).toBe(8);
    expect(encodedCharsOf(sizes.map((sizeBytes, index) => refOfSize(`img-${index}`, sizeBytes)))).toBe(20_971_524);
    // The raw total is exactly the message budget the API accepts.
    expect(sizes.reduce((total, size) => total + size, 0)).toBe(15_728_640);
  });

  test('B4: a set that encodes past the cap is refused before anything is fetched', async () => {
    const fetched: string[] = [];
    const refs = sizes.map((sizeBytes, index) => refOfSize(`img-${index}`, sizeBytes));
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, refs,
      fetcher: { async fetch(args) { fetched.push(args.imageId); return new Uint8Array([]); } },
    });
    expect(result).toEqual({ ok: false, reason: IMAGES_TOO_LARGE_REASON });
    expect(fetched).toEqual([]);
    expect(IMAGES_TOO_LARGE_REASON).toBe('The images are too large to send together; resend with fewer or smaller images.');
  });

  test('B4: the boundary itself is allowed, so a set that encodes to exactly the cap still sends', async () => {
    // Four images at the per-image cap: 15,728,640 raw and 20,971,520 encoded, one character under the refusal.
    const bytes = new Uint8Array([1, 2, 3]);
    const refs = [0, 1, 2, 3].map((index) => ({ ...refOfSize(`img-${index}`, 3_932_160), sha256: sha256(bytes) }));
    expect(encodedCharsOf(refs)).toBe(20_971_520);
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, refs, fetcher: { async fetch() { return bytes; } },
    });
    expect(result.ok).toBe(true);
  });
});

/**
 * Fix round 1 (F1): a run that stops while its images are being read must not keep reading them. The read carries the
 * run's lifetime signal, so an abort between two refs ends the preparation there.
 */
describe('prepareTurnImages aborts with the run (US-012 fix round 1)', () => {
  test('US-012 F1: an aborted signal stops the read before the next ref', async () => {
    const controller = new AbortController();
    const fetched: string[] = [];
    const refs = [ref('img-1', 'image/png', PNG), ref('img-2', 'image/gif', GIF)];
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, refs, signal: controller.signal,
      fetcher: {
        async fetch(args) {
          fetched.push(args.imageId);
          controller.abort();
          return args.imageId === 'img-1' ? PNG : GIF;
        },
      },
    });
    expect(fetched).toEqual(['img-1']);
    expect(result).toEqual({ ok: false, reason: IMAGES_FETCH_FAILED_REASON });
  });

  test('US-012 F1: a signal already aborted reads nothing at all', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetched: string[] = [];
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, refs: [ref('img-1', 'image/png', PNG)], signal: controller.signal,
      fetcher: { async fetch(args) { fetched.push(args.imageId); return PNG; } },
    });
    expect(fetched).toEqual([]);
    expect(result).toEqual({ ok: false, reason: IMAGES_FETCH_FAILED_REASON });
  });

  test('US-012 F1: a live signal reads every ref in order', async () => {
    const controller = new AbortController();
    const fetched: string[] = [];
    const result = await prepareTurnImages({
      jobId: 'job-1', leaseEpoch: 7, signal: controller.signal,
      refs: [ref('img-1', 'image/png', PNG), ref('img-2', 'image/gif', GIF)],
      fetcher: { async fetch(args) { fetched.push(args.imageId); return args.imageId === 'img-1' ? PNG : GIF; } },
    });
    expect(fetched).toEqual(['img-1', 'img-2']);
    expect(result).toEqual({ ok: true, images: [
      { mimeType: 'image/png', data: Buffer.from(PNG).toString('base64') },
      { mimeType: 'image/gif', data: Buffer.from(GIF).toString('base64') },
    ] });
  });
});
