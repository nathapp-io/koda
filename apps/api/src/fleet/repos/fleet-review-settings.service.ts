import { Inject, Injectable } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import type { UserPrincipal, AgentPrincipal } from '../../auth/principal/koda-principal.types';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import type { FleetReviewSettingValue } from '../reviews/review-timing';
import {
  DEFAULT_FLEET_REVIEW_SETTING,
  FLEET_REVIEW_SETTING_ID,
  FLEET_REVIEW_SETTING_REPOSITORY,
  type FleetReviewSettingPatch,
  type IFleetReviewSettingRepository,
} from './domain/fleet-review-setting.domain';
import { FleetReviewSettingsDto, UpdateReviewSettingsDto } from './dto/review-settings.dto';

/**
 * US-002: the instance-wide review timing — when auto-review runs for every repo that does not
 * override it, and the webhook facts an admin needs to turn instant mode on.
 *
 * A missing row is the documented default (`interval` / 5): neither migration inserts one, and a
 * read must not insert one either, so {@link get} answers the default without writing. The write and
 * its audit entry share one transaction, and the answer is the same shape the read answers — the web
 * card replaces its whole settings object with the save's result.
 *
 * `get()` is also what the review pass reads: its `trigger` and `intervalMinutes` are the instance
 * value the due rule falls back to (US-003).
 */
@Injectable()
export class FleetReviewSettingsService {
  constructor(
    @Inject(FLEET_REVIEW_SETTING_REPOSITORY) private readonly settings: IFleetReviewSettingRepository,
    @Inject(FLEET_CFG) private readonly fleet: Pick<IFleetConfig, 'githubAppWebhookSecret' | 'webhookPublicUrl'>,
    @Inject(EMAIL_CFG) private readonly email: Pick<IEmailConfig, 'webPublicUrl'>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
  ) {}

  /** The setting as the routes answer it, defaulted when nothing was ever written. */
  async get(): Promise<FleetReviewSettingsDto> {
    return FleetReviewSettingsDto.from(await this.value(), this.fleet, this.email);
  }

  /** The stored timing, or the default when the row does not exist. A read never inserts. */
  async value(): Promise<FleetReviewSettingValue> {
    return (await this.settings.find()) ?? DEFAULT_FLEET_REVIEW_SETTING;
  }

  /**
   * Stores a partial change: a field the body omits keeps the value the instance has, and the
   * repository merges the named fields over the row it locked, so a concurrent save of the other
   * field cannot be lost. The audit entry names the one row and is written in the same transaction as
   * the write, so an entry never describes a change that rolled back.
   *
   * The principal is part of the signature because the approval engine re-enters this method as the
   * requesting actor; the setting records no attribution, so the entry's actor is the context's.
   */
  async update(
    _principal: UserPrincipal | AgentPrincipal,
    dto: UpdateReviewSettingsDto,
  ): Promise<FleetReviewSettingsDto> {
    return this.txManager.run(async () => {
      const patch: FleetReviewSettingPatch = {
        ...(dto.trigger === undefined ? {} : { trigger: dto.trigger }),
        ...(dto.intervalMinutes === undefined ? {} : { intervalMinutes: dto.intervalMinutes }),
      };
      const stored = await this.settings.update(patch);
      await this.audit.record({
        key: 'fleet.repo.review.configure',
        resourceType: 'fleet-review-setting',
        resourceId: FLEET_REVIEW_SETTING_ID,
        projectId: null,
        summary: `review timing: ${stored.trigger} ${stored.intervalMinutes}`,
      });
      return FleetReviewSettingsDto.from(stored, this.fleet, this.email);
    });
  }
}
