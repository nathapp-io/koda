import { Inject, Injectable } from '@nestjs/common';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../../config/two-factor.config';
import { normalizeMcpHostEntry } from '../../projects/mcp/mcp-host-rule';
import { InstanceMcpHostsDto } from './dto/instance-mcp-hosts.dto';
import { InstancePasskeysDto } from './dto/instance-passkeys.dto';
import { InstanceSecuritySettingDto } from './dto/instance-security.dto';
import { twoFactorUnavailable } from './koda-two-factor-setting.provider';
import {
  INSTANCE_SECURITY_SETTING_ID,
  PrismaTwoFactorRepository,
} from './prisma-two-factor.repository';

/**
 * account-2fa US-007 — the one instance-wide security setting: whether every account must present a
 * second factor.
 *
 * `requireTwoFactor` is what the sign-in path (US-008) and the account status ask; it answers false
 * for a missing row, because neither migration inserts one and a fresh installation has never turned
 * enforcement on.
 *
 * Turning it on is refused when this server cannot offer two-factor authentication at all: requiring
 * a factor no account can enroll would lock every user out at their next sign-in. Turning it off is
 * always allowed — that is the way back.
 *
 * The row and its audit entry are written in one transaction. `InstanceSecurityService` decides the
 * refusals; the approval gate in front of the route decides whether the write runs at all.
 *
 * thread-mcp US-002 adds the instance MCP host allowlist, the second setting that lives in the same
 * row: a native thread may reach an MCP server on a host only when the host is on this list. It is read
 * by the project URL rule (US-004) and by the runner's fetch (US-010), so the read is cheap, total and
 * answerable with no row at all.
 *
 * The third setting in the row is whether a passkey sign-in must verify the person (PIN or biometrics). It
 * is on without a row. The proof of identity turning it off needs is judged in front of the route.
 */
@Injectable()
export class InstanceSecurityService {
  constructor(
    private readonly repo: PrismaTwoFactorRepository,
    private readonly audit: AuditRecorder,
    @Inject(TWO_FACTOR_CFG) private readonly config: ITwoFactorConfig,
  ) {}

  /** Whether every account must use a second factor. No row is false. */
  async requireTwoFactor(): Promise<boolean> {
    const row = await this.repo.findInstanceSecuritySetting();
    return row?.requireTwoFactor ?? false;
  }

  /**
   * The hosts the instance's MCP servers may live on, in canonical form. No row — and a column that
   * does not hold a list of strings — is the empty allowlist, which admits nothing.
   */
  async mcpPrivateHosts(): Promise<string[]> {
    const row = await this.repo.findInstanceSecuritySetting();
    return readHosts(row?.mcpPrivateHosts);
  }

  /** Whether a passkey sign-in must verify the person (PIN or biometrics). No row is true, the safe answer. */
  async requirePasskeyVerification(): Promise<boolean> {
    const row = await this.repo.findInstanceSecuritySetting();
    return row?.requirePasskeyVerification ?? true;
  }

  /**
   * Stores the setting and records the change.
   *
   * The audit summary carries the new value (`requireTwoFactor: true`), because the entry alone has
   * to say what the instance was changed to — the previous value is not part of the record.
   */
  async update(requireTwoFactor: boolean): Promise<InstanceSecuritySettingDto> {
    if (requireTwoFactor && this.config.encryptionKey === undefined) throw twoFactorUnavailable();

    await this.audit.audited(
      async () => await this.repo.writeInstanceSecuritySetting(requireTwoFactor),
      () => ({
        key: 'instance.security.update',
        resourceType: 'instance',
        resourceId: INSTANCE_SECURITY_SETTING_ID,
        projectId: null,
        summary: `requireTwoFactor: ${requireTwoFactor}`,
      }),
    );

    return InstanceSecuritySettingDto.from(requireTwoFactor);
  }

  /**
   * Replaces the MCP host allowlist and records the change.
   *
   * Every entry is canonicalized and deduplicated here, so what is stored is what the matching rule
   * compares against and two spellings of one host are one entry. An entry the grammar does not allow
   * is refused rather than dropped: silently discarding half a list an admin asked for would leave the
   * allowlist narrower than the answer claims. The route's DTO refuses the same bodies first, so this
   * check only ever answers a caller that reached the service another way.
   *
   * The write is a replacement, so it does not read the two-factor setting and does not rewrite it.
   */
  async updateMcpPrivateHosts(hosts: readonly string[]): Promise<InstanceMcpHostsDto> {
    const canonical = canonicalHosts(hosts);

    await this.audit.audited(
      async () => await this.repo.writeMcpPrivateHosts(canonical),
      () => ({
        key: 'instance.security.update',
        resourceType: 'instance',
        resourceId: INSTANCE_SECURITY_SETTING_ID,
        projectId: null,
        summary: `mcpPrivateHosts: ${canonical.length === 0 ? '(none)' : canonical.join(', ')}`,
      }),
    );

    return InstanceMcpHostsDto.from(canonical);
  }

  /** Stores the PIN rule for passkey sign-in and records the new value. */
  async updateRequirePasskeyVerification(requirePasskeyVerification: boolean): Promise<InstancePasskeysDto> {
    await this.audit.audited(
      async () => await this.repo.writeRequirePasskeyVerification(requirePasskeyVerification),
      () => ({
        key: 'instance.security.update',
        resourceType: 'instance',
        resourceId: INSTANCE_SECURITY_SETTING_ID,
        projectId: null,
        summary: `requirePasskeyVerification: ${requirePasskeyVerification}`,
      }),
    );

    return InstancePasskeysDto.from(requirePasskeyVerification);
  }
}

/** The string entries of the stored JSON column; anything else is not part of an allowlist. */
function readHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * The canonical, deduplicated form of `hosts`, in the order the caller gave them.
 *
 * A `Set` both removes duplicates and keeps the first position of each entry, so the stored list reads
 * back the way the admin wrote it.
 */
function canonicalHosts(hosts: readonly string[]): string[] {
  const canonical = new Set<string>();
  for (const entry of hosts) {
    const normalized = normalizeMcpHostEntry(entry);
    if (normalized === null) throw new ValidationAppException({}, 'common.validation.mcpHostEntry');
    canonical.add(normalized);
  }
  return [...canonical];
}
