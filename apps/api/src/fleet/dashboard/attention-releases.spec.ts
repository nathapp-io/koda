import type { UndeployedRelease, UnreleasedWork } from '../release-watch/release-watch.domain';
import { releaseUndeployedItems, workUnreleasedItems } from './attention-releases';
import { ATTENTION_KINDS, SUBJECT_TYPES, type AttentionItem } from './dashboard.types';

const OLDEST = new Date('2027-02-26T12:00:00.000Z');
const BEHIND_SINCE = new Date('2027-02-26T09:00:00.000Z');
const UNREAD_SINCE = new Date('2027-03-04T12:00:00.000Z');

/** One watched repository whose work waited for its release, as the reader answers it. */
const work = (over: Partial<UnreleasedWork> = {}): UnreleasedWork => ({
  repoId: 'repo1',
  owner: 'acme',
  name: 'web',
  defaultBranch: 'main',
  projectSlug: 'web',
  tag: 'v1.2.0',
  commits: 4,
  oldestUnreleasedAt: OLDEST,
  ...over,
});

/** One environment of a watched repository, as the reader answers it. */
const undeployed = (over: Partial<UndeployedRelease> = {}): UndeployedRelease => ({
  environmentId: 'env1',
  environmentName: 'production',
  repoId: 'repo1',
  owner: 'acme',
  name: 'web',
  projectSlug: 'web',
  state: 'behind',
  version: '1.1.0',
  tag: 'v1.2.0',
  since: BEHIND_SINCE,
  ...over,
});

const only = (items: readonly AttentionItem[]): AttentionItem => {
  const [first, ...rest] = items;
  expect(rest).toEqual([]);
  if (first === undefined) throw new Error('expected exactly one item');
  return first;
};

describe('workUnreleasedItems (US-008)', () => {
  it('AC-10: one warning item for the repository, with the release it waits for', () => {
    expect(workUnreleasedItems([work()])).toEqual([{
      key: 'work_unreleased:repo1',
      kind: 'work_unreleased',
      severity: 'warning',
      subjectType: 'repo',
      subjectId: 'repo1',
      subjectName: 'acme/web',
      projectSlug: 'web',
      since: OLDEST.toISOString(),
      release: {
        tag: 'v1.2.0',
        commits: 4,
        url: 'https://github.com/acme/web/compare/v1.2.0...main',
      },
    }]);
  });

  it('AC-11: encodes the branch and the tag of the comparison', () => {
    const item = only(workUnreleasedItems([work({ defaultBranch: 'release/next' })]));
    expect(item.release?.url).toBe('https://github.com/acme/web/compare/v1.2.0...release%2Fnext');

    const tagged = only(workUnreleasedItems([work({ tag: 'release/1.2.0' })]));
    expect(tagged.release?.url).toBe('https://github.com/acme/web/compare/release%2F1.2.0...main');
  });

  it('keeps the order the reader gave the repositories', () => {
    const items = workUnreleasedItems([work({ repoId: 'first' }), work({ repoId: 'second' })]);
    expect(items.map((item) => item.key)).toEqual(['work_unreleased:first', 'work_unreleased:second']);
  });

  it('answers no item for no repository', () => {
    expect(workUnreleasedItems([])).toEqual([]);
  });
});

describe('releaseUndeployedItems (US-008)', () => {
  it('AC-12: one warning item naming the environment and its repository, with its state, version and tag', () => {
    expect(releaseUndeployedItems([undeployed()])).toEqual([{
      key: 'release_undeployed:env1',
      kind: 'release_undeployed',
      severity: 'warning',
      subjectType: 'environment',
      subjectId: 'env1',
      subjectName: 'production of acme/web',
      projectSlug: 'web',
      since: BEHIND_SINCE.toISOString(),
      environment: { state: 'behind', version: '1.1.0', tag: 'v1.2.0' },
    }]);
  });

  it('names an unread environment as unread, with the version or the tag it never had', () => {
    const item = only(releaseUndeployedItems([undeployed({
      state: 'unread', version: null, tag: null, since: UNREAD_SINCE,
    })]));

    expect(item).toMatchObject({
      subjectName: 'production of acme/web',
      since: UNREAD_SINCE.toISOString(),
      environment: { state: 'unread', version: null, tag: null },
    });
  });

  it('carries no address of the environment', () => {
    const item = only(releaseUndeployedItems([undeployed()]));
    expect(JSON.stringify(item)).not.toMatch(/https?:\/\//);
  });
});

describe('the two checks of the release watch (US-008)', () => {
  it('stay next to each other, followed only by the leftover check (US-010), and have their own subject types', () => {
    expect(ATTENTION_KINDS.slice(-3)).toEqual(['work_unreleased', 'release_undeployed', 'job_leftover']);
    expect(SUBJECT_TYPES).toContain('repo');
    expect(SUBJECT_TYPES).toContain('environment');
  });
});
