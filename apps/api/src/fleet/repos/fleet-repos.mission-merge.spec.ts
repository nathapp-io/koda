import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { MissionMergeException } from './mission-merge.exception';
import { FleetReposService } from './fleet-repos.service';
import type { UpdateMissionMergeDto } from './dto/update-mission-merge.dto';

/**
 * US-002 (missions merge): the repo-level `missionMerge` switch. It follows `fixAllowUnprotected`
 * everywhere — one boolean column, a service write with its audit in one transaction, and a read
 * projection the mission engine builds `mergeAllowed` from.
 *
 * Unlike the FIX override, missions are GitHub only: enabling is refused for any repo that is not a
 * GitHub repo with an App installation, and disabling is never refused.
 */
describe('FleetReposService.configureMissionMerge', () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'repo', defaultBranch: 'main',
    githubInstallationId: 1n, createdById: 'u0', createdAt: new Date(0), autoReview: false,
    autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000', autoReviewEnabledById: null,
    autoReviewEnabledByType: null, autoReviewEnabledAt: null, fixTrustDetectedChecks: false,
    fixAllowUnprotected: false, missionMerge: false, ...overrides,
  });
  let repo: { findById: ReturnType<typeof vi.fn>; updateMissionMerge: ReturnType<typeof vi.fn> };
  let tx: { run: ReturnType<typeof vi.fn> };
  let audit: { record: ReturnType<typeof vi.fn> };
  let permissions: { canHoldKey: ReturnType<typeof vi.fn> };

  const service = () => new FleetReposService(
    repo as never, {} as never, {} as never, {} as never, {} as never,
    { gitlabBotName: 'koda-fleet' } as never, { record: vi.fn() } as never, tx as never,
    audit as never, permissions as never, { webPublicUrl: null } as never, {} as never, {} as never, {} as never,
  );
  const principal = (actorType: 'user' | 'agent' = 'user') =>
    ({ actorType, id: actorType === 'user' ? 'u1' : 'a1' }) as never;
  const configure = (enabled: boolean, actorType: 'user' | 'agent' = 'user') =>
    service().configureMissionMerge(principal(actorType), 'r1', { enabled } as UpdateMissionMergeDto);

  beforeEach(() => {
    repo = {
      findById: vi.fn().mockResolvedValue(row()),
      updateMissionMerge: vi.fn().mockImplementation(async (_id, value) => row({ missionMerge: value })),
    };
    tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    audit = { record: vi.fn() };
    permissions = { canHoldKey: vi.fn().mockResolvedValue(true) };
  });

  it('enabling writes the flag and records one audit entry with the key and the allowed summary', async () => {
    const result = await configure(true);
    expect(repo.updateMissionMerge).toHaveBeenCalledExactlyOnceWith('r1', true);
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.repo.mission.merge', resourceType: 'fleet-repo', resourceId: 'r1',
      projectId: 'p1', summary: 'mission merge allowed',
    });
    expect(result).toMatchObject({ id: 'r1', missionMerge: true });
  });

  it('disabling records one audit entry with the disallowed summary', async () => {
    const result = await configure(false);
    expect(repo.updateMissionMerge).toHaveBeenCalledExactlyOnceWith('r1', false);
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.repo.mission.merge', resourceType: 'fleet-repo', resourceId: 'r1',
      projectId: 'p1', summary: 'mission merge disallowed',
    });
    expect(result).toMatchObject({ id: 'r1', missionMerge: false });
  });

  it('records the audit inside the transaction that holds the write', async () => {
    const events: string[] = [];
    tx.run.mockImplementation(async (fn: () => Promise<unknown>) => { events.push('begin'); const value = await fn(); events.push('end'); return value; });
    repo.updateMissionMerge.mockImplementation(async () => { events.push('update'); return row({ missionMerge: true }); });
    audit.record.mockImplementation(async () => { events.push('audit'); });
    await configure(true);
    expect(events).toEqual(['begin', 'update', 'audit', 'end']);
  });

  it('404s an unknown repo with the fleet.repos key and writes nothing', async () => {
    repo.findById.mockResolvedValue(null);
    await expect(configure(true)).rejects.toBeInstanceOf(NotFoundAppException);
    await expect(configure(true)).rejects.toMatchObject({ prefix: 'fleet.repos' });
    expect(repo.updateMissionMerge).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('refuses enabling on a GitHub repo with no installation, and writes nothing', async () => {
    repo.findById.mockResolvedValue(row({ githubInstallationId: null }));
    const error = await configure(true).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MissionMergeException);
    expect(error).toMatchObject({ reason: 'github app required', status: 422 });
    expect(repo.updateMissionMerge).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-10: rejects enabling for a GitLab repository with MissionMergeException', async () => {
    repo.findById.mockResolvedValue(row({ provider: 'gitlab', githubInstallationId: null }));
    const error = await configure(true).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MissionMergeException);
    expect(error).toMatchObject({ reason: 'github app required', status: 422 });
    expect(repo.updateMissionMerge).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-11: does not reject disabling for a GitLab repository', async () => {
    repo.findById.mockResolvedValue(row({ provider: 'gitlab', githubInstallationId: null, missionMerge: true }));
    await expect(configure(false)).resolves.toMatchObject({ id: 'r1', missionMerge: false });
    expect(repo.updateMissionMerge).toHaveBeenCalledExactlyOnceWith('r1', false);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ summary: 'mission merge disallowed' }));
  });

  it('needs no dispatch permission from its caller', async () => {
    permissions.canHoldKey.mockResolvedValue(false);
    await expect(configure(true)).resolves.toMatchObject({ missionMerge: true });
    expect(permissions.canHoldKey).not.toHaveBeenCalled();
  });
});

