import { ApiProperty } from '@nestjs/swagger';

/**
 * US-006: the answer of `POST /fleet/repos/:id/gitlab-webhook-secret`.
 *
 * `url` is the delivery route GitLab is configured with, and `secret` is the plaintext it must send in
 * `X-Gitlab-Token`. The secret leaves the server exactly here — the stored row keeps ciphertext and
 * the approval request keeps nothing — so an admin who loses it regenerates rather than reads it again.
 */
export class GitlabWebhookSecretDto {
  @ApiProperty({ description: 'The URL to paste into GitLab > Settings > Webhooks' })
  declare url: string;

  @ApiProperty({ description: 'The secret token to paste into the same webhook; it is answered once, at creation or regeneration' })
  declare secret: string;

  static from(url: string, secret: string): GitlabWebhookSecretDto {
    return Object.assign(new GitlabWebhookSecretDto(), { url, secret });
  }
}
