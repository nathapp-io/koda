import { describe, expect, test } from 'bun:test';
import { GitError, type Git, type GitOptions, type GitResult } from '../../src/executor/git';
import { readRepoMcp } from '../../src/thread/mcp/repo-mcp';

const repoDir = '/repo';
const sha = 'base-sha';
const commandServer = { command: 'npx', args: ['graph-mcp'], env: {}, stages: ['*'], timeoutMs: 1000, enabled: true };
const httpServer = { url: 'https://docs.example', args: [], env: {}, stages: ['*'], timeoutMs: 1000, enabled: true };
const pinnedLock = { version: 2, servers: { graph: { search: '0123456789abcdef' } } } as const;

type Fake = Git & { calls: string[][]; files: Map<string, string>; refs: Map<string, string>; operationalFailure: boolean };
function fakeGit(): Fake {
  const git: Fake = {
    calls: [], files: new Map(), refs: new Map([['refs/remotes/origin/main', sha]]), operationalFailure: false,
    async run(args: readonly string[], _options: GitOptions): Promise<GitResult> {
      this.calls.push([...args]);
      return { code: 0, stdout: '', stderr: '' };
    },
    async ok(args: readonly string[], _options: GitOptions): Promise<string> {
      this.calls.push([...args]);
      if (args[0] === 'rev-parse') {
        const ref = args.at(-1) ?? '';
        const resolved = this.refs.get(ref);
        if (resolved) return `${resolved}\n`;
        throw new GitError(args, { code: 128, stdout: '', stderr: 'unknown revision' });
      }
      if (args[0] === 'show') {
        if (this.operationalFailure) throw Object.assign(new Error('git unavailable'), { code: 'ENOENT' });
        const value = this.files.get(args[1] ?? '');
        if (value !== undefined) return value;
        throw new GitError(args, { code: 128, stdout: '', stderr: 'path does not exist' });
      }
      return '';
    },
  };
  return git;
}
function setup(config: unknown, lock?: unknown): Fake {
  const git = fakeGit();
  git.files.set(`${sha}:.nax/config.json`, JSON.stringify(config));
  if (lock !== undefined) git.files.set(`${sha}:.nax/mcp-lock.json`, JSON.stringify(lock));
  return git;
}
const input = (git: Git, baseRef = 'main') => ({ git, repoDir, baseRef });

