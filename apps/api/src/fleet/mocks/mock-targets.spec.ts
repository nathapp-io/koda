import { mocksForWorktree } from './mock-targets';

/** Which of a thread's mocks a publish writes into one worktree. */
describe('mocksForWorktree', () => {
  const mock = (slug: string, ...targetRepoIds: string[]) => ({ slug, targetRepoIds });
  const worktree = (repoId: string, latestSpecUiImpact: string | null = null) => ({ repoId, latestSpecUiImpact, removedAt: null as Date | null });
  /** A worktree the thread no longer has open; its row and what its spec declared stay. */
  const removed = (repoId: string, latestSpecUiImpact: string | null = null) => ({ ...worktree(repoId, latestSpecUiImpact), removedAt: new Date(0) });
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

  it('applies the default when every named repository has no worktree at all', () => {
    const live = [worktree('r1', 'changes'), worktree('r2')];

    expect(slugs([mock('a', 'gone')], 'r1', live)).toEqual(['a']);
    expect(slugs([mock('a', 'gone')], 'r2', live)).toEqual([]);
  });

  it('keeps to the live repository of a list that also names an unknown one', () => {
    const live = [worktree('r1', 'changes'), worktree('r2')];

    expect(slugs([mock('a', 'gone', 'r2')], 'r1', live)).toEqual([]);
    expect(slugs([mock('a', 'gone', 'r2')], 'r2', live)).toEqual(['a']);
  });

  it('gives a repository without a live worktree nothing', () => {
    expect(slugs([mock('a'), mock('b', 'gone')], 'gone', [worktree('r1')])).toEqual([]);
  });

  describe('a removed worktree keeps its say', () => {
    it('does not hand an undeclared mock to the others when the only worktree whose spec changes UI is removed', () => {
      for (const impact of [null, 'none']) {
        const worktrees = [removed('r1', 'changes'), worktree('r2', impact)];

        expect(slugs([mock('a')], 'r2', worktrees)).toEqual([]);
        expect(slugs([mock('a')], 'r1', worktrees)).toEqual([]);
      }
    });

    it('still gives it to a live worktree whose spec also says the UI changes', () => {
      const worktrees = [removed('r1', 'changes'), worktree('r2', 'changes'), worktree('r3')];

      expect(slugs([mock('a')], 'r2', worktrees)).toEqual(['a']);
      expect(slugs([mock('a')], 'r3', worktrees)).toEqual([]);
    });

    it('still falls back to every live worktree when no worktree, live or removed, says the UI changes', () => {
      const worktrees = [removed('r1', 'none'), worktree('r2'), worktree('r3', 'none')];

      expect(slugs([mock('a')], 'r2', worktrees)).toEqual(['a']);
      expect(slugs([mock('a')], 'r3', worktrees)).toEqual(['a']);
    });

    it('does not apply the default to a mock aimed only at a removed worktree', () => {
      const worktrees = [removed('r1'), worktree('r2', 'changes')];

      expect(slugs([mock('a', 'r1')], 'r2', worktrees)).toEqual([]);
    });

    it('keeps a mock aimed at a removed and a live worktree on the live one', () => {
      const worktrees = [removed('r1'), worktree('r2'), worktree('r3', 'changes')];

      expect(slugs([mock('a', 'r1', 'r2')], 'r2', worktrees)).toEqual(['a']);
      expect(slugs([mock('a', 'r1', 'r2')], 'r3', worktrees)).toEqual([]);
    });
  });
});
