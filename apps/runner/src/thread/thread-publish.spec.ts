import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import type { Git, GitResult } from '../executor/git';
import { publishThreadDocs } from './thread-publish';
import { publishedLineFits, worstCaseThreadPr } from './thread-published-line';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());
const ok = (stdout = ''): GitResult => ({ code: 0, stdout, stderr: '' });

describe('publishThreadDocs PR reservation (US-009)', () => {
  test('AC-10 refuses before commit when paths only fit without the worst-case PR', async () => {
    const worktree = await tmp.make('publish-reserve-pr');
    await mkdir(join(worktree, '.git'));
    const paths = Array.from({ length: 200 }, (_, index) => `${String(index).padStart(3, '0')}/${'p'.repeat(300)}`);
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
