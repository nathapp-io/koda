import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-images US-003 — the `ChatImage` repository over real Postgres.
 *
 * The ACs drive `PrismaChatImageRepository` against the schema `prisma db push` builds from
 * `schema.prisma`, so they cover the insert writer, the two attach lookups the read and runner paths
 * use, and both retention scans (the attached one and the unattached sweep).
 *
 * Every case seeds its own rows: the uploader id, the image ids and the threads are this file's, so
 * no case depends on another's leftovers. The attach write (`attach-images.ts`, US-005) is a Prisma
 * `updateMany` inside the send transaction, so the fixture attaches the same way here instead of
 * through a repository method: `create` only ever writes an upload's columns.
 *
 * Run: cd apps/api && bun run test:db:up && KODA_DB_TESTS=1 bunx vitest run test/integration/fleet/chat-image.repository.integration.spec.ts
 */
import { randomUUID } from 'node:crypto';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaChatImageRepository } from '../../../src/fleet/threads/images/prisma-chat-image.repository';
import type { NewChatImage } from '../../../src/fleet/threads/images/chat-image.repository';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 60_000 });

/** A lowercase-alphanumeric id, the shape `POST`-upload ids have (`^[a-z0-9]{1,40}$`). */
const imageId = (): string => `i${randomUUID().replace(/-/g, '')}`;

