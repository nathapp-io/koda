import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { AuditRecorder } from '../audit/audit-recorder.service';
import type { IVcsConfig } from '../config/vcs.config';
import { withCommittedEffects } from '../common/committed-effects';
import { AfterCommitService } from '../permissions/after-commit.service';
import type { VcsBoundRepoDomain, VcsConnectionDomain } from './domain/vcs.domain';
import type { IVcsRepository } from './domain/vcs.repository';
import { VcsPollingService } from './vcs-polling.service';
import { VcsRepoImportService } from './vcs-repo-import.service';

/**
 * US-007: the update and delete halves of the per-repo routes, and the polling-schedule effects that
 * must wait for the writing transaction to commit.
 *
 * The transaction is simulated the way the approval engine owns it: `afterCommit.scope` for the
 * refresh of a create/update (the same seam `VcsConnectionService` uses) and `withCommittedEffects`
 * for a delete's unschedule (the queue `ApprovalExecutionService` wraps its transaction in).
 */
describe('VcsRepoImportService (US-007)', () => {
  const record = (over: Partial<VcsConnectionDomain> = {}): VcsConnectionDomain => ({
    id: 'c1', projectId: 'p1', provider: 'github', repoOwner: 'acme', repoName: 'app',
    encryptedToken: null, fleetRepoId: 'r1', fleetRepo: null, syncMode: 'polling',
    allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null, isActive: true,
    lastSyncedAt: null, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  });
  const repo = (over: Partial<VcsBoundRepoDomain> = {}): VcsBoundRepoDomain => ({
    id: 'r1', provider: 'github', owner: 'acme', name: 'app', host: 'github.com',
    githubInstallationId: 7n, ...over,
  });

  function build() {
    const events: string[] = [];
    const repoMock = {
      findProjectRepo: vi.fn().mockResolvedValue(repo()),
      findVcsConnectionByProjectId: vi.fn().mockResolvedValue(null),
      findVcsConnectionByRepoId: vi.fn().mockResolvedValue(record()),
      findVcsConnectionsByProjectId: vi.fn().mockResolvedValue([record()]),
      findLatestSyncLogs: vi.fn().mockResolvedValue([]),
      createVcsConnection: vi.fn().mockImplementation(async () => {
        events.push('create');
        return record({ id: 'new-1' });
      }),
      updateVcsConnectionById: vi.fn().mockImplementation(async () => {
        events.push('update');
        return record({ syncMode: 'off' });
      }),
      deleteVcsConnectionById: vi.fn().mockImplementation(async () => {
        events.push('remove');
        return true;
      }),
    };
    const audit = { audited: vi.fn().mockImplementation(async (fn: () => Promise<unknown>) => fn()) };
    const polling = {
      refreshConnectionSchedule: vi.fn().mockImplementation(async (id: string) => {
        events.push(`refresh:${id}`);
      }),
      unschedulePolling: vi.fn().mockImplementation((id: string) => {
        events.push(`unschedule:${id}`);
      }),
    };
    const tx = {
      run: vi.fn().mockImplementation(async (fn: () => Promise<unknown>) => {
        events.push('begin');
        const result = await fn();
        events.push('commit');
        return result;
      }),
    };
    const afterCommit = new AfterCommitService();
    const config: IVcsConfig = {
      encryptionKey: null, defaultPollingIntervalMs: 300000, githubApiUrl: '', gitlabApiUrl: '',
    };
    const service = new VcsRepoImportService(
      repoMock as unknown as IVcsRepository,
      config,
      audit as unknown as AuditRecorder,
      polling as unknown as VcsPollingService,
      afterCommit,
    );
    return { service, repoMock, audit, polling, tx, afterCommit, config, events };
  }

  /** The transaction the approval engine owns, with the two after-commit seams it uses. */
  async function insideTransaction(
    afterCommit: AfterCommitService, tx: { run: (fn: () => Promise<unknown>) => Promise<unknown> },
    write: () => Promise<unknown>, deleteWrite = false,
  ): Promise<unknown> {
    if (deleteWrite) return withCommittedEffects(() => tx.run(write));
    return afterCommit.scope(() => tx.run(write));
  }

  describe('requireRecord', () => {
    it('answers the repo-bound record of this project', async () => {
      const { service } = build();

      await expect(service.requireRecord('p1', 'r1')).resolves.toMatchObject({ id: 'c1', fleetRepoId: 'r1' });
    });

    it('answers 404 for a repo with no record', async () => {
      const { service, repoMock } = build();
      repoMock.findVcsConnectionByRepoId.mockResolvedValue(null);

      await expect(service.requireRecord('p1', 'r1')).rejects.toBeInstanceOf(NotFoundAppException);
    });

    it('answers 404 for a record of another project', async () => {
      const { service, repoMock } = build();
      repoMock.findVcsConnectionByRepoId.mockResolvedValue(record({ projectId: 'p2' }));

      await expect(service.requireRecord('p1', 'r1')).rejects.toMatchObject({ prefix: 'vcs' });
    });
  });

  describe('update', () => {
    it('writes only the fields the patch carries, as the stored shapes', async () => {
      const { service, repoMock } = build();

      await service.update('p1', 'r1', { allowedAuthors: ['alice'] }, 'c1');

      expect(repoMock.updateVcsConnectionById).toHaveBeenCalledExactlyOnceWith('c1', 'p1', { allowedAuthors: '["alice"]' });
    });

    it('leaves the secrets and the untouched fields alone', async () => {
      const { service, repoMock } = build();

      await service.update('p1', 'r1', { syncMode: 'off' }, 'c1');

      const [, , data] = repoMock.updateVcsConnectionById.mock.calls[0] as [string, string, Record<string, unknown>];
      expect(data).toEqual({ syncMode: 'off' });
      expect(data).not.toHaveProperty('encryptedToken');
      expect(data).not.toHaveProperty('webhookSecret');
      expect(data).not.toHaveProperty('fleetRepoId');
    });

    it('records a vcs.connection.update audit entry naming the record', async () => {
      const { service, audit } = build();

      await service.update('p1', 'r1', { syncMode: 'off' }, 'c1');

      const entry = (audit.audited.mock.calls[0] as unknown[])[1] as (result: VcsConnectionDomain, input: unknown) => unknown;
      expect(entry(record(), undefined)).toMatchObject({
        key: 'vcs.connection.update', resourceType: 'vcs-connection', resourceId: 'c1', projectId: 'p1',
        summary: expect.stringContaining('github acme/app'),
      });
    });

    it('answers 404 and writes nothing when the pinned record is gone', async () => {
      const { service, repoMock } = build();
      repoMock.findVcsConnectionByRepoId.mockResolvedValue(null);

      await expect(service.update('p1', 'r1', { syncMode: 'off' }, 'c1')).rejects.toBeInstanceOf(NotFoundAppException);
      expect(repoMock.updateVcsConnectionById).not.toHaveBeenCalled();
    });

    it('answers 404 and writes nothing when the record was recreated under another id', async () => {
      const { service, repoMock } = build();
      repoMock.findVcsConnectionByRepoId.mockResolvedValue(record({ id: 'c2' }));

      await expect(service.update('p1', 'r1', { syncMode: 'off' }, 'c1')).rejects.toBeInstanceOf(NotFoundAppException);
      expect(repoMock.updateVcsConnectionById).not.toHaveBeenCalled();
    });

    it('answers 404 when the row vanished between the read and the write', async () => {
      const { service, repoMock } = build();
      repoMock.updateVcsConnectionById.mockResolvedValue(null);

      await expect(service.update('p1', 'r1', { syncMode: 'off' }, 'c1')).rejects.toBeInstanceOf(NotFoundAppException);
    });

    it('returns the stored record as the per-repo DTO, with its newest sync log', async () => {
      const { service, repoMock } = build();
      const startedAt = new Date('2026-03-02T00:00:00Z');
      repoMock.updateVcsConnectionById.mockResolvedValue(record({ syncMode: 'off', allowedAuthors: '["alice"]' }));
      repoMock.findLatestSyncLogs.mockResolvedValue([{
        id: 'l1', vcsConnectionId: 'c1', syncType: 'polling', issuesSynced: 1, issuesSkipped: 0,
        errorMessage: null, startedAt, completedAt: new Date('2026-03-02T00:00:05Z'),
      }]);

      const answer = await service.update('p1', 'r1', { syncMode: 'off' }, 'c1');

      expect(answer).toMatchObject({
        id: 'c1', fleetRepoId: 'r1', syncMode: 'off', allowedAuthors: ['alice'],
        lastSync: { startedAt: startedAt.toISOString(), issuesSynced: 1 },
      });
    });
  });

  describe('delete', () => {
    it('deletes the pinned record scoped to the project', async () => {
      const { service, repoMock } = build();

      await service.delete('p1', 'r1', 'c1');

      expect(repoMock.deleteVcsConnectionById).toHaveBeenCalledExactlyOnceWith('c1', 'p1');
    });

    it('records a vcs.connection.delete audit entry naming the deleted record', async () => {
      const { service, audit } = build();

      await service.delete('p1', 'r1', 'c1');

      const entry = (audit.audited.mock.calls[0] as unknown[])[1] as (result: VcsConnectionDomain, input: unknown) => unknown;
      expect(entry(record(), undefined)).toMatchObject({
        key: 'vcs.connection.delete', resourceType: 'vcs-connection', resourceId: 'c1', projectId: 'p1',
        summary: expect.stringContaining('github acme/app'),
      });
    });

    it('answers 404 without deleting when the repo has no record', async () => {
      const { service, repoMock } = build();
      repoMock.findVcsConnectionByRepoId.mockResolvedValue(null);

      await expect(service.delete('p1', 'r1', 'c1')).rejects.toBeInstanceOf(NotFoundAppException);
      expect(repoMock.deleteVcsConnectionById).not.toHaveBeenCalled();
    });

    it('answers 404 without deleting when the pinned record was replaced', async () => {
      const { service, repoMock } = build();
      repoMock.findVcsConnectionByRepoId.mockResolvedValue(record({ id: 'c2' }));

      await expect(service.delete('p1', 'r1', 'c1')).rejects.toBeInstanceOf(NotFoundAppException);
      expect(repoMock.deleteVcsConnectionById).not.toHaveBeenCalled();
    });

    it('answers 404 when the row vanished between the read and the delete', async () => {
      const { service, repoMock } = build();
      repoMock.deleteVcsConnectionById.mockResolvedValue(false);

      await expect(service.delete('p1', 'r1', 'c1')).rejects.toBeInstanceOf(NotFoundAppException);
    });
  });

  describe('polling schedule effects', () => {
    it('AC-12: create refreshes the schedule with the new record id only after the transaction commits', async () => {
      const { service, tx, afterCommit, events, repoMock } = build();
      repoMock.findVcsConnectionByRepoId.mockResolvedValue(null);

      await insideTransaction(afterCommit, tx, () => service.create('p1', 'r1', {}));

      expect(events).toEqual(['begin', 'create', 'commit', 'refresh:new-1']);
    });

    it('AC-13: update refreshes the schedule with the record id only after the transaction commits', async () => {
      const { service, tx, afterCommit, events } = build();

      await insideTransaction(afterCommit, tx, () => service.update('p1', 'r1', { syncMode: 'off' }, 'c1'));

      expect(events).toEqual(['begin', 'update', 'commit', 'refresh:c1']);
    });

    it('AC-14: delete unschedules the deleted record id only after the transaction commits', async () => {
      const { service, tx, events } = build();

      await new Promise<void>((resolve, reject) => {
        void insideTransaction(new AfterCommitService(), tx, () => service.delete('p1', 'r1', 'c1'), true)
          .then(() => resolve(), reject);
      });

      expect(events).toEqual(['begin', 'remove', 'commit', 'unschedule:c1']);
    });

    it('refreshes inline when no transaction owns the write', async () => {
      const { service, events, repoMock } = build();
      repoMock.findVcsConnectionByRepoId.mockResolvedValue(null);

      await service.create('p1', 'r1', {});

      expect(events).toEqual(['create', 'refresh:new-1']);
    });

    it('a failing schedule refresh is logged and does not fail the write', async () => {
      const { service, tx, afterCommit, polling, events } = build();
      polling.refreshConnectionSchedule.mockImplementation(async (id: string) => {
        events.push(`refresh:${id}`);
        throw new Error('scheduler unavailable');
      });

      await expect(insideTransaction(afterCommit, tx, () => service.update('p1', 'r1', { syncMode: 'off' }, 'c1')))
        .resolves.toMatchObject({ id: 'c1' });
      expect(events).toEqual(['begin', 'update', 'commit', 'refresh:c1']);
    });
  });
});
