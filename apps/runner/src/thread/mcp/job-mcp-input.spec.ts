import { describe, expect, test } from 'bun:test';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { ProviderOAuthKeyAnswer } from '../../credentials/provider-key-cache';
import type { Git } from '../../executor/git';
import type { ThreadProviderKeys } from '../session-factory';
import { buildJobMcpInput, type JobMcpInputArgs } from './job-mcp-input';

/**
 * thread-mcp US-019 — the OAuth token lookup a thread job's MCP input carries.
 *
 * A PROJECT thread owns no checkout, so nothing here reads a repository: the one thing under test is that an
 * OAuth project server's lookup is koda's OAuth-only one (`providerKeyCache`/broker over `mcp-<id>`), and that a
 * job served no such lookup answers `unavailable` rather than falling back to a static vault token.
 */

const DOCS = {
  id: 'docs',
  url: 'https://docs.example/mcp',
  headers: {},
  tokenHeader: null,
  auth: 'oauth' as const,
  tokenScheme: 'bearer' as const,
  allowedTools: null,
  timeoutMs: 10_000,
  instructions: null,
  approvedTools: {},
  readOnlyTools: [],
};

const THREAD: ThreadAssign = {
  threadId: 'thread-mcp-oauth',
  action: 'SESSION',
  mode: 'ask',
  // A PROJECT thread: no checkout, so no repository config and no git call.
  kind: 'PROJECT',
  feature: 'feature',
  resume: false,
  instructions: 'instructions',
  backend: { kind: 'native', model: 'test/echo' },
  skills: [],
  initialMessage: null,
  mcp: { servers: [DOCS], privateHosts: [] },
};

/** A git that fails the test if it is used at all: this thread reads no repository. */
const UNTOUCHED_GIT: Git = {
  run: () => Promise.reject(new Error('a PROJECT thread reads no repository servers')),
  ok: () => Promise.reject(new Error('a PROJECT thread reads no repository servers')),
};

/** The per-epoch seams, with the parts each case is not about filled in. */
function keys(over: Partial<ThreadProviderKeys> = {}): ThreadProviderKeys {
  return {
    socket: '/run/koda/provider-keys.sock',
    granted: async () => true,
    ...over,
  };
}

function args(over: Partial<JobMcpInputArgs> = {}): JobMcpInputArgs {
  return {
    thread: THREAD,
    worktree: '/worktrees/thread-1',
    baseRef: '0'.repeat(40),
    git: UNTOUCHED_GIT,
    providerKeys: keys(),
    signal: new AbortController().signal,
    warn: () => undefined,
    ...over,
  };
}

describe('buildJobMcpInput', () => {
  test('AC-13: the OAuth lookup reads the mcp-<id> provider key, and only refused when it is refused', async () => {
    const asked: Array<{ providerId: string; refused: boolean }> = [];
    const statics: string[] = [];
    const key: ProviderOAuthKeyAnswer = { kind: 'key', key: 'at-1', fingerprint: 'f1' };
    const input = await buildJobMcpInput(args({
      providerKeys: keys({
        key: async (providerId: string) => {
          statics.push(providerId);
          return 'static-vault-token';
        },
        oauthKey: (providerId: string, opts: { refused: boolean }) => {
          asked.push({ providerId, refused: opts.refused });
          return Promise.resolve(key);
        },
      }),
    }));

    expect(await input?.oauthTokens?.('docs', { refused: false })).toEqual(key);
    expect(await input?.oauthTokens?.('docs', { refused: false })).toEqual(key);
    expect(asked).toEqual([
      { providerId: 'mcp-docs', refused: false },
      { providerId: 'mcp-docs', refused: false },
    ]);
    // An OAuth server's token is never the static vault key, whichever lookup answered.
    expect(statics).toEqual([]);
  });

  test('AC-13: a refused read is passed on as a refused one', async () => {
    const asked: Array<{ providerId: string; refused: boolean }> = [];
    const input = await buildJobMcpInput(args({
      providerKeys: keys({
        oauthKey: (providerId: string, opts: { refused: boolean }) => {
          asked.push({ providerId, refused: opts.refused });
          return Promise.resolve({ kind: 'key', key: 'at-2', fingerprint: 'f2' });
        },
      }),
    }));

    expect(await input?.oauthTokens?.('docs', { refused: true })).toEqual({ kind: 'key', key: 'at-2', fingerprint: 'f2' });
    expect(asked).toEqual([{ providerId: 'mcp-docs', refused: true }]);
  });

  test('AC-14: provider keys without an OAuth lookup answer unavailable', async () => {
    const statics: string[] = [];
    let granted = 0;
    const input = await buildJobMcpInput(args({
      providerKeys: keys({
        // The static path is present and must not stand in for the OAuth answer.
        key: async (providerId: string) => {
          statics.push(providerId);
          return 'static-vault-token';
        },
        granted: async () => {
          granted += 1;
          return true;
        },
      }),
    }));

    expect(await input?.oauthTokens?.('docs', { refused: false })).toEqual({ kind: 'unavailable' });
    expect(await input?.oauthTokens?.('docs', { refused: true })).toEqual({ kind: 'unavailable' });
    expect(statics).toEqual([]);
    expect(granted).toBe(0);
  });

  test('a job served no provider keys at all answers unavailable', async () => {
    const input = await buildJobMcpInput(args({ providerKeys: undefined }));

    expect(await input?.oauthTokens?.('docs', { refused: false })).toEqual({ kind: 'unavailable' });
  });

  test('an OAuth lookup that throws is unavailable, not a failed session', async () => {
    const input = await buildJobMcpInput(args({
      providerKeys: keys({
        oauthKey: () => Promise.reject(new Error('socket closed')),
      }),
    }));

    expect(await input?.oauthTokens?.('docs', { refused: true })).toEqual({ kind: 'unavailable' });
  });
});
