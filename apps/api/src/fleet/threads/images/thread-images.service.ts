import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { KodaPrincipal } from '../../../auth/principal/koda-principal.types';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository, type ThreadScope } from '../domain/chat-thread.domain';
import { AuditRecorder } from '../../../audit/audit-recorder.service';
import { readCappedBody } from '../../logs/read-capped-body';
import { THREAD_IMAGE_LIMITS } from '../../common/thread-jobs';
import { ARTIFACT_STORE, ArtifactStore } from '../../artifacts/artifact-store';
import { CHAT_IMAGE_REPOSITORY, ChatImageRepository } from './chat-image.repository';
import { imageDimensions, sniffImage, type ImageMime } from './image-sniff';
import { ThreadImageException } from './thread-image.exception';
import { ConflictAppException } from '../../../common/exceptions/conflict-app.exception';
import { FleetJobState } from '../../../common/enums';
import { FLEET_JOB_REPOSITORY, type IFleetJobRepository } from '../../jobs/domain/fleet-job.domain';
import { FenceService } from '../../sync/fence.service';
import { isThreadKind } from '../../common/thread-jobs';

/** The scope an upload belongs to: a project's id, or null for a workspace upload. */
export interface ThreadImageScope {
  projectId: string | null;
}

/** What an accepted upload answers, and the DTO the route returns (`ThreadImageDto`). */
export interface ThreadImageUpload {
  id: string;
  mime: ImageMime;
  sizeBytes: number;
  width: number | null;
  height: number | null;
}

/** Artifact-store operations used by upload and human image reads; the runner read also uses `stat`. */
type ThreadImageArtifactStore = Pick<ArtifactStore, 'put' | 'delete' | 'get'>;

/**
 * Thread image lifecycle entry point: uploads (US-004) and human thread reads (US-008).
 *
 * The order is the spec's, and it is load-bearing:
 * 1. the quota (`countUnattached`) is asked first, so a caller at the cap costs no read of the body;
 * 2. the body is read under the per-image cap — Fastify does not meter a raw stream;
 * 3. the type comes from the bytes (`sniffImage`), never from the declared `Content-Type`, so an SVG
 *    sent as `image/png` is refused;
 * 4. the digest is the API's own (`sha256`), which is why no client hash header is needed;
 * 5. the row is written last, and a failed insert deletes the object it stored: the store holds no
 *    bytes no row names.
 *
 * Project and workspace reads first resolve the thread through its visibility scope, then look up
 * the image attached to that thread. Runner reads remain part of US-009.
 */
@Injectable()
export class ThreadImagesService {
  private readonly logger = new Logger(ThreadImagesService.name);

