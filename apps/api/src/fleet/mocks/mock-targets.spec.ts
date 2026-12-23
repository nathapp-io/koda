import { mocksForWorktree } from './mock-targets';

/** Which of a thread's mocks a publish writes into one worktree. */
describe('mocksForWorktree', () => {
  const mock = (slug: string, ...targetRepoIds: string[]) => ({ slug, targetRepoIds });
  const worktree = (repoId: string, latestSpecUiImpact: string | null = null) => ({ repoId, latestSpecUiImpact });
  const slugs = (mocks: ReturnType<typeof mock>[], repoId: string, live: ReturnType<typeof worktree>[]) =>
    mocksForWorktree(mocks, { repoId }, live).map((each) => each.slug);

  it('gives the only worktree every mock, whatever its spec declares', () => {
    for (const impact of [null, 'none', 'changes']) {
      expect(slugs([mock('a'), mock('b', 'r1')], 'r1', [worktree('r1', impact)])).toEqual(['a', 'b']);
    }
  });

  it('gives every worktree an undeclared mock while no spec says the UI changes', () => {
    const live = [worktree('r1'), worktree('r2', 'none')];

    expect(slugs([mock('a')], 'r1', live)).toEqual(['a']);
    expect(slugs([mock('a')], 'r2', live)).toEqual(['a']);
  });

  it('gives an undeclared mock only to the worktrees whose spec says the UI changes', () => {
    const live = [worktree('r1', 'changes'), worktree('r2'), worktree('r3', 'changes')];

    expect(slugs([mock('a')], 'r1', live)).toEqual(['a']);
    expect(slugs([mock('a')], 'r2', live)).toEqual([]);
    expect(slugs([mock('a')], 'r3', live)).toEqual(['a']);
  });

  it('gives a mock with a list to the worktrees it names, over the default', () => {
    const live = [worktree('r1', 'changes'), worktree('r2')];

    expect(slugs([mock('a', 'r2'), mock('b')], 'r1', live)).toEqual(['b']);
    expect(slugs([mock('a', 'r2'), mock('b')], 'r2', live)).toEqual(['a']);
  });

  it('applies the default when every named repository has no live worktree', () => {
    const live = [worktree('r1', 'changes'), worktree('r2')];

    expect(slugs([mock('a', 'gone')], 'r1', live)).toEqual(['a']);
    expect(slugs([mock('a', 'gone')], 'r2', live)).toEqual([]);
  });

  it('keeps to the live repository of a list that also names a removed one', () => {
    const live = [worktree('r1', 'changes'), worktree('r2')];

    expect(slugs([mock('a', 'gone', 'r2')], 'r1', live)).toEqual([]);
    expect(slugs([mock('a', 'gone', 'r2')], 'r2', live)).toEqual(['a']);
  });

  it('gives a repository without a live worktree nothing', () => {
    expect(slugs([mock('a'), mock('b', 'gone')], 'gone', [worktree('r1')])).toEqual([]);
  });
});
