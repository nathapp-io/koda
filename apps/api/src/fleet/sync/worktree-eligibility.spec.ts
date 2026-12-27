import { createMock } from '@golevelup/ts-vitest';
import { ValidationAppException } from '@nathapp/nestjs-common';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { RunnerSyncController } from './runner-sync.controller';
import { parseDoneWorktree } from './sync-request.parser';
import { SyncService } from './sync.service';

const offer = { threadId: 'T', repoId: 'R', feature: 'f', headSha: 'abc' };

function harness() {
  const threads = createMock<ChatThreadRepository>();
  const service = new SyncService(
    createMock(), createMock(), createMock(), createMock(), createMock(), createMock(),
    { syncWaitMs: 0 }, createMock(), createMock(), createMock(), createMock(), createMock(),
    createMock(), threads, createMock(), createMock(), createMock(),
    createMock(), createMock(),
  );
  return { threads, service, controller: new RunnerSyncController(service) };
}

describe('done-worktree eligibility', () => {
  it('checks the authenticated runner and exact offer on every call, without using cached pages', async () => {
    const h = harness();
    h.threads.doneWorktreesFor.mockResolvedValueOnce([offer]).mockResolvedValueOnce([]);
    expect(await h.service.checkDoneWorktree('runner-1', offer)).toEqual({ eligible: true });
    expect(await h.service.checkDoneWorktree('runner-1', offer)).toEqual({ eligible: false });
    expect(h.threads.doneWorktreesFor.mock.calls).toEqual([['runner-1', offer], ['runner-1', offer]]);
  });

  it('controller scopes the check to its principal, not a runner id supplied in the body', async () => {
    const h = harness();
    h.threads.doneWorktreesFor.mockResolvedValue([offer]);
    const result = await h.controller.checkDoneWorktree({
      actorType: 'runner', id: 'ours', runnerName: 'box', labels: [], enabled: true, capacity: 1,
      name: 'box', blacklisted: false, revoked: false, authorities: [],
    }, { ...offer, runnerId: 'other' });
    expect(h.threads.doneWorktreesFor).toHaveBeenCalledExactlyOnceWith('ours', offer);
    expect(result).toMatchObject({ ret: 0, data: { eligible: true } });
  });

  it('does not convert a repository failure into permission to delete', async () => {
    const h = harness();
    h.threads.doneWorktreesFor.mockRejectedValue(new Error('database unavailable'));
    await expect(h.service.checkDoneWorktree('runner-1', offer)).rejects.toThrow('database unavailable');
  });

  it('accepts a headless offer and strips unknown fields', () => {
    expect(parseDoneWorktree({ threadId: 'T', repoId: 'R', feature: 'f', eligible: true }))
      .toEqual({ threadId: 'T', repoId: 'R', feature: 'f' });
  });

  it.each([
    null, [], {}, { ...offer, threadId: '' }, { ...offer, repoId: 'r'.repeat(65) },
    { ...offer, feature: 'f'.repeat(129) }, { ...offer, headSha: null },
    { ...offer, headSha: 'a'.repeat(65) }, { ...offer, feature: 'f\u0000' },
  ])('rejects malformed offers before reading the repository: %j', async (raw) => {
    const h = harness();
    await expect(h.service.checkDoneWorktree('runner-1', raw)).rejects.toBeInstanceOf(ValidationAppException);
    expect(h.threads.doneWorktreesFor).not.toHaveBeenCalled();
  });
});