  constructor(
    @Inject(CHAT_IMAGE_REPOSITORY) private readonly images: ChatImageRepository,
    @Inject(ARTIFACT_STORE) private readonly store: ThreadImageArtifactStore,
    @Inject(AuditRecorder) private readonly audit: Pick<AuditRecorder, 'audited'>,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: ChatThreadRepository,
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobs: Pick<IFleetJobRepository, 'lockById'>,
    private readonly fence: FenceService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  /**
   * Resolve visibility with the same repository scope as the message-list routes before looking up
   * an image. In particular, workspace scope is fenced to the caller id; project admins do not gain
   * visibility into another user's workspace thread.
   */
  async readForThread(
    scope: ThreadScope,
    caller: KodaPrincipal,
    threadId: string,
    imageId: string,
  ): Promise<{ mime: string; body: Readable }> {
    // The route guard has already checked the caller's required permission. Reassert the workspace
    // caller fence here so a future caller cannot use this service with a different user's scope.
    if (scope.kind === 'workspace' && scope.userId !== caller.id) throw new NotFoundAppException({}, 'threads.notFound');
    const thread = await this.threads.get(scope, threadId);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');

    const image = await this.images.findAttachedForThread(thread.id, imageId);
    if (!image) throw new ThreadImageException(404, 'threads.imageNotFound');
    if (image.expiredAt !== null) throw new ThreadImageException(410, 'threads.imageExpired');
    return { mime: image.mime, body: await this.getOrExpired(image.storageKey) };
  }

  /** Read only an image attached to the fenced THREAD job's conversation. */
  async readForRunner(runnerId: string, jobId: string, leaseEpochRaw: string | undefined, imageId: string): Promise<Readable> {
    const outcome = await this.txManager.run(async () => {
      const job = await this.jobs.lockById(jobId);
      if (!job || !isThreadKind(job.command)) return { kind: 'missing' as const };

      const leaseEpoch = Number(leaseEpochRaw);
      if (leaseEpochRaw === undefined || leaseEpochRaw.trim() === '' || !Number.isInteger(leaseEpoch) || leaseEpoch < 0) {
        return { kind: 'invalid-lease' as const };
      }
      if (!this.fence.holds(job, runnerId, leaseEpoch)) {
        await this.fence.abandon(runnerId, job, leaseEpoch);
        return { kind: 'fenced' as const };
      }
      if (job.state !== FleetJobState.ASSIGNED && job.state !== FleetJobState.RUNNING) {
        return { kind: 'state' as const, state: job.state };
      }
      const image = await this.images.findAttachedForJob(jobId, imageId);
      if (!image) return { kind: 'image-missing' as const };
      if (image.expiredAt !== null) return { kind: 'expired' as const };
      return { kind: 'ok' as const, storageKey: image.storageKey };
    });

    if (outcome.kind === 'missing' || outcome.kind === 'image-missing') throw new NotFoundAppException({}, 'threads.imageNotFound');
    if (outcome.kind === 'invalid-lease') throw new ConflictAppException({}, 'fleet.jobState');
    if (outcome.kind === 'fenced') throw new ConflictAppException({}, 'fleet.jobState');
    if (outcome.kind === 'state') throw new ConflictAppException({ state: outcome.state }, 'fleet.jobState');
    if (outcome.kind === 'expired') throw new ThreadImageException(410, 'threads.imageExpired');
    return this.getOrExpired(outcome.storageKey);
  }

  /**
   * Pre-release review R4-img: the retention pass deletes the object before it marks the row expired (so a
   * failed delete is retried), and a read in between finds an unexpired row with no bytes. That image is
   * expiring, so it answers 410 like an expired one rather than a 500.
   */
  private async getOrExpired(storageKey: string): Promise<Readable> {
    try {
      return await this.store.get(storageKey);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') throw new ThreadImageException(410, 'threads.imageExpired');
      throw error;
    }
  }

  async upload(scope: ThreadImageScope, callerId: string, contentType: string | undefined, body: Readable): Promise<ThreadImageUpload> {
    if ((await this.images.countUnattached(callerId)) >= THREAD_IMAGE_LIMITS.maxUnattachedPerUser) {
      throw new ThreadImageException(429, 'threads.imageQuota');
    }

    // Fastify already answers 415 for a content type it has no parser for; this keeps a direct caller
    // (a unit test, a future tool) on the same rule. It never decides the stored `mime`.
    if (!isImageContentType(contentType)) throw new ThreadImageException(415, 'threads.imageType');

    const maxBytes = THREAD_IMAGE_LIMITS.maxImageBytes;
    const read = await readCappedBody(body, maxBytes);
    if (read.ok === 'too_large') throw new ThreadImageException(413, 'threads.imageTooLarge');

    const bytes = read.bytes;
    const mime = sniffImage(bytes);
    // An empty body sniffs null too: "no bytes" is not an image.
    if (mime === null) throw new ThreadImageException(415, 'threads.imageType');

    const id = newImageId();
    const storageKey = `thread-images/${id}`;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await this.store.put(storageKey, Readable.from(bytes), { maxBytes, expectedSha256: sha256 });

    const { width, height } = imageDimensions(mime, bytes);
    const row = {
      id, uploaderId: callerId, projectId: scope.projectId, mime, sizeBytes: bytes.byteLength, sha256, width, height, storageKey,
    };
    try {
      const created = await this.audit.audited(
        () => this.images.create(row),
        (image) => ({
          key: scope.projectId === null ? 'thread.workspace.image.upload' : 'thread.image.upload',
          resourceType: 'thread-image',
          resourceId: image.id,
          projectId: scope.projectId,
          summary: `uploaded ${image.mime}, ${image.sizeBytes} bytes`,
        }),
      );
      return { id: created.id, mime, sizeBytes: created.sizeBytes, width, height };
    } catch (error) {
      // The row is the object's only pointer: without it the bytes are unreachable, so remove them
      // before the error reaches the client.
      await this.store.delete(storageKey);
      throw error;
    }
  }

  /**
   * Pre-release review R5: removes the caller's own unattached upload (the composer's chip remove), which
   * frees its slot in the unattached quota. Anything else — another user's image, another scope, an image
   * already attached to a message — answers 404, so the route reveals nothing about images it may not touch.
   * The row goes first; the bytes after, best-effort, as the nightly sweep does (a row-less object is
   * unreachable either way).
   */
  async discard(scope: ThreadImageScope, callerId: string, imageId: string): Promise<void> {
    const removed = await this.audit.audited(
      async () => {
        const image = await this.images.deleteUnattachedOwned(imageId, callerId, scope.projectId);
        if (image === null) throw new ThreadImageException(404, 'threads.imageNotFound');
        return image;
      },
      (image) => ({
        key: scope.projectId === null ? 'thread.workspace.image.upload' : 'thread.image.upload',
        resourceType: 'thread-image',
        resourceId: image.id,
        projectId: scope.projectId,
        summary: 'removed an unsent upload',
      }),
    );
    try {
      await this.store.delete(removed.storageKey);
    } catch (error) {
      // The row is gone, so the upload is removed and its quota slot free; only the bytes are orphaned.
      this.logger.warn(
        `Removed unsent upload ${removed.id} but left its bytes behind: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** The declared type must be one of the four (parameters such as a `charset` are ignored). */
function isImageContentType(contentType: string | undefined): boolean {
  if (contentType === undefined) return false;
  const declared = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return (THREAD_IMAGE_LIMITS.mimeTypes as readonly string[]).includes(declared);
}

/**
 * The row id, which also names the storage object. Cuid-shaped (lowercase alphanumerics) on purpose:
 * an attach request names images by `^[a-z0-9]{1,40}$` (US-006) and an artifact key segment only
 * accepts `[A-Za-z0-9._-]`, so neither a UUID's dashes nor a longer id may leak into it.
 */
function newImageId(): string {
  return `c${Date.now().toString(36)}${randomBytes(12).toString('hex')}`;
}
