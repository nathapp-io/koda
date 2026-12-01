import { Inject, Injectable } from '@nestjs/common';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../../config/two-factor.config';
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
}
