import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import type { Git, GitResult } from '../executor/git';
import { publishThreadDocs } from './thread-publish';
import { publishedLineFits, worstCaseThreadPr } from './thread-published-line';
import { THREAD_PR_LIMITS } from '@nathapp/fleet-protocol';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());
const ok = (stdout = ''): GitResult => ({ code: 0, stdout, stderr: '' });

describe('publishThreadDocs PR reservation (US-009)', () => {
  test('PROJECT publication reserves repoId before moving the feature ref', async () => {
    const worktree = await realpath(await tmp.make('publish-reserve-repo'));
    await mkdir(join(worktree, '.git'));
    const repoId = 'r'.repeat(36);
    const ignored = Array.from({ length: 200 }, (_, i) => `missing/${i}`);
    const line = () => ({ type: 'published', at: '9999-12-31T23:59:59.999Z', sha: 'f'.repeat(64), paths: [], ignored, specPresent: false });
    let remaining = 65_536 - Buffer.byteLength(`${JSON.stringify(line())}\n`);
    for (let i = 0; remaining > 0; i++) {
      const extra = Math.min(512 - ignored[i].length, remaining);
      ignored[i] += 'x'.repeat(extra);
      remaining -= extra;
    }
    expect(publishedLineFits([], ignored)).toBe(true);
    let moved = false;
    const git: Git = {
      ok: async args => {
        if (args[1] === '--show-toplevel') return worktree;
        if (args[0] === 'status') return ignored.map(path => `?? ${path}\0`).join('');
        return 'a'.repeat(64);
      },
      run: async args => {
        if (args[0] === 'show-ref') return { code: 1, stdout: '', stderr: '' };
        if (args[0] === 'update-ref') moved = true;
        return ok();
      },
    };
    const result = await publishThreadDocs({
      git, mutex: { acquire: async () => () => {}, isLocked: () => false }, repoKey: 'repo', worktree,
      feature: 'feat', threadId: 'thread', title: 'title', identity: { name: 'Test', email: 'test@example.com' },
      mode: 'full', repoId,
    });
    expect(result).toMatchObject({ ok: false, reason: 'git_error' });
    expect(moved).toBe(false);
  });
  test('AC-10 reservation covers control characters in a maximum-length PR error detail', () => {
    const reservation = worstCaseThreadPr();
    const controls = { error: 'pr_failed' as const, detail: '\u0000'.repeat(THREAD_PR_LIMITS.maxDetailChars) };
    expect(Buffer.byteLength(JSON.stringify(reservation), 'utf8')).toBeGreaterThanOrEqual(Buffer.byteLength(JSON.stringify(controls), 'utf8'));
    let edgePaths: string[] | null = null;
    for (let size = 4; size <= 512; size += 1) {
      const paths = Array.from({ length: 200 }, (_, index) => `${String(index).padStart(3, '0')}/${'p'.repeat(size - 4)}`);
      if (!publishedLineFits([], paths, reservation)) break;
      edgePaths = paths;
    }
    if (edgePaths === null) throw new Error('No path set fits the reserved published line');
    expect(reservation).toEqual(controls);
    expect(publishedLineFits([], edgePaths, reservation)).toBe(true);
    expect(publishedLineFits([], edgePaths, controls)).toBe(true);
  });

  test('AC-10 refuses before commit when paths only fit without the worst-case PR', async () => {
    const worktree = await tmp.make('publish-reserve-pr');
    await mkdir(join(worktree, '.git'));
    let paths: string[] = [];
    for (let size = 4; size <= 512; size += 1) {
      const candidate = Array.from({ length: 200 }, (_, index) => `${String(index).padStart(3, '0')}/${'p'.repeat(size - 4)}`);
      if (!publishedLineFits([], candidate)) break;
      paths = candidate;
    }
    expect(publishedLineFits([], paths)).toBe(true);
    expect(publishedLineFits([], paths, worstCaseThreadPr())).toBe(false);
    let commitCalled = false;
    const git: Git = {
      ok: async (args) => {
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${worktree}\n`;
        if (args[0] === 'status') return paths.map((path) => `?? ${path}`).join('\0') + '\0';
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'a'.repeat(40);
        throw new Error(`unexpected git.ok: ${args.join(' ')}`);
      },
      run: async (args) => {
        if (args[0] === 'show-ref') return { code: 1, stdout: '', stderr: '' };
        if (args[0] === 'commit') commitCalled = true;
        return ok();
      },
    };
    const result = await publishThreadDocs({
      git, mutex: { acquire: async () => () => {}, isLocked: () => false }, repoKey: 'repo', worktree,
      feature: 'feat', threadId: 'thread-1', title: 'title', identity: { name: 'Test', email: 'test@example.com' },
      mode: 'full', reservePr: true,
    });
    expect(result).toMatchObject({ ok: false });
    expect(commitCalled).toBe(false);
  });
});
