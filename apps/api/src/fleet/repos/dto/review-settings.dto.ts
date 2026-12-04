import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, Max, Min, ValidateIf } from 'class-validator';
import type { IEmailConfig } from '../../../config/email.config';
import type { IFleetConfig } from '../../../config/fleet.config';
import type { FleetReviewSettingValue, ReviewTrigger } from '../../reviews/review-timing';
import { fleetWebhookBaseUrl } from '../../reviews/review-webhook-url';
import {
  REVIEW_INTERVAL_MAX_MINUTES,
  REVIEW_INTERVAL_MIN_MINUTES,
  REVIEW_TRIGGERS,
} from '../domain/fleet-review-setting.domain';

/**
 * Only an absent field means "keep the stored value". An explicit `null` is a value the setting does
 * not have, so it fails validation with a 400 instead of being read as an omission.
 */
const isGiven = (_object: unknown, value: unknown): boolean => value !== undefined;

/** The route of the GitHub review webhook under the instance base URL (US-005). */
const GITHUB_WEBHOOK_PATH = '/fleet/webhooks/github';

/**
 * US-002: the body of `PATCH /fleet/review-settings`. Both fields are optional and both are bounded:
 * the trigger is one of the two the pass understands, and the interval is 1..1440 whole minutes. The
 * DTO validates twice — in the global pipe, and again inside the approval command, which has no HTTP
 * pipe — so both paths refuse the same bodies.
 */
export class UpdateReviewSettingsDto {
  @ApiPropertyOptional({ enum: REVIEW_TRIGGERS, description: 'How auto-review is triggered' })
  @ValidateIf(isGiven) @IsIn(REVIEW_TRIGGERS, { message: 'fleet.reviewSettings.trigger' })
  trigger?: ReviewTrigger;

  @ApiPropertyOptional({
    type: Number, minimum: REVIEW_INTERVAL_MIN_MINUTES, maximum: REVIEW_INTERVAL_MAX_MINUTES,
    description: 'Minutes between backup passes when the trigger is interval',
  })
  @ValidateIf(isGiven) @IsInt({ message: 'fleet.reviewSettings.intervalMinutes' })
  @Min(REVIEW_INTERVAL_MIN_MINUTES, { message: 'fleet.reviewSettings.intervalMinutes' })
  @Max(REVIEW_INTERVAL_MAX_MINUTES, { message: 'fleet.reviewSettings.intervalMinutes' })
  intervalMinutes?: number;
}

/**
 * The setting as both routes answer it: the timing, the webhook URL an admin pastes into GitHub, and
 * whether this deployment can receive GitHub events at all. The two webhook fields say why instant
 * mode cannot work yet — no public base URL, or no webhook secret — so the web card can point at the
 * missing piece instead of offering a switch that does nothing.
 */
export class FleetReviewSettingsDto {
  @ApiProperty({ enum: REVIEW_TRIGGERS, description: 'The instance-wide default trigger' })
  declare trigger: ReviewTrigger;

  @ApiProperty({ minimum: REVIEW_INTERVAL_MIN_MINUTES, maximum: REVIEW_INTERVAL_MAX_MINUTES, description: 'The instance-wide backup interval, in minutes' })
  declare intervalMinutes: number;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'The GitHub review webhook URL, when a public base URL is configured' })
  declare githubWebhookUrl: string | null;

  @ApiProperty({ description: 'Whether GITHUB_APP_WEBHOOK_SECRET is set, so GitHub events can be verified' })
  declare githubWebhookConfigured: boolean;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'The public base URL of this API, which the webhook URLs hang off' })
  declare webhookBaseUrl: string | null;

  static from(
    setting: FleetReviewSettingValue,
    fleet: Pick<IFleetConfig, 'githubAppWebhookSecret' | 'webhookPublicUrl'>,
    email: Pick<IEmailConfig, 'webPublicUrl'>,
  ): FleetReviewSettingsDto {
    const base = fleetWebhookBaseUrl(fleet, email);
    return Object.assign(new FleetReviewSettingsDto(), {
      trigger: setting.trigger,
      intervalMinutes: setting.intervalMinutes,
      githubWebhookUrl: base === null ? null : `${base}${GITHUB_WEBHOOK_PATH}`,
      githubWebhookConfigured: Boolean(fleet.githubAppWebhookSecret),
      webhookBaseUrl: base,
    });
  }
}
