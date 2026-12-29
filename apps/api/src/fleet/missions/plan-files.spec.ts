import { describe, expect, it, vi } from 'vitest';
import { MissionPlanReader } from './mission-plan.reader';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { ForgeTreeEntry } from '../git-broker/forge-tree';
import { selectPlanFiles } from './plan-files';

const blob = (path: string): ForgeTreeEntry => ({ path, type: 'blob', sha: 'sha', size: 1 });
const tree = (path: string): ForgeTreeEntry => ({ path, type: 'tree', sha: 'sha', size: null });

describe('selectPlanFiles', () => {
  it('AC-1: selects markdown blobs in localeCompare order', () => {
    expect(selectPlanFiles(['docs/b.md', 'README.MD', 'src/a.ts', 'a/plan.md'].map(blob)).files)
      .toEqual(['a/plan.md', 'docs/b.md', 'README.MD'].sort((a, b) => a.localeCompare(b)));
  });
  it('AC-2: excludes tree entries', () => { expect(selectPlanFiles([tree('docs/x.md')]).files).toEqual([]); });
  it('AC-3: excludes mission ledger paths', () => { expect(selectPlanFiles([blob('docs/mission/demo/ledger.md')]).files).toEqual([]); });
  it('AC-4: enforces 512 characters', () => {
    expect(selectPlanFiles([blob(`${'x'.repeat(509)}.md`), blob(`${'x'.repeat(510)}.md`)]).files).toEqual([`${'x'.repeat(509)}.md`]);
  });
  it('AC-5: excludes backslashes and control characters', () => {
    expect(selectPlanFiles([blob('a\\b.md'), blob('a\nb.md'), blob('a\tb.md'), blob('a\u0085b.md')]).files).toEqual([]);
  });
  it('AC-6: caps at 1000 and reports truncation only when capped', () => {
    const entries = Array.from({ length: 1001 }, (_, i) => blob(`p/${String(i).padStart(4, '0')}.md`));
    const sortedPaths = entries.map(({ path }) => path).sort((left, right) => left.localeCompare(right));
    expect(selectPlanFiles(entries).files).toEqual(sortedPaths.slice(0, 1000));
    expect(selectPlanFiles(entries).truncated).toBe(true);
    const uncapped = selectPlanFiles(entries.slice(0, 1000));
    expect(uncapped.files).toEqual(sortedPaths.slice(0, 1000));
    expect(uncapped.truncated).toBe(false);
  });
});

describe('MissionPlanReader.list', () => {
  const repo = { owner: 'acme', name: 'app', githubInstallationId: 1n, defaultBranch: 'main' };
  const setup = () => {
    const github = { mintReadOnlyToken: vi.fn(async () => ({ token: 'read', expiresAt: new Date() })), getTree: vi.fn(async () => ({ entries: [blob('docs/PLAN.md')], truncated: false })) };
    return { reader: new MissionPlanReader(github as never), github };
  };
  it('AC-12: maps missing installation to repoNotConnected', async () => {
    const { reader, github } = setup();
    github.mintReadOnlyToken.mockRejectedValue(new RepoCheckException('app_not_installed'));
    await expect(reader.list(repo)).rejects.toMatchObject({ message: expect.stringContaining('fleet.missions.repoNotConnected') });
  });
  it('AC-13: maps unreachable forge to planUnreadable', async () => {
    const { reader, github } = setup();
    github.getTree.mockRejectedValue(new RepoCheckException('provider_unreachable'));
    await expect(reader.list(repo)).rejects.toMatchObject({ status: 503, message: expect.stringContaining('fleet.missions.planUnreadable') });
  });
});
