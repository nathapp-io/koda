/**
 * thread-images US-005/US-006: the attach a send performs inside its own transaction.
 *
 * `PrismaChatThreadRepository.sendMessage` calls this after the message row exists and before the
 * `THREAD_INPUT` command or the turn's job, so the message and its images commit together: a send that
 * fails afterwards leaves neither. Position comes from the caller's array order, never from `createdAt`,
 * so a client that names B before A gets B first in the message and for the runner.
 *
 * US-006 owns the refusals, and every one of them is thrown from inside that transaction so the message
 * row it already wrote rolls back with it:
 * - `validateImageIds` is the shape rule (an array of at most ten distinct ids in the upload id shape),
 *   and both the project and the workspace send run it before their send transaction opens;
 * - every named id must be the sender's own upload, unattached, unexpired, and in the thread's scope
 *   (the thread's project, or no project for a workspace thread);
 * - the images must total at most `THREAD_IMAGE_LIMITS.maxMessageBytes`, and their base64 encodings at most
 *   nax-agent's per-message cap (each image pads on its own, so the two are not the same check);
 * - one conditional `updateMany` takes every row at once, matching `attachedAt` still null, and a count
 *   below the number of ids refuses the send. Two sends to different threads naming one image both read
 *   it as free; only the first update matches, so exactly one send commits and the other rolls back.
 * Positions are written after that counted update, in input order: `updateMany` sets one value for the
 * whole set, so the per-row position needs its own write inside the same transaction.
 *
 * The two projections at the bottom are the only shapes that leave this module — the public message image
 * (no bytes, no storage key) and the runner's ref (id, mime, digest and size; never bytes, never the
 * storage key).
 */
import { ValidationAppException } from '@nathapp/nestjs-common';
import type { PrismaClient } from '../../../generated/prisma/client';
import { THREAD_IMAGE_LIMITS, type ThreadImageRef } from '../../common/thread-jobs';
import type { ChatMessageImage } from '../domain/chat-thread.domain';

/** What a send attaches: the message, its thread, the scope's project (null for a workspace thread) and the image ids in send order. */
export interface AttachImagesInput {
  threadId: string;
  messageId: string;
  /** The thread's project, or null for a workspace thread — where an uploaded image stores no project. */
  projectId: string | null;
  /** The sender's User or Agent id: the images must be this principal's own uploads (US-006). */
  senderId: string;
  imageIds: readonly string[];
}

/** The columns one image row answers from: enough for the message projection and the runner ref. */
export interface MessageImageRow {
  id: string;
  mime: string;
  width: number | null;
  height: number | null;
  expiredAt: Date | null;
}

/** An image this send attached, with the digest and size the runner's ref carries. */
export interface AttachedImage extends MessageImageRow {
  sha256: string;
  sizeBytes: number;
}

/** The columns a message read asks of its images (`orderBy` position, ascending). */
export const MESSAGE_IMAGES_INCLUDE = {
  orderBy: { position: 'asc' },
  select: { id: true, mime: true, width: true, height: true, expiredAt: true },
} as const;

/** The id shape an upload's id takes: `^[a-z0-9]{1,40}$`. */
const IMAGE_ID = /^[a-z0-9]{1,40}$/;

/**
 * US-006: the shape of a send's `imageIds` — an omitted key (`undefined`) is the text-only send, otherwise an
 * array of at most `THREAD_IMAGE_LIMITS.maxImages` distinct ids in the upload id shape.
 *
 * A malformed list is refused as `threads.input` with `reason: 'images'` before the send transaction opens,
 * so nothing is read or written for it. A supplied `null` is malformed, not omitted: the client sent the key
 * and it is not an array. The rule lives here, next to the attach that consumes the list, and both send
 * services call it: the project route and the workspace route share one shape rule.
 */
export function validateImageIds(value: unknown): string[] {
  if (value === undefined) return [];
  const invalid = (): ValidationAppException => new ValidationAppException({ reason: 'images' }, 'threads.input');
  if (!Array.isArray(value)) throw invalid();
  if (value.length > THREAD_IMAGE_LIMITS.maxImages) throw invalid();
  if (value.some((id) => typeof id !== 'string' || !IMAGE_ID.test(id))) throw invalid();
  if (new Set(value).size !== value.length) throw invalid();
  return value as string[];
}

/** The public projection of one attached image, as every message read answers it. */
export function toMessageImage(row: MessageImageRow): ChatMessageImage {
  return { id: row.id, mime: row.mime, width: row.width, height: row.height, expired: row.expiredAt !== null };
}

