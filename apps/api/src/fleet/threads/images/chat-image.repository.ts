/**
 * thread-images US-003: the `ChatImage` repository contract.
 *
 * One row is one uploaded image. `create` writes only the columns an upload knows (the id its storage
 * key names, the uploader, the mime, the byte count and digest, the dimensions and the key); the attach
 * columns stay null until a send attaches the row to a message (`attach-images.ts`, US-005, writes them
 * inside the send transaction through its own Prisma update).
 *
 * The reads serve three paths: the image reads and the runner read (`findAttachedForThread`,
 * `findAttachedForJob`), and the two retention passes (`findExpirable` for attached images past their
 * window, `findStaleUnattached` for uploads that were never sent). Both scans page by `id` — rows with
 * `id` greater than the cursor, in ascending `id` order — so a row that keeps failing is passed over by
 * the next page instead of holding the pass on one page.
 *
 * `CHAT_IMAGE_REPOSITORY` is provided by `ThreadsModule` only and never exported: the repository is
 * module-internal, and the send transaction, `findThreadAssign` and the message reads keep their own
 * Prisma queries.
 */

/** The token the repository is provided under, inside `ThreadsModule`. */
export const CHAT_IMAGE_REPOSITORY = Symbol('CHAT_IMAGE_REPOSITORY');

/** One stored image, as every read path answers it. */
export interface ChatImage {
  id: string;
  /** A User or an Agent id (no foreign key, as on `ChatThread`). */
  uploaderId: string;
  /** Null for an image uploaded into a workspace thread. */
  projectId: string | null;
  threadId: string | null;
  messageId: string | null;
  /** The image's place in its message, in send order. */
  position: number | null;
  /** One of `image/png`, `image/jpeg`, `image/gif`, `image/webp`, as the bytes sniff. */
  mime: string;
  sizeBytes: number;
  /** Lowercase hex SHA-256 of the stored bytes. */
  sha256: string;
  /** Null for JPEG, whose header the sniffer does not read. */
  width: number | null;
  height: number | null;
  /** The artifact-store key: `thread-images/<id>`. */
  storageKey: string;
  createdAt: Date;
  attachedAt: Date | null;
  expiredAt: Date | null;
}

/**
 * The row an upload writes. `id` comes from the caller because the storage key names it, and the attach
 * columns and `createdAt` are the table's defaults.
 */
export type NewChatImage = Pick<
  ChatImage,
  'id' | 'uploaderId' | 'projectId' | 'mime' | 'sizeBytes' | 'sha256' | 'width' | 'height' | 'storageKey'
>;

export interface ChatImageRepository {
  /** Stores an upload's row and answers it as stored. */
  create(row: NewChatImage): Promise<ChatImage>;
  /** How many of the uploader's images are not attached yet — the per-user upload quota. */
  countUnattached(uploaderId: string): Promise<number>;
  /**
   * The image when it is attached to a message of this thread, else null. Scoped by the attached
   * message's thread, not the stored `threadId`. An expired image is still answered: the read path
   * decides 410.
   */
  findAttachedForThread(threadId: string, imageId: string): Promise<ChatImage | null>;
  /** The image when it is attached to a message of the job's thread, else null. An expired image is still answered. */
  findAttachedForJob(jobId: string, imageId: string): Promise<ChatImage | null>;
  /** Attached, unexpired images attached before `before`, at most `limit`, in `id` order after `afterId`. */
  findExpirable(before: Date, afterId: string | null, limit: number): Promise<ChatImage[]>;
  /** Marks an attached image expired, so the read paths answer 410 for it. */
  markExpired(id: string, at: Date): Promise<void>;
  /** Images never attached, created before `before`, at most `limit`, in `id` order after `afterId`. */
  findStaleUnattached(before: Date, afterId: string | null, limit: number): Promise<ChatImage[]>;
  /** Deletes the row only while it is still unattached; true when it deleted one. */
  deleteIfUnattached(id: string): Promise<boolean>;
  /**
   * Pre-release review R5: deletes the caller's own unattached upload in the given scope (a project id, or
   * null for a workspace upload) and answers the deleted row; null when no such row was deleted (not theirs,
   * another scope, attached, or already gone). An attach racing the delete wins: the delete is conditional.
   */
  deleteUnattachedOwned(id: string, uploaderId: string, projectId: string | null): Promise<ChatImage | null>;
}