describe('FleetReposService.findMissionRepo', () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'repo', defaultBranch: 'main',
    githubInstallationId: 7n, host: 'https://github.com', createdById: 'u0', createdAt: new Date(0),
    autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
    autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
    ...overrides,
  });
  let repo: { findById: ReturnType<typeof vi.fn> };
  const service = () => new FleetReposService(
    repo as never, {} as never, {} as never, {} as never, {} as never,
    { gitlabBotName: 'koda-fleet' } as never, { record: vi.fn() } as never, { run: vi.fn() } as never,
    { record: vi.fn() } as never, {} as never, { webPublicUrl: null } as never, {} as never, {} as never, {} as never,
  );

  beforeEach(() => { repo = { findById: vi.fn() }; });

  it('returns null for an unknown repo', async () => {
    repo.findById.mockResolvedValue(null);
    await expect(service().findMissionRepo('unknown')).resolves.toBeNull();
  });

  it('AC-13: answers missionMerge false for a row without the field', async () => {
    repo.findById.mockResolvedValue(row());
    await expect(service().findMissionRepo('r1')).resolves.toEqual({
      id: 'r1', projectId: 'p1', owner: 'acme', name: 'repo', githubInstallationId: 7n,
      defaultBranch: 'main', provider: 'github', host: 'https://github.com',
      missionMerge: false, projectDeleted: false,
    });
  });

  it('answers the stored setting and the soft delete of the owning project', async () => {
    repo.findById.mockResolvedValue(row({
      provider: 'gitlab', host: 'https://gitlab.example.com', githubInstallationId: null,
      missionMerge: true, project: { slug: 'sb', name: 'Sandbox', deleted: true },
    }));
    await expect(service().findMissionRepo('r1')).resolves.toEqual({
      id: 'r1', projectId: 'p1', owner: 'acme', name: 'repo', githubInstallationId: null,
      defaultBranch: 'main', provider: 'gitlab', host: 'https://gitlab.example.com',
      missionMerge: true, projectDeleted: true,
    });
  });
});

/**
 * AC-14: the 422 the route answers carries its text from the API i18n files, in both locales, with
 * the `{reason}` placeholder the exception fills in.
 */
describe('fleet.missionMerge translation keys', () => {
  type Catalog = Record<string, Record<string, Record<string, string>>>;
  const load = (lang: string): Catalog =>
    JSON.parse(readFileSync(join(__dirname, '..', '..', 'i18n', lang, 'fleet.json'), 'utf8')) as Catalog;

  it.each(['en', 'zh'])('AC-14: the %s message file carries a 422 text with {reason}', (lang) => {
    const text = load(lang)['missionMerge']?.['422'];
    expect(typeof text).toBe('string');
    expect(text).toContain('{reason}');
  });
});
