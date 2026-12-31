import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FleetRepoDto } from './dto/fleet-repo.dto';
import { FleetReposService } from './fleet-repos.service';
import type { UpdateCiRerunDto } from './dto/update-ci-rerun.dto';

/**
 * US-002 (operator-ci-rerun): the repo-level `ciRerun` switch. The refusal is `CiRerunException`,
 * the `fleet.ciRerun` 422 whose prefix and `{ reason }` these cases assert. Enabling needs a GitHub repository
 * with an App installation, and the App has to be allowed to rerun before anything is written: the
 * rerun token is minted first and dropped. Disabling is always allowed. A switch that already has
 * the value writes nothing, and every real switch writes one audit entry in its own transaction.
 */
describe('FleetReposService.configureCiRerun', () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'repo', defaultBranch: 'main',
    githubInstallationId: 7n, createdById: 'u0', createdAt: new Date(0), autoReview: false,
    autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000', autoReviewEnabledById: null,
    autoReviewEnabledByType: null, autoReviewEnabledAt: null, fixTrustDetectedChecks: false,
    fixAllowUnprotected: false, missionMerge: false, ciRerun: false, ciRerunEnabledAt: null,
    ciCheckedAt: null, ...overrides,
  });
  let repo: {
    findById: ReturnType<typeof vi.fn>;
    lockById: ReturnType<typeof vi.fn>;
    updateCiRerun: ReturnType<typeof vi.fn>;
  };
  let github: { mintCiRerunToken: ReturnType<typeof vi.fn> };
  let tx: { run: ReturnType<typeof vi.fn> };
  let audit: { record: ReturnType<typeof vi.fn> };

  const service = () => new FleetReposService(
    repo as never, github as never, {} as never, {} as never, {} as never,
    { gitlabBotName: 'koda-fleet' } as never, { record: vi.fn() } as never, tx as never,
    audit as never, {} as never, { webPublicUrl: null } as never, {} as never, {} as never, {} as never,
  );
  const principal = (actorType: 'user' | 'agent' = 'user') =>
    ({ actorType, id: actorType === 'user' ? 'u1' : 'a1' }) as never;
  const configure = (enabled: boolean, actorType: 'user' | 'agent' = 'user') =>
    service().configureCiRerun(principal(actorType), 'r1', { enabled } as UpdateCiRerunDto);

  beforeEach(() => {
    const current = row();
    repo = {
      findById: vi.fn().mockResolvedValue(current),
      lockById: vi.fn().mockResolvedValue(current),
      updateCiRerun: vi.fn().mockImplementation(async (_id: string, patch: { ciRerun: boolean; ciRerunEnabledAt: Date | null }) =>
        row({ ciRerun: patch.ciRerun, ciRerunEnabledAt: patch.ciRerunEnabledAt, ciCheckedAt: null })),
    };
    github = { mintCiRerunToken: vi.fn().mockResolvedValue({ token: 'ghs_rerun', expiresAt: new Date(0) }) };
    tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    audit = { record: vi.fn() };
  });

  it('AC-6: refuses a GitLab repository with 422, the reason github app required and no write', async () => {
    const gitlab = row({ provider: 'gitlab', githubInstallationId: null });
    repo.findById.mockResolvedValue(gitlab);
    repo.lockById.mockResolvedValue(gitlab);
    const error = await configure(true).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ status: 422, reason: 'github app required', prefix: 'fleet.ciRerun' });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
  });

  it('AC-6: refuses a GitHub repository without an installation with 422 and the reason github app required', async () => {
    const uninstalled = row({ githubInstallationId: null });
    repo.findById.mockResolvedValue(uninstalled);
    repo.lockById.mockResolvedValue(uninstalled);
    const error = await configure(true).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ status: 422, reason: 'github app required', prefix: 'fleet.ciRerun' });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
  });

  it('AC-7: refuses when the App may not rerun, names the Actions: write permission and writes nothing', async () => {
    github.mintCiRerunToken.mockRejectedValue(new RepoCheckException('app_permissions_insufficient'));
    const error = await configure(true).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      status: 422, reason: 'the GitHub App needs the permission Actions: write', prefix: 'fleet.ciRerun',
    });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-8: passes on any other failure of the mint', async () => {
    const failure = new RepoCheckException('provider_unreachable');
    github.mintCiRerunToken.mockRejectedValue(failure);
    const error = await configure(true).catch((thrown: unknown) => thrown);
    expect(error).toBe(failure);
    expect(error).toMatchObject({ reason: 'provider_unreachable', status: 422 });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-9: disabling never mints a rerun token and stores the switch off with a null moment', async () => {
    const enabled = row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) });
    repo.findById.mockResolvedValue(enabled);
    repo.lockById.mockResolvedValue(enabled);
    const result = await configure(false);
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
    expect(repo.updateCiRerun).toHaveBeenCalledExactlyOnceWith('r1', { ciRerun: false, ciRerunEnabledAt: null });
    expect(result).toMatchObject({ id: 'r1', ciRerun: false });
  });

  it('enabling mints the rerun token for the repo installation before writing, and stores the moment', async () => {
    const events: string[] = [];
    github.mintCiRerunToken.mockImplementation(async () => { events.push('mint'); return { token: 'ghs_rerun', expiresAt: new Date(0) }; });
    repo.updateCiRerun.mockImplementation(async (_id: string, patch: { ciRerun: boolean; ciRerunEnabledAt: Date | null }) => {
      events.push('update');
      return row({ ciRerun: patch.ciRerun, ciRerunEnabledAt: patch.ciRerunEnabledAt });
    });

    const result = await configure(true);

    expect(events).toEqual(['mint', 'update']);
    expect(github.mintCiRerunToken).toHaveBeenCalledExactlyOnceWith(7n, 'repo');
    expect(repo.updateCiRerun).toHaveBeenCalledExactlyOnceWith('r1', {
      ciRerun: true, ciRerunEnabledAt: expect.any(Date),
    });
    expect(result).toMatchObject({ id: 'r1', ciRerun: true });
  });

  it('AC-10: records one audit entry with the key and the allowed summary in the transaction of the write', async () => {
    const events: string[] = [];
    tx.run.mockImplementation(async (fn: () => Promise<unknown>) => { events.push('begin'); const value = await fn(); events.push('end'); return value; });
    repo.updateCiRerun.mockImplementation(async () => { events.push('update'); return row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) }); });
    audit.record.mockImplementation(async () => { events.push('audit'); });

    await configure(true);

    expect(events).toEqual(['begin', 'update', 'audit', 'end']);
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.repo.ci.rerun', resourceType: 'fleet-repo', resourceId: 'r1',
      projectId: 'p1', summary: 'CI rerun allowed',
    });
  });

  it('records the disallowed summary when disabling inside the transaction of the write', async () => {
    const enabled = row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) });
    repo.findById.mockResolvedValue(enabled);
    repo.lockById.mockResolvedValue(enabled);

    await configure(false);

    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.repo.ci.rerun', resourceType: 'fleet-repo', resourceId: 'r1',
      projectId: 'p1', summary: 'CI rerun disallowed',
    });
  });

  it('B5: prepareCiRerun mints the token before any transaction and returns the write as the callback', async () => {
    const events: string[] = [];
    github.mintCiRerunToken.mockImplementation(async () => { events.push('mint'); return { token: 'ghs_rerun', expiresAt: new Date(0) }; });
    tx.run.mockImplementation(async (fn: () => Promise<unknown>) => { events.push('begin'); const value = await fn(); events.push('end'); return value; });
    repo.updateCiRerun.mockImplementation(async () => { events.push('update'); return row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) }); });
    audit.record.mockImplementation(async () => { events.push('audit'); });

    const write = await service().prepareCiRerun(principal('agent'), 'r1', { enabled: true } as UpdateCiRerunDto);

    // The probe is done and no transaction has been opened yet: the approval engine owns the one that runs.
    expect(events).toEqual(['mint']);
    await expect(write()).resolves.toMatchObject({ id: 'r1', ciRerun: true });
    expect(events).toEqual(['mint', 'begin', 'update', 'audit', 'end']);
  });

  it('B5: prepareCiRerun mints nothing for a switch that already has the value', async () => {
    const enabled = row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) });
    repo.findById.mockResolvedValue(enabled);
    repo.lockById.mockResolvedValue(enabled);

    const write = await service().prepareCiRerun(principal('agent'), 'r1', { enabled: true } as UpdateCiRerunDto);

    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
    await expect(write()).resolves.toMatchObject({ id: 'r1', ciRerun: true });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-11: a switch that already has the value writes nothing and records nothing', async () => {
    const enabled = row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) });
    repo.findById.mockResolvedValue(enabled);
    repo.lockById.mockResolvedValue(enabled);
    await expect(configure(true)).resolves.toMatchObject({ id: 'r1', ciRerun: true });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();

    const disabled = row({ ciRerun: false });
    repo.findById.mockResolvedValue(disabled);
    repo.lockById.mockResolvedValue(disabled);
    await expect(configure(false)).resolves.toMatchObject({ id: 'r1', ciRerun: false });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('writes nothing when the switch moved while the token was being minted', async () => {
    // The mint runs outside the transaction; the locking read is what makes the value written the
    // one the row carries now.
    const enabled = row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) });
    repo.lockById.mockResolvedValue(enabled);
    await expect(configure(true)).resolves.toMatchObject({ id: 'r1', ciRerun: true });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('B8: refuses to enable without a probe when a disable landed between the read and the lock', async () => {
    // The read saw the switch on, so this request made no probe; the locked row says it is off, so the
    // callback is the one that would turn it on — an enable behind no proof that the App may rerun.
    repo.findById.mockResolvedValue(row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) }));
    repo.lockById.mockResolvedValue(row({ ciRerun: false, ciRerunEnabledAt: null }));

    const error = await configure(true).catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ status: 409, prefix: 'fleet.ciRerun' });
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('B8: refuses to enable when the locked row names another installation than the probed one', async () => {
    repo.findById.mockResolvedValue(row({ ciRerun: false }));
    // The same row, re-pointed at another App installation while the token was being minted.
    repo.lockById.mockResolvedValue(row({ ciRerun: false, githubInstallationId: 9n }));

    const error = await configure(true).catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ status: 409, prefix: 'fleet.ciRerun' });
    expect(github.mintCiRerunToken).toHaveBeenCalledExactlyOnceWith(7n, 'repo');
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('B8: refuses to enable when the locked row names another repository than the probed one', async () => {
    repo.findById.mockResolvedValue(row({ ciRerun: false }));
    repo.lockById.mockResolvedValue(row({ ciRerun: false, name: 'other' }));

    const error = await configure(true).catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ status: 409, prefix: 'fleet.ciRerun' });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('B8: disabling never needs a probe, even when the row was enabled meanwhile', async () => {
    // The read saw the switch off; by the time the callback locks it, the row is on. Disabling writes
    // without a probe: it only ever takes away.
    repo.findById.mockResolvedValue(row({ ciRerun: false }));
    repo.lockById.mockResolvedValue(row({ ciRerun: true, ciRerunEnabledAt: new Date(1_000) }));

    await expect(configure(false)).resolves.toMatchObject({ id: 'r1', ciRerun: false });

    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
    expect(repo.updateCiRerun).toHaveBeenCalledExactlyOnceWith('r1', { ciRerun: false, ciRerunEnabledAt: null });
  });

  it('404s an unknown repo with the fleet.repos key and writes nothing', async () => {
    repo.findById.mockResolvedValue(null);
    repo.lockById.mockResolvedValue(null);
    await expect(configure(true)).rejects.toBeInstanceOf(NotFoundAppException);
    await expect(configure(true)).rejects.toMatchObject({ prefix: 'fleet.repos' });
    expect(repo.updateCiRerun).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});

