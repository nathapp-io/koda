import type { Mock } from 'vitest';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { VcsConnectionService } from './vcs-connection.service';
import type { IVcsRepository } from './domain/vcs.repository';
import type { VcsPollingService } from './vcs-polling.service';
import { mockAuditRecorder } from '../common/test-helpers/global-stubs.module';
import type { VcsCredentialResolver } from './vcs-credential.resolver';

const HEX_32 = /^[0-9a-f]{32}$/;

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1', projectId: 'p1', provider: 'github', repoOwner: 'o', repoName: 'r', encryptedToken: 'enc',
    syncMode: 'off', allowedAuthors: '[]', pollingIntervalMs: 600000, webhookSecret: 'old'.padEnd(32, '0'),
    isActive: true, lastSyncedAt: null, createdAt: new Date(), updatedAt: new Date(), ...overrides,
  };
}

describe('VcsConnectionService webhook secret (M9)', () => {
  let repo: Record<string, Mock>;
  let service: VcsConnectionService;

  beforeEach(() => {
    repo = {
      findVcsConnectionByProjectId: vi.fn().mockResolvedValue(null),
      updateVcsConnection: vi.fn().mockImplementation(async (_p, data) => row(data)),
    };
    service = new VcsConnectionService(
      repo as unknown as IVcsRepository,
      { refreshConnectionSchedule: vi.fn() } as unknown as VcsPollingService,
      mockAuditRecorder,
      { providerFor: vi.fn() } as unknown as VcsCredentialResolver,
    );
  });

  it('reads never include the secret', async () => {
    repo.findVcsConnectionByProjectId.mockResolvedValue(row());
    const read = await service.findByProject('p1');
    expect(read).not.toHaveProperty('webhookSecret');
  });

  it('rotate stores and returns a new secret', async () => {
    repo.findVcsConnectionByProjectId.mockResolvedValue(row());

    const { webhookSecret } = await service.rotateWebhookSecret('p1');

    expect(webhookSecret).toMatch(HEX_32);
    expect(webhookSecret).not.toBe(row().webhookSecret);
    expect(repo.updateVcsConnection).toHaveBeenCalledWith('p1', { webhookSecret });
  });

  it('rotate 404s without a connection', async () => {
    await expect(service.rotateWebhookSecret('p1')).rejects.toBeInstanceOf(NotFoundAppException);
  });
});
