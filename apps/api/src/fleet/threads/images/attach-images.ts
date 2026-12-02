/**
 * thread-images US-005: the attach a send performs inside its own transaction.
 *
 * `PrismaChatThreadRepository.sendMessage` calls this after the message row exists and before the
 * `THREAD_INPUT` command or the turn's job, so the message and its images commit together: a send that
 * fails afterwards leaves neither. Position comes from the caller's array order, never from `createdAt`,
 * so a client that names B before A gets B first in the message and for the runner.
 *
 * One row is taken by one message: every update matches `attachedAt` still null, so a row another send
 * already attached is left alone and is not answered as this message's image. The two projections at the
 * bottom are the only shapes that leave this module — the public message image (no bytes, no storage key)
 * and the runner's ref (id, mime, digest and size; never bytes, never the storage key).
 *
 * The eligibility rules (shape, ownership, scope, expiry, total size and the single counted update that
 * replaces the per-image updates below) are US-006's; this story is the valid attach path.
 */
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

/** The public projection of one attached image, as every message read answers it. */
export function toMessageImage(row: MessageImageRow): ChatMessageImage {
  return { id: row.id, mime: row.mime, width: row.width, height: row.height, expired: row.expiredAt !== null };
}

/** The runner's ref for one attached image: identity, type, digest and size — never bytes. */
export function toThreadImageRef(row: AttachedImage): ThreadImageRef {
  return { id: row.id, mime: row.mime, sha256: row.sha256, sizeBytes: row.sizeBytes };
}

/**
 * Attaches `input.imageIds` to `input.messageId`, in array order, and answers the images it attached.
 *
 * No ids is the plain text send: nothing is read and nothing is written. An id the fleet does not know
 * (or one this send could not take) is skipped rather than failing the send, which is what keeps a
 * malformed request US-006's refusal to make.
 */
export async function attachImages(client: PrismaClient, input: AttachImagesInput): Promise<AttachedImage[]> {
  if (input.imageIds.length === 0) return [];
  const wanted = [...new Set(input.imageIds)];
  const rows = await client.chatImage.findMany({
    where: { id: { in: wanted }, attachedAt: null },
    // The per-message cap bounds the read: a request naming more ids than a message may carry reads no more
    // than a legal message can hold (US-006 refuses the oversized request itself).
    take: THREAD_IMAGE_LIMITS.maxImages,
    select: { id: true, mime: true, sha256: true, sizeBytes: true, width: true, height: true, expiredAt: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const attachedAt = new Date();
  const attached: AttachedImage[] = [];
  for (const [position, id] of input.imageIds.entries()) {
    const row = byId.get(id);
    if (!row) continue;
    const { count } = await client.chatImage.updateMany({
      where: { id, attachedAt: null },
      data: { threadId: input.threadId, messageId: input.messageId, position, attachedAt },
    });
    if (count === 0) continue;
    attached.push(row);
  }
  return attached;
}
