import { describe, expect, test } from 'bun:test';
import type { Git } from '../../src/executor/git';
import { threadProjectDir, threadProjectWorktreeDir, threadScratchDir } from '../../src/thread/thread-paths';
import { buildProjectThreadTools } from '../../src/thread/tools';

describe('PROJECT thread kit (US-006)', () => {
  test('US-006 AC-6: threadScratchDir sits under the thread directory', () => {
    expect(threadScratchDir('/home/r', 't1')).toBe('/home/r/threads/t1/scratch');
  });

  test('US-006 AC-6: threadScratchDir refuses an unsafe thread id', () => {
    expect(() => threadScratchDir('/home/r', '../x')).toThrow();
  });

  test('US-006 AC-7: buildProjectThreadTools returns only the two skill tools', () => {
    const tools = buildProjectThreadTools({
      worktree: '/home/r/threads/t1/scratch', skillsRoot: '/home/r/skills', skills: [],
      git: {} as Git, searchTimeoutMs: 1_000, nowMs: () => 0,
    });
    expect(tools.map((tool) => tool.name)).toEqual(['load_skill', 'read_skill_file']);
  });
});

describe('PROJECT thread paths (US-011)', () => {
  test('US-011 AC-3: threadProjectDir is the thread project directory, not the scratch one', () => {
    expect(threadProjectDir('/home/r', 't1')).toBe('/home/r/threads/t1/project');
    expect(threadScratchDir('/home/r', 't1')).toBe('/home/r/threads/t1/scratch');
  });

  test('US-011 AC-4: threadProjectWorktreeDir nests the worktree under project/worktrees', () => {
    expect(threadProjectWorktreeDir('/home/r', 't1', 'acme', 'app')).toBe('/home/r/threads/t1/project/worktrees/acme/app');
  });

  test('US-011 AC-12: threadProjectWorktreeDir refuses an owner that climbs out of the project directory', () => {
    expect(() => threadProjectWorktreeDir('/home/r', 't1', '..', 'app')).toThrow();
    expect(() => threadProjectWorktreeDir('/home/r', 't1', 'acme', '..')).toThrow();
    expect(() => threadProjectWorktreeDir('/home/r', 't1', 'acme', 'a/b')).toThrow();
  });
});