describeIntegration('PrismaChatImageRepository (PG, thread-images US-003)', () => {
  const prisma = createTestPrismaClient();
  const txManager: ITransactionManager = {
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    getClient: () => prisma as never,
    isInTransaction: () => false,
  };
  const prismaService = { client: prisma } as unknown as PrismaService<PrismaClient>;
  const repo = new PrismaChatImageRepository(txManager, prismaService);

  let projectId: string;
  let threadA: string;
  let threadB: string;
  let messageA: string;
  let messageB: string;
  let jobA: string;
  let jobB: string;

  const SHA256 = 'a'.repeat(64);

  /** The columns an upload writes, with the id its storage key names. */
  const newImage = (over: Partial<NewChatImage> = {}): NewChatImage => {
    const id = over.id ?? imageId();
    return {
      id,
      uploaderId: 'user-1',
      projectId,
      mime: 'image/png',
      sizeBytes: 68,
      sha256: SHA256,
      width: 1,
      height: 1,
      storageKey: `thread-images/${id}`,
      ...over,
    };
  };

  /** The attach write `attach-images.ts` (US-005) makes inside the send transaction. */
  const attach = (id: string, threadId: string, messageId: string, at = new Date()): Promise<unknown> =>
    prisma.chatImage.update({ where: { id }, data: { threadId, messageId, position: 0, attachedAt: at } });

  const newThread = async (title: string): Promise<string> => {
    const thread = await prisma.chatThread.create({
      data: {
        projectId,
        kind: 'PROJECT',
        title,
        createdById: 'user-1',
        backend: { kind: 'native', model: 'm1' },
        skills: [],
      },
    });
    return thread.id;
  };

  beforeAll(async () => {
    await resetDb();
    const project = await prisma.project.create({
      data: { name: 'Thread images', slug: 'thread-images', key: 'TIMG' },
    });
    projectId = project.id;
    const repo_ = await prisma.fleetRepo.create({
      data: {
        projectId,
        provider: 'github',
        owner: 'acme',
        name: 'thread-images',
        defaultBranch: 'main',
        createdById: 'user-1',
      },
    });
    threadA = await newThread('Thread A');
    threadB = await newThread('Thread B');
    messageA = (
      await prisma.chatMessage.create({
        data: { threadId: threadA, seq: 1, role: 'user', content: 'a', status: 'complete' },
      })
    ).id;
    messageB = (
      await prisma.chatMessage.create({
        data: { threadId: threadB, seq: 1, role: 'user', content: 'b', status: 'complete' },
      })
    ).id;
    const newJob = async (feature: string, threadId: string): Promise<string> =>
      (
        await prisma.fleetJob.create({
          data: {
            projectId,
            repoId: repo_.id,
            ref: 'main',
            command: 'THREAD',
            feature,
            profiles: [],
            selectorLabels: [],
            maxCostUsd: new Prisma.Decimal(5),
            requestedById: 'user-1',
            state: 'RUNNING',
            leaseEpoch: 1,
            threadId,
          },
        })
      ).id;
    jobA = await newJob('images-a', threadA);
    jobB = await newJob('images-b', threadB);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('AC-1: create stores a row that countUnattached then counts as 1', async () => {
    const uploaderId = 'uploader-ac1';
    expect(await repo.countUnattached(uploaderId)).toBe(0);

    const created = await repo.create(newImage({ uploaderId }));

    expect(created).toMatchObject({
      uploaderId,
      projectId,
      mime: 'image/png',
      sizeBytes: 68,
      sha256: SHA256,
      width: 1,
      height: 1,
      threadId: null,
      messageId: null,
      attachedAt: null,
      expiredAt: null,
    });
    expect(created.storageKey).toBe(`thread-images/${created.id}`);
    expect(await repo.countUnattached(uploaderId)).toBe(1);
  });

  it('AC-2: findAttachedForThread answers null for an image whose attachedAt is null', async () => {
    const image = await repo.create(newImage());
    // Reserved for the thread and its message, but not attached: only `attachedAt` separates the two.
    await prisma.chatImage.update({
      where: { id: image.id },
      data: { threadId: threadA, messageId: messageA },
    });

    expect(await repo.findAttachedForThread(threadA, image.id)).toBeNull();
  });

  it('AC-8: findAttachedForThread answers the image attached to a message of that thread', async () => {
    const image = await repo.create(newImage());
    await attach(image.id, threadA, messageA);

    expect(await repo.findAttachedForThread(threadA, image.id)).toMatchObject({
      id: image.id,
      threadId: threadA,
      messageId: messageA,
      position: 0,
    });
    expect(await repo.findAttachedForThread(threadB, image.id)).toBeNull();
  });

  it('AC-8: findAttachedForThread scopes by the attached message thread, not the stored threadId', async () => {
    // `threadId` and `messageId` are independent columns and nothing in the schema keeps them in
    // agreement, so a row whose stored threadId names one thread while its message belongs to another
    // must answer for the message's thread only — never for the thread the stale column names.
    const image = await repo.create(newImage());
    await attach(image.id, threadA, messageB);

    expect(await repo.findAttachedForThread(threadA, image.id)).toBeNull();
    expect((await repo.findAttachedForThread(threadB, image.id))?.id).toBe(image.id);
  });

  it('AC-3: findAttachedForJob answers the image of the job thread and null for another thread', async () => {
    const forA = await repo.create(newImage());
    await attach(forA.id, threadA, messageA);
    const forB = await repo.create(newImage());
    await attach(forB.id, threadB, messageB);

    expect((await repo.findAttachedForJob(jobA, forA.id))?.id).toBe(forA.id);
    expect(await repo.findAttachedForJob(jobB, forA.id)).toBeNull();
    expect((await repo.findAttachedForJob(jobB, forB.id))?.id).toBe(forB.id);
    expect(await repo.findAttachedForJob(jobA, forB.id)).toBeNull();
  });

  it('AC-4: findExpirable answers an attached image before the cutoff and leaves out an expired one', async () => {
    const before = new Date('2026-06-01T00:00:00.000Z');
    const attachedAt = new Date('2026-05-01T00:00:00.000Z');

    const stale = await repo.create(newImage());
    await attach(stale.id, threadA, messageA, attachedAt);
    const expired = await repo.create(newImage());
    await attach(expired.id, threadA, messageA, attachedAt);
    await prisma.chatImage.update({
      where: { id: expired.id },
      data: { expiredAt: new Date('2026-05-02T00:00:00.000Z') },
    });
    const afterCutoff = await repo.create(newImage());
    await attach(afterCutoff.id, threadA, messageA, new Date('2026-06-02T00:00:00.000Z'));
    const unattached = await repo.create(newImage());

    const rows = await repo.findExpirable(before, null, 200);
    const ids = rows.map((row) => row.id);

    expect(ids).toContain(stale.id);
    expect(ids).not.toContain(expired.id);
    expect(ids).not.toContain(afterCutoff.id);
    expect(ids).not.toContain(unattached.id);
    expect(rows.find((row) => row.id === stale.id)).toMatchObject({
      attachedAt,
      expiredAt: null,
      storageKey: `thread-images/${stale.id}`,
    });
  });

  it('AC-5: findExpirable answers only rows whose id is greater than afterId, in id order', async () => {
    const before = new Date('2026-06-01T00:00:00.000Z');
    const attachedAt = new Date('2026-05-01T00:00:00.000Z');
    const suffix = randomUUID().replace(/-/g, '').slice(0, 8);
    const ordered = ['a', 'b', 'c'].map((letter) => `page${letter}${suffix}`);

    for (const id of ordered) {
      const image = await repo.create(newImage({ id }));
      await attach(image.id, threadA, messageA, attachedAt);
    }

    const all = (await repo.findExpirable(before, null, 200)).map((row) => row.id);
    expect(all.filter((id) => id.startsWith('page'))).toEqual(ordered);

    const paged = (await repo.findExpirable(before, ordered[0], 200)).map((row) => row.id);
    expect(paged.every((id) => id > ordered[0])).toBe(true);
    expect([...paged].sort()).toEqual(paged);
    expect(paged.filter((id) => id.startsWith('page'))).toEqual([ordered[1], ordered[2]]);
  });

  it('AC-6: markExpired sets expiredAt to the given instant', async () => {
    const image = await repo.create(newImage());
    const at = new Date('2026-06-03T04:05:06.000Z');

    await repo.markExpired(image.id, at);

    const stored = await prisma.chatImage.findUniqueOrThrow({ where: { id: image.id } });
    expect(stored.expiredAt).toEqual(at);
  });

  it('AC-7: findStaleUnattached answers an old unattached image and leaves out an attached one', async () => {
    const before = new Date('2026-06-01T00:00:00.000Z');
    const old = new Date('2026-05-20T00:00:00.000Z');

    const stale = await prisma.chatImage.create({ data: { ...newImage(), createdAt: old } });
    const attached = await prisma.chatImage.create({ data: { ...newImage(), createdAt: old } });
    await attach(attached.id, threadA, messageA, new Date('2026-05-21T00:00:00.000Z'));
    const fresh = await prisma.chatImage.create({
      data: { ...newImage(), createdAt: new Date('2026-06-02T00:00:00.000Z') },
    });

    const rows = await repo.findStaleUnattached(before, null, 200);
    const ids = rows.map((row) => row.id);

    expect(ids).toContain(stale.id);
    expect(ids).not.toContain(attached.id);
    expect(ids).not.toContain(fresh.id);
    expect(rows.find((row) => row.id === stale.id)).toMatchObject({
      attachedAt: null,
      createdAt: old,
    });
  });

  it('AC-9: deleteIfUnattached answers true and removes an unattached image, false and keeps an attached one', async () => {
    const unattached = await repo.create(newImage());
    const attached = await repo.create(newImage());
    await attach(attached.id, threadA, messageA);

    await expect(repo.deleteIfUnattached(unattached.id)).resolves.toBe(true);
    await expect(repo.deleteIfUnattached(attached.id)).resolves.toBe(false);

    expect(await prisma.chatImage.findUnique({ where: { id: unattached.id } })).toBeNull();
    expect(await prisma.chatImage.findUnique({ where: { id: attached.id } })).not.toBeNull();
  });
});
