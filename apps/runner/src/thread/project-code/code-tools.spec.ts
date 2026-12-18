import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { ProjectWorktreeSet } from '../project-worktrees';
import { buildProjectCodeTools } from './code-tools';
import { SEARCH_MAX_BYTES } from '../tools/grep-output';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

async function reader(content: string) {
  const dir = await tmp.make('worktree-read');
  await writeFile(`${dir}/large.txt`, content);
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
});
