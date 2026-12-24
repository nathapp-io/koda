import { createHash } from 'crypto';
import { Readable } from 'stream';
import type { AuditRecorder } from '../../../audit/audit-recorder.service';
import type { ArtifactStore } from '../../artifacts/artifact-store';
import type { ChatImage, ChatImageRepository } from './chat-image.repository';
import { ThreadImagesService } from './thread-images.service';

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** A PNG whose IHDR declares 640 by 480; the upload only reads the header for the dimensions. */
const PNG = ((): Buffer => {
  const bytes = Buffer.alloc(1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  Buffer.from('IHDR').copy(bytes, 12);
  bytes.writeUInt32BE(640, 16);
  bytes.writeUInt32BE(480, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
})();

type Store = Pick<ArtifactStore, 'put' | 'get' | 'delete'>;

describe('ThreadImagesService (thread-images US-004)', () => {
  /** The recorder double runs the write it is handed, as the real `audited` does inside its transaction. */
  const auditRecorder = (): Pick<AuditRecorder, 'audited'> =>
    ({ audited: vi.fn(async (fn: () => Promise<unknown>) => fn()) } as unknown as Pick<AuditRecorder, 'audited'>);

  const store = (): Store & { put: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> } => ({
    put: vi.fn(async () => ({ sizeBytes: PNG.byteLength, sha256: sha256(PNG) })),
    get: vi.fn(async () => { throw new Error('the upload reads nothing back'); }),
    delete: vi.fn(async () => undefined),
  }) as unknown as Store & { put: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };

  it('AC-12: when the row insert rejects, the object stored for it is deleted and the error rethrown', async () => {
    const failure = new Error('row insert failed');
    const artifacts = store();
    const images = {
      countUnattached: vi.fn(async () => 0),
      create: vi.fn(async () => { throw failure; }),
    } as unknown as ChatImageRepository;
    const service = new ThreadImagesService(images, artifacts, auditRecorder(), {} as never, {} as never, {} as never, {} as never);

    await expect(service.upload({ projectId: 'project-1' }, 'user-1', 'image/png', Readable.from([PNG])))
      .rejects.toBe(failure);

    expect(artifacts.put).toHaveBeenCalledTimes(1);
    const [key, , opts] = artifacts.put.mock.calls[0] as [string, unknown, { maxBytes: number; expectedSha256: string }];
    expect(key).toMatch(/^thread-images\/[a-z0-9]{1,40}$/);
    expect(opts).toEqual({ maxBytes: 3_932_160, expectedSha256: sha256(PNG) });

    // The row the insert was handed: the upload's columns, the id its storage key names, the sniffed
    // type (never the declared one) and the header dimensions.
    expect(images.create).toHaveBeenCalledWith({
      id: key.slice('thread-images/'.length),
      uploaderId: 'user-1',
      projectId: 'project-1',
      mime: 'image/png',
      sizeBytes: PNG.byteLength,
      sha256: sha256(PNG),
      width: 640,
      height: 480,
      storageKey: key,
    });

    expect(artifacts.delete).toHaveBeenCalledTimes(1);
    expect(artifacts.delete).toHaveBeenCalledWith(key);
  });

  it('AC-11 at unit level: stores the type the bytes sniff as, not the declared Content-Type', async () => {
    const jpeg = Buffer.alloc(64, 0x20);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg[2] = 0xff;
    const artifacts = store();
    const created: ChatImage = {
      id: 'img-1', uploaderId: 'user-1', projectId: null, threadId: null, messageId: null, position: null,
      mime: 'image/jpeg', sizeBytes: jpeg.byteLength, sha256: sha256(jpeg), width: null, height: null,
      storageKey: 'thread-images/img-1', createdAt: new Date(), attachedAt: null, expiredAt: null,
    };
    const images = {
      countUnattached: vi.fn(async () => 0),
      create: vi.fn(async (row: unknown) => ({ ...created, ...(row as object) })),
    } as unknown as ChatImageRepository;
    const service = new ThreadImagesService(images, artifacts, auditRecorder(), {} as never, {} as never, {} as never, {} as never);

    const uploaded = await service.upload({ projectId: null }, 'user-1', 'image/png', Readable.from([jpeg]));

    expect(uploaded).toMatchObject({ mime: 'image/jpeg', sizeBytes: jpeg.byteLength, width: null, height: null });
    expect(images.create).toHaveBeenCalledWith(expect.objectContaining({ mime: 'image/jpeg', projectId: null }));
    expect(artifacts.delete).not.toHaveBeenCalled();
  });
});

describe('ThreadImagesService reads during expiry (pre-release review R4-img)', () => {
  const attached: ChatImage = {
    id: 'img-1', uploaderId: 'user-1', projectId: 'project-1', threadId: 'thread-1', messageId: 'm-1', position: 0,
    mime: 'image/png', sizeBytes: 8, sha256: 'a'.repeat(64), width: 4, height: 4,
    storageKey: 'thread-images/img-1', createdAt: new Date(), attachedAt: new Date(), expiredAt: null,
  };
  const enoent = (): NodeJS.ErrnoException => Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });

  it('a human read whose object the retention pass already deleted answers 410, not 500', async () => {
    const images = { findAttachedForThread: vi.fn(async () => attached) } as unknown as ChatImageRepository;
    const artifacts = { get: vi.fn(async () => { throw enoent(); }) } as unknown as ArtifactStore;
    const threads = { get: vi.fn(async () => ({ id: 'thread-1' })) };
    const service = new ThreadImagesService(images, artifacts, {} as AuditRecorder, threads as never, {} as never, {} as never, {} as never);

    await expect(service.readForThread({ kind: 'project', projectId: 'project-1' } as never, { id: 'user-1' } as never, 'thread-1', 'img-1'))
      .rejects.toMatchObject({ status: 410 });
  });

  it('another store failure still propagates', async () => {
    const failure = new Error('disk on fire');
    const images = { findAttachedForThread: vi.fn(async () => attached) } as unknown as ChatImageRepository;
    const artifacts = { get: vi.fn(async () => { throw failure; }) } as unknown as ArtifactStore;
    const threads = { get: vi.fn(async () => ({ id: 'thread-1' })) };
    const service = new ThreadImagesService(images, artifacts, {} as AuditRecorder, threads as never, {} as never, {} as never, {} as never);

    await expect(service.readForThread({ kind: 'project', projectId: 'project-1' } as never, { id: 'user-1' } as never, 'thread-1', 'img-1'))
      .rejects.toBe(failure);
  });
});

describe('ThreadImagesService.discard (pre-release review R5)', () => {
  const removed: ChatImage = {
    id: 'img-1', uploaderId: 'user-1', projectId: 'project-1', threadId: null, messageId: null, position: null,
    mime: 'image/png', sizeBytes: 8, sha256: 'a'.repeat(64), width: 4, height: 4,
    storageKey: 'thread-images/img-1', createdAt: new Date(), attachedAt: null, expiredAt: null,
  };
  const audit = { audited: vi.fn(async (fn: () => Promise<unknown>) => fn()) } as unknown as AuditRecorder;

  it('a failed object delete after the row is gone resolves, and is logged', async () => {
    const { Logger } = await import('@nestjs/common');
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const images = { deleteUnattachedOwned: vi.fn(async () => removed) } as unknown as ChatImageRepository;
    const artifacts = { delete: vi.fn(async () => { throw new Error('disk gone'); }) } as unknown as ArtifactStore;
    const service = new ThreadImagesService(images, artifacts, audit, {} as never, {} as never, {} as never, {} as never);

    await expect(service.discard({ projectId: 'project-1' }, 'user-1', 'img-1')).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('img-1'));
    warn.mockRestore();
  });
});