describe('readRepoMcp', () => {
  test('AC-1: reads MCP servers and lock', async () => {
    const git = setup({ mcp: { servers: { graph: commandServer } } }, pinnedLock);
    const result = await readRepoMcp(input(git));
    expect(result.servers).toHaveProperty('graph');
    expect(result.lock).toEqual(pinnedLock);
  });

  test('names an old lock version, keeps HTTP servers and leaves command servers unstarted', async () => {
    const servers = { graph: commandServer, docs: httpServer };
    const result = await readRepoMcp(input(setup({ mcp: { servers } }, { version: 1, servers: { graph: { search: '0123456789abcdef' } } })));
    expect(result.warnings).toEqual([
      "MCP: the repository's .nax/mcp-lock.json is version 1, and this runner reads version 2, so its tools are withheld; refresh it with nax mcp lock",
    ]);
    expect(result.lock).toBeUndefined();
    expect(result.unlocked).toEqual(['graph']);
    expect(Object.keys(result.servers)).toEqual(['docs']);
  });

  test.each([{ servers: {} }, [], 'text', { version: 2 }].map((lock) => [lock]))('gives no version warning for the malformed lock %j', async (lock) => {
    const result = await readRepoMcp(input(setup({ mcp: { servers: { docs: httpServer } } }, lock)));
    expect(result.warnings).toEqual([]);
  });

  test('AC-2: reads config and lock at the origin base commit sha', async () => {
    const git = setup({ mcp: { servers: { graph: httpServer } } }, pinnedLock);
    await readRepoMcp(input(git));
    expect(git.calls.filter((args) => args[0] === 'show').map((args) => args[1])).toEqual([
      `${sha}:.nax/config.json`, `${sha}:.nax/mcp-lock.json`,
    ]);
  });

  test('AC-3: never asks for the feature branch ref', async () => {
    const git = setup({ mcp: { servers: {} } });
    await readRepoMcp(input(git));
    expect(git.calls.flat().some((arg) => arg.includes('refs/heads/feat/'))).toBe(false);
  });

  test('AC-4: falls back to the base ref commit expression', async () => {
    const git = setup({ mcp: { servers: { docs: httpServer } } });
    git.refs.delete('refs/remotes/origin/main');
    git.refs.set('main^{commit}', sha);
    const result = await readRepoMcp(input(git));
    expect(result.servers).toHaveProperty('docs');
    expect(git.calls.filter((args) => args[0] === 'rev-parse').map((args) => args.at(-1))).toEqual([
      'refs/remotes/origin/main', 'main^{commit}',
    ]);
  });

  test('AC-5: rejects an invalid base ref with the specified warning', async () => {
    const result = await readRepoMcp(input(fakeGit(), 'bad ref'));
    expect(result).toEqual({ servers: {}, lock: undefined, unlocked: [], warnings: ['MCP: base ref bad ref not found'] });
  });

  test('AC-6: treats a missing config file as absent without warning', async () => {
    const git = fakeGit();
    const result = await readRepoMcp(input(git));
    expect(result).toEqual({ servers: {}, lock: undefined, unlocked: [], warnings: [] });
  });

  test('AC-7: ignores a config without an mcp key', async () => {
    const result = await readRepoMcp(input(setup({ feature: {} })));
    expect(result).toEqual({ servers: {}, lock: undefined, unlocked: [], warnings: [] });
  });

  test('AC-8: warns when the repository config is not JSON', async () => {
    const git = fakeGit();
    git.files.set(`${sha}:.nax/config.json`, '{');
    const result = await readRepoMcp(input(git));
    expect(result.servers).toEqual({});
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toStartWith("MCP: the repository's .nax/config.json mcp block is invalid:");
  });

  test('AC-9: warns when an MCP server sets both command and url', async () => {
    const git = setup({ mcp: { servers: { graph: { ...commandServer, url: 'https://example.test' } } } });
    const result = await readRepoMcp(input(git));
    expect(result.servers).toEqual({});
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toStartWith("MCP: the repository's .nax/config.json mcp block is invalid:");
  });

  test('AC-10: warns on an operational git failure', async () => {
    const git = fakeGit();
    git.operationalFailure = true;
    const result = await readRepoMcp(input(git));
    expect(result.servers).toEqual({});
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toStartWith('MCP: could not read the repository MCP config:');
  });

  test('AC-11: rejects an invalid lock', async () => {
    const result = await readRepoMcp(input(setup({ mcp: { servers: { docs: httpServer } } }, { version: 2 })));
    expect(result.lock).toBeUndefined();
  });

  test('AC-12: does not retain unlocked command servers', async () => {
    const result = await readRepoMcp(input(setup({ mcp: { servers: { graph: commandServer } } })));
    expect(result.unlocked).toEqual(['graph']);
    expect(result.servers).not.toHaveProperty('graph');
  });

  test('unlocked command server named constructor is not inherited from the lock object', async () => {
    const result = await readRepoMcp(input(setup({ mcp: { servers: { constructor: commandServer } } }, { version: 2, servers: {} })));
    expect(result.unlocked).toEqual(['constructor']);
    expect(Object.hasOwn(result.servers, 'constructor')).toBe(false);
  });

  test('AC-13: retains command servers pinned by the lock', async () => {
    const result = await readRepoMcp(input(setup({ mcp: { servers: { graph: commandServer } } }, pinnedLock)));
    expect(result.servers).toHaveProperty('graph');
    expect(result.unlocked).toEqual([]);
  });

  test('AC-14: retains HTTP servers when no lock file exists', async () => {
    const result = await readRepoMcp(input(setup({ mcp: { servers: { docs: httpServer } } })));
    expect(result.servers).toHaveProperty('docs');
    expect(result.lock).toBeUndefined();
  });

  test('AC-15: omits reserved server ids with a warning', async () => {
    const result = await readRepoMcp(input(setup({ mcp: { servers: { web: httpServer } } })));
    expect(result.servers).not.toHaveProperty('web');
    expect(result.warnings).toContain('MCP: repository server web uses a reserved id; skipped');
  });
});
