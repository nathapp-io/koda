import type { OutboxService } from '@nathapp/nestjs-outbox';
import { CiTargetQueue, parseCiSyncPayload, SECRET_CI_SYNC } from './ci-target.queue';
import type { ICiTargetRepository } from './ci-target.domain';

describe('CiTargetQueue', () => {
  const projects: Record<string, string> = { 'repo-1': 'project-1', 'repo-2': 'project-2' };
  const repository = {
    findRepoProject: async (repoId: string) => projects[repoId] ?? null,
  } as unknown as ICiTargetRepository;

  it('records one event per target, with the project of the target repo', async () => {
    const record = vi.fn(async () => ({}));
    const queue = new CiTargetQueue(repository, { record } as unknown as OutboxService);

    await queue.enqueue([{ id: 't-1', repoId: 'repo-1' }, { id: 't-2', repoId: 'repo-2' }]);

    expect(record.mock.calls).toEqual([
      [{ type: SECRET_CI_SYNC, payload: { targetId: 't-1' }, metadata: { projectId: 'project-1', eventId: 't-1' } }],
      [{ type: SECRET_CI_SYNC, payload: { targetId: 't-2' }, metadata: { projectId: 'project-2', eventId: 't-2' } }],
    ]);
    expect(SECRET_CI_SYNC).toBe('secret_ci_sync');
  });

  it('records nothing for a target whose repo is gone', async () => {
    const record = vi.fn(async () => ({}));
    const queue = new CiTargetQueue(repository, { record } as unknown as OutboxService);

    await queue.enqueue([{ id: 't-9', repoId: 'gone' }]);

    expect(record).not.toHaveBeenCalled();
  });

  it('reads the target id of a payload, and nothing from a malformed one', () => {
    expect(parseCiSyncPayload({ targetId: 't-1' })).toBe('t-1');
    for (const payload of [null, 'x', {}, { targetId: 3 }, { targetId: '' }]) {
      expect(parseCiSyncPayload(payload)).toBeNull();
    }
  });
});
