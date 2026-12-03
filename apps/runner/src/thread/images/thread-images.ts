import { createHash } from 'node:crypto';
import type { ThreadImageRef } from '@nathapp/fleet-protocol';
import { MAX_REQUEST_IMAGE_BASE64_CHARS, validateImageAttachments } from '@nathapp/nax-agent';
import type { ImageAttachment } from '@nathapp/nax-agent';

/**
 * US-012: the reasons a turn is refused for its images. Each one is written into the refused turn's
 * `turn_end.error.message`, which the API ingest shows as the assistant message's error; each one tells the person
 * in the thread what to do next, because the session stays open.
 */
export const IMAGES_UNSUPPORTED_REASON = 'This model does not read images; pick a model that does or resend without them.';
export const IMAGES_FETCH_FAILED_REASON = 'An image could not be fetched; resend the message.';
export const IMAGES_CHECKSUM_MISMATCH_REASON = 'An image did not match its checksum; resend the message.';
/**
 * B4: a set every image of which is inside its own caps, and the whole of which is inside the message's raw byte
 * budget, can still encode past what nax-agent accepts for one request. Each image is encoded on its own, so each one
 * pads to a multiple of four characters and the encoded total runs up to four characters per image over the raw
 * budget's four-thirds. That is refused here rather than handed to a session that rejects it as a broken send.
 */
export const IMAGES_TOO_LARGE_REASON = 'The images are too large to send together; resend with fewer or smaller images.';

/** What one image read needs: this job epoch, so the API can fence the read the way it fences a bundle upload. */
export interface ThreadImageFetchArgs {
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly imageId: string;
  readonly signal?: AbortSignal;
}

/** The image transport `daemon.ts` wires over `ServerClient.getThreadImage`. */
export interface ThreadImageFetcher {
  fetch(args: ThreadImageFetchArgs): Promise<Uint8Array>;
}

export interface PrepareTurnImagesInput {
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly refs: readonly ThreadImageRef[];
  /** Absent when the runner was wired without one: that refuses the turn rather than stripping its images. */
  readonly fetcher?: ThreadImageFetcher;
  readonly signal?: AbortSignal;
}

export type PrepareTurnImagesResult =
  | { readonly ok: true; readonly images: ImageAttachment[] }
  | { readonly ok: false; readonly reason: string };

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * B4: the base64 characters a set of refs costs once each one is encoded on its own — `4 * ceil(size / 3)` per image,
 * exactly what `Buffer.from(bytes).toString('base64')` produces. This is the number nax-agent's request cap applies
 * to, and it is read from the refs alone, so an over-large set is refused before a single byte is fetched.
 */
export function encodedCharsOf(refs: readonly Pick<ThreadImageRef, 'sizeBytes'>[]): number {
  return refs.reduce((total, ref) => total + 4 * Math.ceil(ref.sizeBytes / 3), 0);
}

/**
 * US-012: the images a turn carries, ready for `session.send(text, { images })`. Each ref is read in ref order and
 * its bytes must hash to the `sha256` the API recorded when the image was attached — the checksum is what makes the
 * fetch trustworthy, so a mismatch is a refusal and never a substitution.
 *
 * The first failure answers a reason. A runner with no transport, a read the API refuses and a body the transport
 * gave up on are the same answer: the image could not be fetched. Anything that would drop an image and send the text
 * alone is a refusal, because a turn sent without the image it was written about is worse than a turn that asks to be
 * resent.
 */
export async function prepareTurnImages(input: PrepareTurnImagesInput): Promise<PrepareTurnImagesResult> {
  // B4: the encoded total is the cap nax-agent actually holds, and it is known from the refs before any read. A set
  // that cannot fit is refused here, so an over-large message never drains the thread's connections to be rejected.
  if (encodedCharsOf(input.refs) > MAX_REQUEST_IMAGE_BASE64_CHARS) return { ok: false, reason: IMAGES_TOO_LARGE_REASON };
  const images: ImageAttachment[] = [];
  for (const ref of input.refs) {
    // Fix round 1 (F1): the read carries the run's lifetime, and a run that has already stopped must not read the
    // next image — the turn it was for can no longer be sent. A read abandoned between refs is the same answer as a
    // read the transport refused; the run that aborted it drops the result instead of writing it.
    if (input.signal?.aborted === true) return { ok: false, reason: IMAGES_FETCH_FAILED_REASON };
    const fetcher = input.fetcher;
    if (fetcher === undefined) return { ok: false, reason: IMAGES_FETCH_FAILED_REASON };
    let bytes: Uint8Array;
    try {
      bytes = await fetcher.fetch({
        jobId: input.jobId,
        leaseEpoch: input.leaseEpoch,
        imageId: ref.id,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    } catch {
      return { ok: false, reason: IMAGES_FETCH_FAILED_REASON };
    }
    if (sha256Hex(bytes) !== ref.sha256) return { ok: false, reason: IMAGES_CHECKSUM_MISMATCH_REASON };
    images.push({ mimeType: ref.mime, data: Buffer.from(bytes).toString('base64') });
  }
  // B4, the defensive half: nax-agent owns what it accepts, so the prepared set is put through its own rule before a
  // session ever sees it. A set it would refuse is this turn's refusal, never a send that breaks mid-turn.
  if (validateImageAttachments(images) !== undefined) return { ok: false, reason: IMAGES_TOO_LARGE_REASON };
  return { ok: true, images };
}
