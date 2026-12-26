import type { FlowRepo } from '../repos/fleet-repos.service';
import {
  CI_CHANGE_CACHE_MAX,
  CI_CHANGE_CACHE_MS,
  CI_CHANGE_FAILED_CACHE_MS,
  CI_CHANGE_READ_BUDGET_MS,
  CI_CHANGE_READ_PARALLEL,
  CiForgeChangeReader,
  type SyncedCopy,
} from './ci-forge-change.reader';
import type { CiDestination, CiTarget } from './ci-target.domain';
import type { GitHubCiSecretsClient } from './github-ci-secrets.client';

const repo = { id: 'repo-1', owner: 'acme', name: 'app', githubInstallationId: 7n } as FlowRepo;
const copy = (id: string, patch: Partial<CiTarget> = {}): SyncedCopy => ({
  repo,
  target: {
    id, kind: 'GITHUB_REPO', environment: '', name: id, forgeUpdatedAt: new Date('2027-01-01T00:00:00Z'), ...patch,
  } as CiTarget,
});

describe('CiForgeChangeReader', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('reads at most 8 copies at once and gives up on the rest after 3 seconds', async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    const github = {
      exists: (target: CiDestination) => {
        asked.push(target.name);
        // The first of them answers; the others never do.
        return target.name === 't0'
          ? Promise.resolve({ exists: true, updatedAt: new Date('2027-01-02T00:00:00Z') })
          : new Promise(() => undefined);
      },
    } as unknown as GitHubCiSecretsClient;
    const copies = Array.from({ length: 20 }, (_, index) => copy(`t${index}`));

    const reading = new CiForgeChangeReader(github).changedOutside(copies);
    await vi.advanceTimersByTimeAsync(0);

    expect(asked).toHaveLength(CI_CHANGE_READ_PARALLEL + 1);
    await vi.advanceTimersByTimeAsync(CI_CHANGE_READ_BUDGET_MS);
    await expect(reading).resolves.toEqual(new Map([['t0', true]]));
    expect(asked).toHaveLength(CI_CHANGE_READ_PARALLEL + 1);
    expect(CI_CHANGE_READ_PARALLEL).toBe(8);
    expect(CI_CHANGE_READ_BUDGET_MS).toBe(3_000);
  });

  const answering = (answer: { exists: boolean; updatedAt: Date | null }) => {
    const exists = vi.fn().mockResolvedValue(answer);
    return { exists, reader: new CiForgeChangeReader({ exists } as unknown as GitHubCiSecretsClient) };
  };
  const unchanged = { exists: true, updatedAt: new Date('2027-01-01T00:00:00Z') };

  it('says a copy GitHub no longer has was changed', async () => {
    const { reader } = answering({ exists: false, updatedAt: null });

    await expect(reader.changedOutside([copy('gone')])).resolves.toEqual(new Map([['gone', true]]));
  });

  it('keeps an answer for a minute', async () => {
    vi.useFakeTimers();
    const { exists, reader } = answering(unchanged);
    await reader.changedOutside([copy('a')]);

    vi.advanceTimersByTime(CI_CHANGE_CACHE_MS - 1);
    await expect(reader.changedOutside([copy('a')])).resolves.toEqual(new Map([['a', false]]));
    expect(exists).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await reader.changedOutside([copy('a')]);

    expect(exists).toHaveBeenCalledTimes(2);
    expect(CI_CHANGE_CACHE_MS).toBe(60_000);
  });

  it('asks again about a failed read after 10 seconds, and not before', async () => {
    vi.useFakeTimers();
    const exists = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(unchanged);
    const reader = new CiForgeChangeReader({ exists } as unknown as GitHubCiSecretsClient);
    await reader.changedOutside([copy('a')]);

    vi.advanceTimersByTime(CI_CHANGE_FAILED_CACHE_MS - 1);
    await expect(reader.changedOutside([copy('a')])).resolves.toEqual(new Map());
    expect(exists).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);

    await expect(reader.changedOutside([copy('a')])).resolves.toEqual(new Map([['a', false]]));
    expect(exists).toHaveBeenCalledTimes(2);
    expect(CI_CHANGE_FAILED_CACHE_MS).toBe(10_000);
  });

  it('reads again once the copy was written again, or its revision raised', async () => {
    const { exists, reader } = answering(unchanged);
    await reader.changedOutside([copy('a')]);

    await reader.changedOutside([copy('a', { syncedAt: new Date() })]);
    expect(exists).toHaveBeenCalledTimes(2);
    await reader.changedOutside([copy('a', { revision: 2 })]);

    expect(exists).toHaveBeenCalledTimes(3);
  });

  it('keeps answers for a bounded number of copies, dropping the oldest', async () => {
    const { exists, reader } = answering(unchanged);
    const copies = Array.from({ length: CI_CHANGE_CACHE_MAX + 1 }, (_, index) => copy(`t${index}`));
    for (const one of copies) await reader.changedOutside([one]);
    exists.mockClear();

    await reader.changedOutside([copies[CI_CHANGE_CACHE_MAX]]);
    expect(exists).not.toHaveBeenCalled();
    await reader.changedOutside([copies[0]]);

    expect(exists).toHaveBeenCalledTimes(1);
  });

  it('asks nothing for a GitLab copy or one with no time of change', async () => {
    const exists = vi.fn();
    const reader = new CiForgeChangeReader({ exists } as unknown as GitHubCiSecretsClient);

    const changed = await reader.changedOutside([
      copy('gitlab', { kind: 'GITLAB_PROJECT' }), copy('untimed', { forgeUpdatedAt: null }),
    ]);

    expect(changed.size).toBe(0);
    expect(exists).not.toHaveBeenCalled();
  });
});
