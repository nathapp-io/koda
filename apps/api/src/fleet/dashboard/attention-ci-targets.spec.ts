import type { CiFailedTarget } from '../ci-sync/ci-target.domain';
import { ciSyncFailureItems } from './attention-ci-targets';

const NOW = new Date('2026-10-05T12:00:00.000Z');
const ago = (minutes: number): Date => new Date(NOW.getTime() - minutes * 60_000);
const GLOBAL = { kind: 'global' } as const;
const project = (projectId: string) => ({ kind: 'project', projectId }) as const;

const failed = (over: Partial<CiFailedTarget> = {}): CiFailedTarget => ({
  id: 't1', secretId: 's1', targetName: 'COPY_NAME', secretName: 'DEPLOY_VALUE', secretProjectId: 'p1',
  secretProjectSlug: 'web', globalSecret: false, repo: 'acme/app', repoProjectId: 'p1', repoProjectSlug: 'web',
  failure: 'permission_missing', failingSince: ago(1), ...over,
});
const ofGlobal = (over: Partial<CiFailedTarget> = {}) =>
  failed({ secretProjectId: null, secretProjectSlug: null, globalSecret: true, ...over });
const orphan = (over: Partial<CiFailedTarget> = {}) =>
  failed({ secretId: null, secretName: null, secretProjectId: null, secretProjectSlug: null, ...over });

describe('ciSyncFailureItems', () => {
  it('carries the secret, the project, the oldest failure, the count and the repos, and nothing else', () => {
    expect(ciSyncFailureItems([failed()], GLOBAL, NOW)).toEqual([{
      key: 'ci_sync_failed:s1', kind: 'ci_sync_failed', severity: 'error', subjectType: 'secret', subjectId: 's1',
      subjectName: 'DEPLOY_VALUE', projectSlug: 'web', since: ago(1).toISOString(), failure: 'permission_missing',
      failedTargets: 1, repos: ['acme/app'],
    }]);
  });

  it('reports a permanent failure at once', () => {
    expect(ciSyncFailureItems([failed({ failingSince: NOW })], GLOBAL, NOW)).toHaveLength(1);
  });

  it.each(['store_unavailable', 'provider_unreachable', 'provider_error'] as const)(
    'reports %s only once it has lasted 15 minutes',
    (failure) => {
      const at = (minutes: number) => ciSyncFailureItems([failed({ failure, failingSince: ago(minutes) })], GLOBAL, NOW);
      expect(at(14.99)).toEqual([]);
      expect(at(15)).toHaveLength(1);
    },
  );

  it('groups by secret: the oldest names the word and the time, at most 3 repo names, each once', () => {
    const rows = [
      failed({ id: 't1', failingSince: ago(5), repo: 'acme/b' }),
      failed({ id: 't2', failingSince: ago(60), repo: 'acme/a', failure: 'provider_error' }),
      failed({ id: 't3', failingSince: ago(4), repo: 'acme/a' }),
      failed({ id: 't4', failingSince: ago(3), repo: 'acme/c' }),
      failed({ id: 't5', failingSince: ago(2), repo: 'acme/d' }),
      failed({ id: 't6', failingSince: ago(1), failure: 'provider_error' }),
      failed({ id: 't7', secretId: 's2', secretName: 'OTHER' }),
    ];
    expect(ciSyncFailureItems(rows, GLOBAL, NOW)).toMatchObject([
      { subjectId: 's1', since: ago(60).toISOString(), failure: 'provider_error', failedTargets: 5, repos: ['acme/a', 'acme/b', 'acme/c'] },
      { subjectId: 's2', subjectName: 'OTHER', failedTargets: 1 },
    ]);
  });

  it('gives a copy that outlived its secret an item of its own, under the project of its repo', () => {
    expect(ciSyncFailureItems([orphan(), orphan({ id: 't2' })], GLOBAL, NOW)).toMatchObject([
      { key: 'ci_sync_failed:t1', subjectType: 'ci_target', subjectId: 't1', subjectName: 'COPY_NAME', projectSlug: 'web', failedTargets: 1 },
      { key: 'ci_sync_failed:t2' },
    ]);
    expect(ciSyncFailureItems([orphan()], project('p1'), NOW)).toHaveLength(1);
    expect(ciSyncFailureItems([orphan()], project('p2'), NOW)).toEqual([]);
  });

  it('shows a project its own secrets only', () => {
    const rows = [failed()];
    expect(ciSyncFailureItems(rows, project('p1'), NOW)).toHaveLength(1);
    expect(ciSyncFailureItems(rows, project('p2'), NOW)).toEqual([]);
    expect(ciSyncFailureItems([failed({ repoProjectId: 'p2' })], project('p1'), NOW)).toEqual([]);
    expect(ciSyncFailureItems([failed({ repoProjectId: 'p2' })], project('p2'), NOW)).toEqual([]);
  });

  it.each([
    ['a global secret', ofGlobal({ failure: 'project_deleted' }), GLOBAL, 1],
    ['the orphan of a global secret', orphan({ globalSecret: true, failure: 'project_deleted' }), GLOBAL, 1],
    ['a secret of the deleted project', failed({ failure: 'project_deleted' }), GLOBAL, 0],
    ['a secret of the deleted project, in its project', failed({ failure: 'project_deleted' }), project('p1'), 0],
    ['the orphan of such a secret', orphan({ failure: 'project_deleted' }), GLOBAL, 0],
  ])('reports project_deleted of %s %#', (_case, row, scope, items) => {
    expect(ciSyncFailureItems([row], scope, NOW)).toHaveLength(items);
  });

  it('never shows a project a global secret, nor the orphan of one', () => {
    for (const row of [ofGlobal(), orphan({ globalSecret: true })]) {
      expect(ciSyncFailureItems([row], project('p1'), NOW)).toEqual([]);
      expect(ciSyncFailureItems([row], GLOBAL, NOW)).toHaveLength(1);
    }
    expect(ciSyncFailureItems([ofGlobal()], GLOBAL, NOW)[0].projectSlug).toBeNull();
  });
});