/** The runner's ref for one attached image: identity, type, digest and size — never bytes. */
export function toThreadImageRef(row: AttachedImage): ThreadImageRef {
  return { id: row.id, mime: row.mime, sha256: row.sha256, sizeBytes: row.sizeBytes };
}

/** An image this send may not take: unknown, another uploader's, already attached, expired, or another scope's. */
const imageInvalid = (): ValidationAppException => new ValidationAppException({}, 'threads.imageInvalid');

/**
 * nax-agent's own per-message cap, in base64 characters (`MAX_REQUEST_IMAGE_BASE64_CHARS`). It stays out of
 * `THREAD_IMAGE_LIMITS` on purpose: that object mirrors the protocol's raw-byte limits. Each image is encoded on its
 * own, so the encoded total is `4 * ceil(sizeBytes / 3)` per image, which can run over this cap while the raw total is
 * still inside `maxMessageBytes`: 3,932,160 bytes encode to exactly 5,242,880 characters (the per-image cap), but
 * 3,932,092 bytes encode to 5,242,792, eight more than their share of the budget (B4).
 */
const MAX_MESSAGE_BASE64_CHARS = 20_971_520;

/**
 * The base64 characters a set of images costs once each one is encoded on its own — the number nax-agent's per-message
 * cap applies to, and the number the raw-byte budget cannot stand in for.
 */
export function encodedCharsOf(rows: readonly { sizeBytes: number }[]): number {
  return rows.reduce((total, row) => total + 4 * Math.ceil(row.sizeBytes / 3), 0);
}

/**
 * Attaches `input.imageIds` to `input.messageId`, in array order, and answers the images it attached.
 *
 * No ids is the plain text send: nothing is read and nothing is written. Any refusal throws, which is what
 * makes the caller's transaction roll back the message row it already created — the thread is left with no
 * message and no command.
 */
export async function attachImages(client: PrismaClient, input: AttachImagesInput): Promise<AttachedImage[]> {
  if (input.imageIds.length === 0) return [];
  const wanted = [...input.imageIds];
  // One read for the whole request: existence, ownership, scope, attach state, expiry and size come from the
  // same snapshot, so a refusal below is judged on what the send actually named. `take` bounds the read to
  // the most ids a legal message may carry (the shape rule refuses anything longer before this point).
  const rows = await client.chatImage.findMany({
    where: { id: { in: wanted } },
    take: THREAD_IMAGE_LIMITS.maxImages,
    select: { id: true, uploaderId: true, projectId: true, attachedAt: true, mime: true, sha256: true, sizeBytes: true, width: true, height: true, expiredAt: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  // A missing row is an unknown id, an id of another uploader, one already attached, an expired one, or one
  // uploaded into another scope: every one of them is the same refusal, and none of them is attachable.
  if (rows.length !== wanted.length) throw imageInvalid();
  let totalBytes = 0;
  for (const id of wanted) {
    const row = byId.get(id);
    if (!row || row.uploaderId !== input.senderId || row.attachedAt !== null || row.expiredAt !== null || row.projectId !== input.projectId) {
      throw imageInvalid();
    }
    totalBytes += row.sizeBytes;
  }
  if (totalBytes > THREAD_IMAGE_LIMITS.maxMessageBytes) throw new ValidationAppException({}, 'threads.imagesTooLarge');
  // B4: the raw budget alone lets a set through that nax-agent refuses once each image is encoded on its own, so the
  // encoded total is checked too — a message that passes here must be one a runner can actually send.
  if (encodedCharsOf(rows) > MAX_MESSAGE_BASE64_CHARS) throw new ValidationAppException({}, 'threads.imagesTooLarge');

  // The single counted update: it takes every row at once and only while the row is still unattached, so a
  // send that loses a race to another thread's send matches fewer rows than it named and is refused here.
  const attachedAt = new Date();
  const { count } = await client.chatImage.updateMany({
    where: { id: { in: wanted }, attachedAt: null },
    data: { threadId: input.threadId, messageId: input.messageId, attachedAt },
  });
  if (count !== wanted.length) throw imageInvalid();
  // The counted update cannot vary a column per row, so position (the client's array order) is written after it,
  // still inside the send's transaction: the rows are this message's own by now, so nothing can take them again.
  for (const [position, id] of wanted.entries()) {
    await client.chatImage.update({ where: { id }, data: { position } });
  }
  const attached: AttachedImage[] = [];
  for (const id of wanted) {
    const row = byId.get(id);
    // Unreachable: every id has a row (the length check above) and the shape rule refuses duplicates.
    if (!row) throw imageInvalid();
    attached.push({ id: row.id, mime: row.mime, width: row.width, height: row.height, expiredAt: row.expiredAt, sha256: row.sha256, sizeBytes: row.sizeBytes });
  }
  return attached;
}
