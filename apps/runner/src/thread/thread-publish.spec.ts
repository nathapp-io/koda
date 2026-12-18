import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import type { Git, GitResult } from '../executor/git';
import { ThreadEventWriter } from './thread-event-writer';
import { publishThreadDocs } from './thread-publish';
import { THREAD_SPEC_MAX_BYTES } from './thread-spec-upload';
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
    const line = () => ({ type: 'published', at: '9999-12-31T23:59:59.999Z', sha: 'f'.repeat(64), paths: [], ignored, specPresent: true, specSha256: 'f'.repeat(64) });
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

describe('publishThreadDocs committed spec hash (US-004)', () => {
  const head = 'a'.repeat(40);
  const committed = 'b'.repeat(40);
  const specPath = 'docs/spec.md';

  /** A publish of one doc over a fake git whose `cat-file` and `show` the test answers, written to a real stream. */
  async function publishAndWrite(options: { specPresent: boolean; show: GitResult | 'throw'; showBytes?: Uint8Array }) {
    const worktree = await realpath(await tmp.make('publish-spec-hash'));
    await mkdir(join(worktree, '.git'));
    let commitDone = false;
    const git: Git = {
      ok: async (args) => {
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${worktree}\n`;
        if (args[0] === 'status') return `?? ${specPath}\0`;
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return commitDone ? `${committed}\n` : `${head}\n`;
        if (args.includes('commit')) { commitDone = true; return ''; }
        if (args[0] === 'add') return '';
        throw new Error(`unexpected git.ok: ${args.join(' ')}`);
      },
      run: async (args, gitOptions) => {
        if (args[0] === 'show-ref') return { code: 1, stdout: '', stderr: '' };
        if (args[0] === 'update-ref') return ok();
        if (args[0] === 'show' && options.showBytes !== undefined && gitOptions.onStdout !== undefined) {
          const stopped = !(await gitOptions.onStdout(options.showBytes, new AbortController().signal));
          return { code: 0, stdout: '', stderr: '', ...(stopped ? { stdoutStopped: true } : {}) };
        }
        if (args[0] === 'cat-file') return options.specPresent ? ok() : { code: 1, stdout: '', stderr: '' };
        if (args[0] === 'show') {
          if (options.show === 'throw') throw new Error('git show failed');
          return options.show;
        }
        throw new Error(`unexpected git.run: ${args.join(' ')}`);
      },
    };
    const result = await publishThreadDocs({
      git, mutex: { acquire: async () => () => {}, isLocked: () => false }, repoKey: 'repo', worktree,
      feature: 'feat', threadId: 'thread-1', title: 'title', identity: { name: 'Test', email: 'test@example.com' },
      mode: 'full',
    });
    if (!result.ok) throw new Error(`publish failed: ${result.reason} ${result.detail ?? ''}`);
    const writerPath = join(await tmp.make('publish-spec-line'), 'stream.jsonl');
    const writer = new ThreadEventWriter({
      filePath: writerPath, jobId: 'job-1', leaseEpoch: 1, logs: { wake: () => undefined },
      now: () => new Date('2026-01-02T03:04:05.000Z'), sleep: async () => undefined,
    });
    expect(writer.published(result)).toBe('published');
    const line = JSON.parse((await readFile(writerPath, 'utf8')).trim()) as Record<string, unknown>;
    return { result, line };
  }

  test('AC-11: a published committed spec writes the SHA-256 of the committed file', async () => {
    const { result, line } = await publishAndWrite({ specPresent: true, show: { code: 0, stdout: 'abc', stderr: '' } });
    const sha256 = createHash('sha256').update('abc', 'utf8').digest('hex');
    expect(result).toMatchObject({ ok: true, specPresent: true, specSha256: sha256 });
    expect(line).toMatchObject({ type: 'published', specPresent: true, specSha256: sha256 });
  });

  test('AC-12: a publish with no committed spec writes a line without specSha256', async () => {
    const { result, line } = await publishAndWrite({ specPresent: false, show: { code: 0, stdout: 'abc', stderr: '' } });
    expect(result).toMatchObject({ ok: true, specPresent: false });
    expect('specSha256' in result).toBe(false);
    expect(line).toMatchObject({ type: 'published', specPresent: false });
    expect('specSha256' in line).toBe(false);
    // The omission is the missing spec's, not the seam's: the same fixture with a committed spec does hash it.
    const committedSpec = await publishAndWrite({ specPresent: true, show: { code: 0, stdout: 'abc', stderr: '' } });
    expect(committedSpec.line.specSha256).toBe(createHash('sha256').update('abc', 'utf8').digest('hex'));
  });

  test('AC-16: a failing git show of the committed spec still publishes, without specSha256', async () => {
    for (const show of [{ code: 128, stdout: '', stderr: 'fatal' }, 'throw' as const]) {
      const { result, line } = await publishAndWrite({ specPresent: true, show });
      expect(result).toMatchObject({ ok: true, specPresent: true });
      expect('specSha256' in result).toBe(false);
      expect(line).toMatchObject({ type: 'published', specPresent: true });
      expect('specSha256' in line).toBe(false);
    }
    // A `git show` that answers is hashed: the omission above is the failure's, not the seam's.
    const hashed = await publishAndWrite({ specPresent: true, show: { code: 0, stdout: 'abc', stderr: '' } });
    expect(hashed.line.specSha256).toBe(createHash('sha256').update('abc', 'utf8').digest('hex'));
  });

  test('R-L2: a committed spec with a BOM hashes the same text the uploader sends', async () => {
    const bytes = Buffer.from('\uFEFFdraft', 'utf8');
    const { result } = await publishAndWrite({ specPresent: true, show: { code: 0, stdout: 'draft', stderr: '' }, showBytes: bytes });
    expect(result).toMatchObject({ specSha256: createHash('sha256').update(bytes).digest('hex') });
  });

  test('R-L2: a committed spec past the upload cap is not buffered and carries no hash', async () => {
    const huge = Buffer.alloc(THREAD_SPEC_MAX_BYTES + 1, 0x61);
    const { result } = await publishAndWrite({ specPresent: true, show: { code: 0, stdout: '', stderr: '' }, showBytes: huge });
    expect('specSha256' in result).toBe(false);
  });
});
