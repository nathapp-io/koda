import { expect, test } from 'bun:test';
import type { ProjectRepoAssign, ThreadAssign } from '@nathapp/fleet-protocol';
import type { Git, GitOptions, GitResult } from '../../executor/git';
import { remoteHostsForThread } from './remote-hosts';

const repo = (cloneUrl: string): ProjectRepoAssign => ({
  repoId: cloneUrl,
  owner: 'o',
  name: 'r',
  defaultBranch: 'main',
  cloneUrl,
});

const threadOf = (overrides: Partial<ThreadAssign>): ThreadAssign => ({
  threadId: 't1',
  action: 'SESSION',
  feature: 'feature-one',
  resume: false,
  instructions: '',
  backend: { kind: 'native' },
  skills: [],
  initialMessage: null,
  ...overrides,
});

/** A git that records every call and answers `ok` with `answer` (or rejects with `failure`). */
const recordingGit = (answer: string | Error): { git: Git; calls: string[][] } => {
  const calls: string[][] = [];
  const run = async (args: readonly string[], _options: GitOptions): Promise<GitResult> => {
    calls.push([...args]);
    if (answer instanceof Error) throw answer;
    return { code: 0, stdout: answer, stderr: '' };
  };
  return {
    calls,
    git: {
      run,
      async ok(args: readonly string[], options: GitOptions): Promise<string> {
        const result = await run(args, options);
        return result.stdout;
      },
    },
  };
};

test('AC-12: a REPO thread answers the hosts of its git remotes', async () => {
  const output = ['origin\tgit@github.com:o/r.git (fetch)', 'origin\tgit@github.com:o/r.git (push)', ''].join('\n');
  const { git, calls } = recordingGit(output);
  const warns: string[] = [];

  const hosts = await remoteHostsForThread(threadOf({ kind: 'REPO' }), '/work/t1', git, (message) => warns.push(message));

  expect(hosts).toEqual(['github.com']);
  expect(calls).toEqual([['remote', '-v']]);
  expect(warns).toEqual([]);
});

test('AC-13: a REPO thread whose git remote listing fails answers [] and warns once', async () => {
  const { git } = recordingGit(new Error('fatal: not a git repository'));
  const warns: string[] = [];

  const hosts = await remoteHostsForThread(threadOf({ kind: 'REPO' }), '/work/t1', git, (message) => warns.push(message));

  expect(hosts).toEqual([]);
  expect(warns).toHaveLength(1);
});

test('AC-14: a PROJECT thread answers its distinct clone hosts in first-seen order', async () => {
  const { git, calls } = recordingGit('');
  const warns: string[] = [];

  const hosts = await remoteHostsForThread(
    threadOf({
      kind: 'PROJECT',
      projectRepos: [
        repo('https://github.com/o/a.git'),
        repo('https://gitlab.example.com/o/b.git'),
        repo('https://github.com/o/c.git'),
      ],
    }),
    '/work/t1',
    git,
    (message) => warns.push(message),
  );

  expect(hosts).toEqual(['github.com', 'gitlab.example.com']);
  expect(calls).toEqual([]);
  expect(warns).toEqual([]);
});

test('AC-15: a WORKSPACE thread answers [] without calling git', async () => {
  const { git, calls } = recordingGit('');
  const warns: string[] = [];

  const hosts = await remoteHostsForThread(threadOf({ kind: 'WORKSPACE' }), '/work/t1', git, (message) => warns.push(message));

  expect(hosts).toEqual([]);
  expect(calls).toEqual([]);
  expect(warns).toEqual([]);
});
