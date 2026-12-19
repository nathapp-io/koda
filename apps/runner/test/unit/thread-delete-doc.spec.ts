import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGit } from '../../src/executor/git';
import { ProjectWorktreeSet } from '../../src/thread/project-worktrees';
import { deleteDocTool } from '../../src/thread/tools/delete-doc';
import { writeDocTool } from '../../src/thread/tools/write-doc';
import type { ThreadToolContext } from '../../src/thread/tools/types';
import { git, isolateGit } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

/** A real git worktree with `docs/guide.md` committed. */
async function makeWorktree(): Promise<string> {
  const worktree = await tmp.make('delete-doc');
  await git(worktree, 'init', '-q', '-b', 'main');
  await mkdir(join(worktree, 'docs'), { recursive: true });
  await writeFile(join(worktree, 'docs', 'guide.md'), 'old');
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-q', '-m', 'seed');
  return worktree;
}

function contextFor(worktree: string, overrides: Partial<ThreadToolContext> = {}): ThreadToolContext {
  return {
    worktree,
    skillsRoot: join(worktree, '..', 'skills'),
    skills: [],
    git: createGit(),
    searchTimeoutMs: 10_000,
    nowMs: () => Date.now(),
    feature: 'divide',
    ...overrides,
  };
}

const gone = (path: string) => expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });

describe('delete_doc (#693)', () => {
  test('deletes an allowlisted untracked feature doc and reports it like a 0-byte write', async () => {
    const worktree = await makeWorktree();
    const calls: [string, number, string | undefined][] = [];
    const ctx = contextFor(worktree, { onDocWritten: (path, bytes, repoId) => calls.push([path, bytes, repoId]) });
    await writeDocTool(ctx).run({ path: '.nax/features/divide/SPEC-divide.md', content: '# wrong name' });

    const result = await deleteDocTool(ctx).run({ path: '.nax/features/divide/SPEC-divide.md' });

    expect(result).toEqual({ content: 'deleted .nax/features/divide/SPEC-divide.md' });
    await gone(join(worktree, '.nax/features/divide/SPEC-divide.md'));
    expect(calls).toEqual([
      ['.nax/features/divide/SPEC-divide.md', 12, undefined],
      ['.nax/features/divide/SPEC-divide.md', 0, undefined],
    ]);
  });

  test('deletes a tracked allowlisted doc, leaving a removal for Publish', async () => {
    const worktree = await makeWorktree();
    expect((await deleteDocTool(contextFor(worktree)).run({ path: 'docs/guide.md' })).isError).toBeUndefined();
    expect(await git(worktree, 'status', '--porcelain')).toBe('D docs/guide.md');
  });

  test('refuses a path outside the allowlist and deletes nothing', async () => {
    const worktree = await makeWorktree();
    await writeFile(join(worktree, 'README.md'), 'keep');
    const calls: string[] = [];
    const result = await deleteDocTool(contextFor(worktree, { onDocWritten: (path) => calls.push(path) }))
      .run({ path: 'README.md' });
    expect(result).toEqual({ content: 'path not allowed: README.md', isError: true });
    expect(await readFile(join(worktree, 'README.md'), 'utf8')).toBe('keep');
    expect(calls).toEqual([]);
  });

  test('refuses another feature\'s directory', async () => {
    const worktree = await makeWorktree();
    const result = await deleteDocTool(contextFor(worktree)).run({ path: '.nax/features/other/spec.md' });
    expect(result).toEqual({ content: 'path not allowed: .nax/features/other/spec.md', isError: true });
  });

  test('a missing file is an isError result naming it', async () => {
    const worktree = await makeWorktree();
    const result = await deleteDocTool(contextFor(worktree)).run({ path: 'docs/missing.md' });
    expect(result).toEqual({ content: 'no such file: docs/missing.md', isError: true });
  });

  test('a directory at the path is refused and kept', async () => {
    const worktree = await makeWorktree();
    await mkdir(join(worktree, 'docs', 'folder.md'), { recursive: true });
    const result = await deleteDocTool(contextFor(worktree)).run({ path: 'docs/folder.md' });
    expect(result).toEqual({ content: 'not a regular file', isError: true });
    expect((await stat(join(worktree, 'docs', 'folder.md'))).isDirectory()).toBe(true);
  });

  test('a symlink on the path is refused and its target kept', async () => {
    const worktree = await makeWorktree();
    const outside = await tmp.make('delete-doc-outside');
    await writeFile(join(outside, 'secret.md'), 'keep');
    await symlink(outside, join(worktree, 'docs', 'linked'));
    const result = await deleteDocTool(contextFor(worktree)).run({ path: 'docs/linked/secret.md' });
    expect(result).toEqual({ content: 'refused symlink: docs/linked', isError: true });
    expect(await readFile(join(outside, 'secret.md'), 'utf8')).toBe('keep');
  });

  test('a cancelled turn deletes nothing', async () => {
    const worktree = await makeWorktree();
    const turn = new AbortController();
    turn.abort();
    const result = await deleteDocTool(contextFor(worktree))
      .run({ path: 'docs/guide.md' }, { sessionId: 's', toolCallId: 'c', signal: turn.signal });
    expect(result).toEqual({ content: 'delete cancelled', isError: true });
    expect(await readFile(join(worktree, 'docs', 'guide.md'), 'utf8')).toBe('old');
  });

  test('PROJECT: deletes from the named repository\'s worktree under its own feature and reports the repository', async () => {
    const worktree = await makeWorktree();
    await mkdir(join(worktree, '.nax/features/f1'), { recursive: true });
    await writeFile(join(worktree, '.nax/features/f1/notes.md'), 'x');
    const calls: [string, number, string | undefined][] = [];
    const worktrees = new ProjectWorktreeSet([{
      repo: 'acme/app', repoId: 'r1', repoDir: worktree, dir: worktree, feature: 'f1', cloneUrl: 'https://example.invalid/acme/app.git', baseRef: 'main',
    }]);
    const ctx = contextFor(worktree, { worktrees, feature: undefined, onDocWritten: (path, bytes, repoId) => calls.push([path, bytes, repoId]) });
    const tool = deleteDocTool(ctx);

    expect(await tool.run({ path: '.nax/features/f1/notes.md' })).toEqual({ content: 'repo must be a string', isError: true });
    expect(await tool.run({ repo: 'acme/other', path: '.nax/features/f1/notes.md' }))
      .toEqual({ content: 'no worktree for acme/other', isError: true });
    expect(await tool.run({ repo: 'acme/app', path: '.nax/features/f1/notes.md' }))
      .toEqual({ content: 'deleted .nax/features/f1/notes.md' });
    await gone(join(worktree, '.nax/features/f1/notes.md'));
    expect(calls).toEqual([['.nax/features/f1/notes.md', 0, 'r1']]);
    expect((tool.inputSchema as { required: string[] }).required).toEqual(['repo', 'path']);
  });

  test('the descriptions tell the agent how to rename, and write_doc names the spec file (#692)', async () => {
    const worktree = await makeWorktree();
    expect(deleteDocTool(contextFor(worktree)).description).toContain('To rename a doc, write_doc it under the new path, then delete the old one.');
    expect(writeDocTool(contextFor(worktree)).description).toContain('A feature\'s spec must be .nax/features/<feature>/spec.md');
    const project = contextFor(worktree, { worktrees: new ProjectWorktreeSet([]) });
    expect(writeDocTool(project).description).toContain('A feature\'s spec must be .nax/features/<feature>/spec.md');
  });
});
