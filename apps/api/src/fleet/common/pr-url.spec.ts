import { linkedPrNumber } from './pr-url';

const github = { provider: 'github' as const, owner: 'acme', name: 'app', host: 'https://github.com' };
const gitlab = { provider: 'gitlab' as const, owner: 'acme/team', name: 'app', host: 'https://gitlab.example.com/gl' };

describe('linkedPrNumber', () => {
  it.each([
    ['https://github.com/acme/app/pull/8', github, 8],
    ['https://github.com/Acme/App/pull/8/', github, 8],
    ['https://github.com/acme/app/pull/8/files', github, null],
    ['https://github.com/acme/other/pull/8', github, null],
    ['https://github.com/acme/app/issues/8', github, null],
    ['https://gitlab.example.com/gl/acme/team/app/-/merge_requests/3', gitlab, 3],
    ['https://gitlab.com/acme/team/app/-/merge_requests/3', gitlab, null],
    ['not a url', github, null],
  ])('%s', (url, repo, expected) => {
    expect(linkedPrNumber(repo, url)).toBe(expected);
  });

  it('refuses the same path on another site', () => {
    expect(linkedPrNumber(github, 'https://github.com.example.net/acme/app/pull/8')).toBeNull();
    expect(linkedPrNumber(github, 'http://github.com/acme/app/pull/8')).toBeNull();
  });
});