/** AC-12: the answer carries `ciRerun`, and a record without the field reads as off. */
describe('FleetRepoDto ciRerun', () => {
  const record = (overrides: Record<string, unknown> = {}) => ({
    id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'repo', defaultBranch: 'main',
    githubInstallationId: null, createdById: 'u0', createdAt: new Date(0), autoReview: false,
    autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000', autoReviewEnabledById: null,
    autoReviewEnabledByType: null, autoReviewEnabledAt: null, ...overrides,
  });

  it('AC-12: answers ciRerun false for a record without the field', () => {
    expect(FleetRepoDto.from(record() as never).ciRerun).toBe(false);
  });

  it('answers the stored switch', () => {
    expect(FleetRepoDto.from(record({ ciRerun: true }) as never).ciRerun).toBe(true);
    expect(FleetRepoDto.from(record({ ciRerun: false }) as never).ciRerun).toBe(false);
  });
});

/**
 * The 422 the route answers carries its text from the API i18n files, in both locales, with the
 * `{reason}` placeholder the exception fills in; and so does the 409 of a switch that moved while
 * the request prepared it.
 */
describe('fleet.ciRerun translation keys', () => {
  type Catalog = Record<string, Record<string, Record<string, string>>>;
  const load = (lang: string): Catalog =>
    JSON.parse(readFileSync(join(__dirname, '..', '..', 'i18n', lang, 'fleet.json'), 'utf8')) as Catalog;

  it.each(['en', 'zh'])('the %s message file carries a 422 text with {reason}', (lang) => {
    const text = load(lang)['ciRerun']?.['422'];
    expect(typeof text).toBe('string');
    expect(text).toContain('{reason}');
  });

  it.each(['en', 'zh'])('the %s message file carries a 409 text for a switch that moved', (lang) => {
    const text = load(lang)['ciRerun']?.['409'];
    expect(typeof text).toBe('string');
    expect(text.length).toBeGreaterThan(0);
  });
});
