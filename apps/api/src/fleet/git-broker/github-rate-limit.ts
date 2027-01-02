import { RepoCheckException } from './repo-check.exception';

/** GitHub's own words for its primary and its secondary limit, both of which it may answer with a 403. */
const RATE_LIMIT_MESSAGE = /rate limit/i;

/**
 * Whether GitHub refused a request only because koda asked too often. A 429 always means that; a 403 means it
 * when its message says so, and otherwise it means a permission the App does not hold.
 */
export function isGithubRateLimited(res: { status: number; body: unknown }): boolean {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  const message = typeof res.body === 'object' && res.body !== null
    ? (res.body as Record<string, unknown>)['message']
    : undefined;
  return typeof message === 'string' && RATE_LIMIT_MESSAGE.test(message);
}

/**
 * A rate limit as a forge failure. Its public reason is `provider_error`, which every caller already treats as
 * passing; the class is what a caller that must tell it apart from other provider errors looks at.
 */
export class GithubRateLimitedException extends RepoCheckException {
  constructor() {
    super('provider_error');
  }
}
