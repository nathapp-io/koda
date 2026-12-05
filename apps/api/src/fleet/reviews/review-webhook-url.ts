import type { IEmailConfig } from '../../config/email.config';
import type { IFleetConfig } from '../../config/fleet.config';

export function fleetWebhookBaseUrl(
  fleet: Pick<IFleetConfig, 'webhookPublicUrl'>,
  email: Pick<IEmailConfig, 'webPublicUrl'>,
): string | null {
  if (fleet.webhookPublicUrl) return fleet.webhookPublicUrl;
  return email.webPublicUrl ? `${email.webPublicUrl}/api` : null;
}
