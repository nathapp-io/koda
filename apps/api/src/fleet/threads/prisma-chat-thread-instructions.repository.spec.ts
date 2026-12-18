import { PrismaChatThreadRepository } from './prisma-chat-thread.repository';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { mockAuditRecorder, mockPermissionService } from '../../common/test-helpers/global-stubs.module';
import type { Prisma } from '../../generated/prisma/client';

describe('PROJECT job instructions', () => {
  it.each(['read', 'ask', 'full'] as const)('forwards %s mode and the live worktree inventory', async mode => {
    const prisma = { client: {
      fleetRepo: { findFirst: vi.fn(async () => ({ id: 'repo', defaultBranch: 'main' })) },
      project: { findUnique: vi.fn(async () => ({ slug: 'sandbox', brief: 'Build authentication.' })) },
      chatThread: { findUniqueOrThrow: vi.fn(async () => ({
        worktrees: [{ feature: 'auth', repo: { owner: 'acme', name: 'app' } }],
      })) },
    } };
    const repo = new PrismaChatThreadRepository(
      prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      { threadsEnabled: true } as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService,
    );
    const target = await (repo as unknown as {
      jobTargetFor: (thread: Prisma.ChatThreadGetPayload<object>, context: string) => Promise<{ instructions: string }>;
    }).jobTargetFor({ id: 'thread', projectId: 'project', kind: 'PROJECT', mode, skills: [] } as never, 'Repository context');
    expect(target.instructions).toContain('worktrees/acme/app');
    expect(target.instructions).toContain('live files');
    expect(target.instructions).toContain('Build authentication.');
    if (mode === 'read') expect(target.instructions).toContain('You have no shell');
    else {
      expect(target.instructions).toContain(`Mode: ${mode}.`);
      expect(target.instructions).not.toContain('You have no shell');
    }
  });
});
