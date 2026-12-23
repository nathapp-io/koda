import { ValidationAppException } from '@nathapp/nestjs-common';
import { describe, expect, it, vi } from 'vitest';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { ITwoFactorConfig } from '../../config/two-factor.config';
import { InstanceSecurityService } from './instance-security.service';
import type { InstanceSecuritySettingRow, PrismaTwoFactorRepository } from './prisma-two-factor.repository';

/**
 * thread-mcp US-002 — the instance MCP host allowlist on the service, without a database.
 *
 * The service is constructed directly (api-testing: a class whose dependencies are all constructor
 * arguments and which has no Nest lifecycle needs no testing module), so the repository and the audit
 * recorder are the only things faked and the transaction is the recorder's own callback.
 */

const CONFIG: ITwoFactorConfig = { encryptionKey: '0123456789abcdef'.repeat(4) };

/** The repository as the service uses it: the setting row read and the two writes. */
interface FakeRepo {
  findInstanceSecuritySetting: ReturnType<typeof vi.fn>;
  writeInstanceSecuritySetting: ReturnType<typeof vi.fn>;
  writeMcpPrivateHosts: ReturnType<typeof vi.fn>;
  writeRequirePasskeyVerification: ReturnType<typeof vi.fn>;
}

/** The audit recorder's `audited` wrapper: run the write, then record what it returns. */
interface FakeAudit {
  audited: ReturnType<typeof vi.fn>;
  entries: { key: string; resourceType: string; resourceId: string; projectId: string | null; summary?: string }[];
}

function buildService(): { service: InstanceSecurityService; repo: FakeRepo; audit: FakeAudit } {
  const repo: FakeRepo = {
    findInstanceSecuritySetting: vi.fn(async () => null),
    writeInstanceSecuritySetting: vi.fn(async () => undefined),
    writeMcpPrivateHosts: vi.fn(async () => undefined),
    writeRequirePasskeyVerification: vi.fn(async () => undefined),
  };
  const audit: FakeAudit = {
    entries: [],
    audited: vi.fn(async (write: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
      const result = await write();
      const entries = entriesOf(result);
      for (const entry of Array.isArray(entries) ? entries : [entries]) {
        audit.entries.push(entry as FakeAudit['entries'][number]);
      }
      return result;
    }),
  };
  const service = new InstanceSecurityService(
    repo as unknown as PrismaTwoFactorRepository,
    audit as unknown as AuditRecorder,
    CONFIG,
  );
  return { service, repo, audit };
}

/** A stored setting row; `mcpPrivateHosts` stays `unknown` because the column is raw JSON. */
function row(patch: Partial<InstanceSecuritySettingRow>): InstanceSecuritySettingRow {
  return { requireTwoFactor: false, mcpPrivateHosts: [], requirePasskeyVerification: true, ...patch };
}

describe('InstanceSecurityService.mcpPrivateHosts', () => {
  it('AC-12: answers an empty allowlist when no setting row exists', async () => {
    const { service } = buildService();

    expect(await service.mcpPrivateHosts()).toEqual([]);
  });

  it('answers the hosts the row stores', async () => {
    const { service, repo } = buildService();
    repo.findInstanceSecuritySetting.mockResolvedValue(row({ mcpPrivateHosts: ['mcp.lan', '10.0.0.5:8080'] }));

    expect(await service.mcpPrivateHosts()).toEqual(['mcp.lan', '10.0.0.5:8080']);
  });

  it('answers an empty allowlist for a column holding something else', async () => {
    const { service, repo } = buildService();
    repo.findInstanceSecuritySetting.mockResolvedValue(row({ mcpPrivateHosts: { hosts: ['mcp.lan'] } }));

    expect(await service.mcpPrivateHosts()).toEqual([]);
  });

  it('keeps only the string entries of a column holding mixed values', async () => {
    const { service, repo } = buildService();
    repo.findInstanceSecuritySetting.mockResolvedValue(row({ mcpPrivateHosts: ['mcp.lan', 7, null] }));

    expect(await service.mcpPrivateHosts()).toEqual(['mcp.lan']);
  });
});

describe('InstanceSecurityService.updateMcpPrivateHosts', () => {
  it('stores the canonical list and answers it', async () => {
    const { service, repo, audit } = buildService();

    const result = await service.updateMcpPrivateHosts(['MCP.lan:8080', '10.0.0.5', '[FD00:0::5]:8443']);

    expect(repo.writeMcpPrivateHosts).toHaveBeenCalledWith(['mcp.lan:8080', '10.0.0.5', '[fd00::5]:8443']);
    expect(result).toEqual({ hosts: ['mcp.lan:8080', '10.0.0.5', '[fd00::5]:8443'] });
    expect(audit.entries).toEqual([
      {
        key: 'instance.security.update',
        resourceType: 'instance',
        resourceId: 'default',
        projectId: null,
        summary: 'mcpPrivateHosts: mcp.lan:8080, 10.0.0.5, [fd00::5]:8443',
      },
    ]);
  });

  it('removes duplicates after canonicalizing, keeping the first position', async () => {
    const { service, repo } = buildService();

    const result = await service.updateMcpPrivateHosts(['mcp.lan', 'MCP.lan', 'other.lan']);

    expect(repo.writeMcpPrivateHosts).toHaveBeenCalledWith(['mcp.lan', 'other.lan']);
    expect(result).toEqual({ hosts: ['mcp.lan', 'other.lan'] });
  });

  it('stores an empty list, which clears the allowlist', async () => {
    const { service, repo } = buildService();

    const result = await service.updateMcpPrivateHosts([]);

    expect(repo.writeMcpPrivateHosts).toHaveBeenCalledWith([]);
    expect(result).toEqual({ hosts: [] });
  });

  it('refuses an entry the grammar rejects, writing nothing', async () => {
    const { service, repo, audit } = buildService();

    await expect(service.updateMcpPrivateHosts(['https://mcp.lan'])).rejects.toBeInstanceOf(ValidationAppException);
    expect(repo.writeMcpPrivateHosts).not.toHaveBeenCalled();
    expect(audit.audited).not.toHaveBeenCalled();
  });

  it('does not touch the two-factor setting', async () => {
    const { service, repo } = buildService();

    await service.updateMcpPrivateHosts(['mcp.lan']);

    expect(repo.writeInstanceSecuritySetting).not.toHaveBeenCalled();
  });
});

describe('InstanceSecurityService.requirePasskeyVerification', () => {
  it('is on when no setting row exists', async () => {
    const { service } = buildService();
    expect(await service.requirePasskeyVerification()).toBe(true);
  });

  it.each([true, false])('answers the stored value (%s)', async (stored) => {
    const { service, repo } = buildService();
    repo.findInstanceSecuritySetting.mockResolvedValue(row({ requirePasskeyVerification: stored }));
    expect(await service.requirePasskeyVerification()).toBe(stored);
  });

  it('stores the value and records it in the audit entry', async () => {
    const { service, repo, audit } = buildService();
    expect(await service.updateRequirePasskeyVerification(false)).toEqual({ requirePasskeyVerification: false });
    expect(repo.writeRequirePasskeyVerification).toHaveBeenCalledWith(false);
    expect(repo.writeInstanceSecuritySetting).not.toHaveBeenCalled();
    expect(repo.writeMcpPrivateHosts).not.toHaveBeenCalled();
    expect(audit.entries).toEqual([{
      key: 'instance.security.update', resourceType: 'instance', resourceId: 'default', projectId: null,
      summary: 'requirePasskeyVerification: false',
    }]);
  });
});
