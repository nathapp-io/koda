import { GithubRateLimitedException, isGithubRateLimited } from './github-rate-limit';

describe('isGithubRateLimited', () => {
  it.each([
    [429, undefined, true],
    [403, { message: 'API rate limit exceeded for installation ID 7.' }, true],
    [403, { message: 'You have exceeded a secondary rate limit.' }, true],
    [403, { message: 'Resource not accessible by integration' }, false],
    [403, undefined, false],
    [500, { message: 'rate limit' }, false],
    [201, {}, false],
  ])('answers %i with %j as %s', (status, body, limited) => {
    expect(isGithubRateLimited({ status, body })).toBe(limited);
  });

  it('is a provider_error to a caller that does not look for it', () => {
    expect(new GithubRateLimitedException().reason).toBe('provider_error');
  });
});
