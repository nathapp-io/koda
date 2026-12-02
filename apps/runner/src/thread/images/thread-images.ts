import { createHash } from 'node:crypto';
import type { ThreadImageRef } from '@nathapp/fleet-protocol';
import type { ImageAttachment } from '@nathapp/nax-agent';

/**
 * US-012: the three reasons a turn is refused for its images. Each one is written into the refused turn's
 * `turn_end.error.message`, which the API ingest shows as the assistant message's error; each one tells the person
 * in the thread what to do next, because the session stays open.
 */
export const IMAGES_UNSUPPORTED_REASON = 'This model does not read images; pick a model that does or resend without them.';
export const IMAGES_FETCH_FAILED_REASON = 'An image could not be fetched; resend the message.';
export const IMAGES_CHECKSUM_MISMATCH_REASON = 'An image did not match its checksum; resend the message.';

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
  return { ok: true, images };
}
