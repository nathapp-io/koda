import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { ProjectWorktreeSet } from '../project-worktrees';
import { buildProjectCodeTools, WORKTREE_READ_MAX_BYTES } from './code-tools';
import { SEARCH_MAX_BYTES } from '../tools/grep-output';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

async function reader(content: string, prepare?: (dir: string) => Promise<void> | void) {
  const dir = await tmp.make('worktree-read');
  if (prepare === undefined) await writeFile(`${dir}/large.txt`, content);
  else await prepare(dir);
  const tools = buildProjectCodeTools({
    pins: [], unavailable: [], git: { ok: async () => '', run: async () => ({ code: 0, stdout: '', stderr: '' }) },
    searchTimeoutMs: 30_000, nowMs: Date.now,
    worktrees: new ProjectWorktreeSet([{ repo: 'o/r', repoId: 'r', dir, repoDir: dir, feature: 'f', cloneUrl: '', baseRef: 'main' }]),
  });
  const tool = tools.find(t => t.name === 'read_file');
  if (!tool) throw new Error('missing read_file tool');
  return (startLine = 1, endLine?: number) => tool.run({ repo: 'o/r', path: 'large.txt', startLine, endLine },
    { sessionId: 's', toolCallId: 't', signal: new AbortController().signal });
}

describe('bounded worktree reads', () => {
  test('discards oversized selected records, counts lines and reports truncation', async () => {
    const read = await reader(`first\n${'界'.repeat(1_000_000)}\nlast`);
    expect(await read()).toEqual({ content: 'o/r:large.txt@worktree lines 1-3 of 3\nfirst\n[truncated]' });
  });

  test('a giant skipped line never grows the scanned record buffer and keeps the exact window', async () => {
    const read = await reader(`${'x'.repeat(2_000_000)}\nselected\nlast\n`);
    const original = String.prototype.indexOf;
    let largestScan = 0;
    const scan = spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, search: string, position?: number) {
      if (search === '\n') largestScan = Math.max(largestScan, this.length);
      return original.call(this, search, position);
    });
    let result;
    try { result = await read(2, 2); } finally { scan.mockRestore(); }
    expect(result).toEqual({ content: 'o/r:large.txt@worktree lines 2-2 of 3\nselected' });
    expect(largestScan).toBeLessThanOrEqual(SEARCH_MAX_BYTES + 65_536);
  });

  test('an oversized unterminated selected line is counted once', async () => {
    const read = await reader('x'.repeat(1_000_000));
    expect(await read()).toEqual({ content: 'o/r:large.txt@worktree lines 1-1 of 1\n[truncated]' });
  });

  test('R-L6: a FIFO standing at the path is refused without blocking', async () => {
    const read = await reader('', (dir) => { execFileSync('mkfifo', [`${dir}/large.txt`]); });
    expect(await read()).toMatchObject({ isError: true, content: expect.stringContaining('not a file') });
  });

  test('R-L6: a file past the byte cap is read no further and the answer is marked truncated', async () => {
    const line = `${'x'.repeat(99)}\n`;
    const lineCount = Math.ceil((WORKTREE_READ_MAX_BYTES * 1.2) / line.length);
    const read = await reader(line.repeat(lineCount));
    const result = await read();
    const content = (result as { content: string }).content;
    const header = /lines 1-\d+ of (\d+)/.exec(content);
    expect(header).not.toBeNull();
    expect(Number(header?.[1])).toBeLessThanOrEqual(Math.ceil(WORKTREE_READ_MAX_BYTES / line.length) + 1);
    expect(Number(header?.[1])).toBeLessThan(lineCount);
    expect(content.endsWith('[truncated]')).toBe(true);
  });
});
