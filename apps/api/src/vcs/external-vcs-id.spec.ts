import { externalVcsIdFor, externalVcsRepoFor, namesSameRepository, repoRefFromExternalVcsId } from './external-vcs-id';

describe('externalVcsIdFor (M11)', () => {
  it('qualifies the issue number with the repository', () => {
    expect(externalVcsIdFor({ repoOwner: 'acme', repoName: 'widgets' }, 42)).toBe('acme/widgets#42');
  });

  it('keeps a GitLab subgroup path as the owner', () => {
    expect(externalVcsIdFor({ repoOwner: 'group/sub', repoName: 'app' }, 3)).toBe('group/sub/app#3');
  });
});

describe('repoRefFromExternalVcsId', () => {
  it('answers the repository an owner/repo#N id names', () => {
    expect(repoRefFromExternalVcsId('acme/widgets#42')).toEqual({ repoOwner: 'acme', repoName: 'widgets' });
  });

  it('answers the nested namespace of a GitLab id', () => {
    expect(repoRefFromExternalVcsId('group/sub/app#3')).toEqual({ repoOwner: 'group/sub', repoName: 'app' });
  });

  it.each([[null], [''], ['12'], ['acme/widgets#'], ['acme#1'], ['/widgets#1']])(
    'answers null for %s, which names no repository',
    (externalVcsId) => {
      expect(repoRefFromExternalVcsId(externalVcsId)).toBeNull();
    },
  );
});

/**
 * B3 (branch fix): `owner/repo#N` cannot tell two repositories apart when they share owner and name. The
 * identity adds the forge and — because a GitLab instance can host the same path as another — its host.
 */
describe('externalVcsRepoFor (B3)', () => {
  const bound = (over: Record<string, string> = {}) => ({
    repoOwner: 'acme', repoName: 'app',
    fleetRepo: {
      provider: 'github', owner: 'acme', name: 'app', host: 'https://github.com', ...over,
    },
  });

  it('names the forge, the host and the canonical owner and name', () => {
    expect(externalVcsRepoFor(bound())).toBe('github:github.com/acme/app');
  });

  it('folds a GitHub owner and name to lower case, which GitHub treats as the same repository', () => {
    expect(externalVcsRepoFor(bound({ owner: 'ACME', name: 'App' }))).toBe('github:github.com/acme/app');
  });

  it('keeps a GitLab namespace exact and normalises its host', () => {
    expect(externalVcsRepoFor(bound({
      provider: 'gitlab', owner: 'Group/Sub', name: 'App', host: 'https://GitLab.Example.com/',
    }))).toBe('gitlab:gitlab.example.com/Group/Sub/App');
  });

  it('tells the same owner and name on two GitLab hosts apart', () => {
    const first = externalVcsRepoFor(bound({ provider: 'gitlab', host: 'https://gitlab.one.example' }));
    const second = externalVcsRepoFor(bound({ provider: 'gitlab', host: 'https://gitlab.two.example' }));

    expect(first).not.toBe(second);
  });

  it('tells GitHub and GitLab apart for the same owner and name', () => {
    expect(externalVcsRepoFor(bound())).not.toBe(externalVcsRepoFor(bound({ provider: 'gitlab' })));
  });

  it('answers null for a record that names no bound repository', () => {
    expect(externalVcsRepoFor({ repoOwner: 'acme', repoName: 'app' })).toBeNull();
    expect(externalVcsRepoFor({ repoOwner: 'acme', repoName: 'app', fleetRepo: null })).toBeNull();
  });
});

describe('namesSameRepository', () => {
  const record = { provider: 'github', repoOwner: 'ACME', repoName: 'App' };

  it('matches GitHub owner and name case-insensitively', () => {
    expect(namesSameRepository(record, { provider: 'github', owner: 'acme', name: 'app' })).toBe(true);
  });

  it('matches GitLab exactly', () => {
    const gitlab = { provider: 'gitlab', repoOwner: 'Group', repoName: 'App' };
    expect(namesSameRepository(gitlab, { provider: 'gitlab', owner: 'Group', name: 'App' })).toBe(true);
    expect(namesSameRepository(gitlab, { provider: 'gitlab', owner: 'group', name: 'App' })).toBe(false);
  });

  it('never matches across forges', () => {
    expect(namesSameRepository(record, { provider: 'gitlab', owner: 'acme', name: 'app' })).toBe(false);
  });
});
