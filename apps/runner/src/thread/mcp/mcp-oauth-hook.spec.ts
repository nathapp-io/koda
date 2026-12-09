import { describe, expect, test } from 'bun:test';
import { McpAuthRequiredError, type McpUnauthorizedContext } from '@nathapp/nax-agent/mcp';
import type { ProviderOAuthKeyAnswer } from '../../credentials/provider-key-cache';
import { createProjectMcpOAuthHook, type McpOAuthTokens } from './mcp-oauth-hook';

/**
 * thread-mcp US-019 — one project MCP server's OAuth credential, as the MCP connection layer reads it:
 * a token per request, and the one renewal a 401 buys.
 *
 * The lookup is injected, so nothing here reaches the vault, the API or a server: every assertion is
 * about what the hook asked koda for and what it answered with.
 */

type Call = { readonly serverId: string; readonly refused: boolean };

interface RecordingLookup {
  /** Every call the hook made, in order. */
  readonly calls: Call[];
  readonly tokens: McpOAuthTokens;
}

/** A lookup that answers the given replies in order and records every call. */
function lookup(...answers: ProviderOAuthKeyAnswer[]): RecordingLookup {
  const calls: Call[] = [];
  const queued = [...answers];
  return {
    calls,
    tokens: (serverId, opts) => {
      calls.push({ serverId, refused: opts.refused });
      const next = queued.shift();
      if (next === undefined) throw new Error('the hook asked for one answer more than the test queued');
      return Promise.resolve(next);
    },
  };
}

const KEY = (key: string, fingerprint: string): ProviderOAuthKeyAnswer => ({ kind: 'key', key, fingerprint });

/** The 401 a connection hands `onUnauthorized`; nothing in it carries a token. */
function unauthorized(): McpUnauthorizedContext {
  return {
    response: new Response(null, { status: 401 }),
    serverUrl: new URL('https://docs.example/mcp'),
    fetch: (async () => new Response(null, { status: 401 })) as unknown as typeof fetch,
  };
}

/** The rejection `promise` ends with, so a test can assert its class and its message. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('createProjectMcpOAuthHook', () => {
  test('AC-5: token answers the key oauthTokens handed it for this server', async () => {
    const l = lookup(KEY('at-1', 'f1'));
    const hook = createProjectMcpOAuthHook('docs', l.tokens);

    expect(await hook.token()).toBe('at-1');
    expect(l.calls).toEqual([{ serverId: 'docs', refused: false }]);
  });

  test('AC-6: token rejects with McpAuthRequiredError when koda answers sign_in_required', async () => {
    const l = lookup({ kind: 'sign_in_required' });
    const hook = createProjectMcpOAuthHook('docs', l.tokens);

    const error = await rejection(hook.token());
    expect(error).toBeInstanceOf(McpAuthRequiredError);
    expect((error as Error).message).toBe('sign-in required: connect it in the project settings (MCP servers)');
  });

  test('AC-7: token rejects with a plain error when koda answers unavailable', async () => {
    const l = lookup({ kind: 'unavailable' });
    const hook = createProjectMcpOAuthHook('docs', l.tokens);

    const error = await rejection(hook.token());
    expect(error).not.toBeInstanceOf(McpAuthRequiredError);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('no access token from koda for MCP server docs');
  });

  test('AC-8: onUnauthorized asks koda again, naming the token as refused', async () => {
    const l = lookup(KEY('at-1', 'f1'), KEY('at-2', 'f2'));
    const hook = createProjectMcpOAuthHook('docs', l.tokens);
    await hook.token();

    await hook.onUnauthorized?.(unauthorized());

    expect(l.calls).toEqual([
      { serverId: 'docs', refused: false },
      { serverId: 'docs', refused: true },
    ]);
  });

  test('AC-9: the key onUnauthorized renewed is the token the retry reads', async () => {
    const l = lookup(KEY('at-1', 'f1'), KEY('at-2', 'f2'));
    const hook = createProjectMcpOAuthHook('docs', l.tokens);
    expect(await hook.token()).toBe('at-1');

    await hook.onUnauthorized?.(unauthorized());

    expect(await hook.token()).toBe('at-2');
    // The renewal is the last word: the retried request must not ask koda for a third token of its own.
    expect(l.calls).toHaveLength(2);
  });

  test('AC-10: onUnauthorized rejects with McpAuthRequiredError when koda answers sign_in_required', async () => {
    const l = lookup(KEY('at-1', 'f1'), { kind: 'sign_in_required' });
    const hook = createProjectMcpOAuthHook('docs', l.tokens);
    await hook.token();

    const error = await rejection(hook.onUnauthorized?.(unauthorized()) ?? Promise.reject(new Error('no hook')));

    expect(error).toBeInstanceOf(McpAuthRequiredError);
    expect((error as Error).message).toBe('sign-in required: connect it in the project settings (MCP servers)');
  });

  test('onUnauthorized rejects with the plain unavailable error, and the refused token is not served again', async () => {
    const l = lookup(KEY('at-1', 'f1'), { kind: 'unavailable' }, KEY('at-2', 'f2'));
    const hook = createProjectMcpOAuthHook('docs', l.tokens);
    await hook.token();

    const error = await rejection(hook.onUnauthorized?.(unauthorized()) ?? Promise.reject(new Error('no hook')));
    expect(error).not.toBeInstanceOf(McpAuthRequiredError);
    expect((error as Error).message).toBe('no access token from koda for MCP server docs');

    // The rejected token is gone: the next read asks koda afresh rather than replaying what the server refused.
    expect(await hook.token()).toBe('at-2');
  });

  /**
   * Branch review B2: `token()` is read before every request, and each read asks koda. A grant that lapsed, a
   * Disconnect or a replacement sign-in is known to the runner's lease-aware cache first, so caching the bytes in
   * this closure would keep the session working on a token the project has already let go — and only the MCP
   * server's own 401 would ever say so.
   */
  test('B2: every ordinary read consults the lookup, so a lapsed grant is seen at the next request', async () => {
    const l = lookup(KEY('at-1', 'f1'), KEY('at-2', 'f2'));
    const hook = createProjectMcpOAuthHook('docs', l.tokens);

    expect(await hook.token()).toBe('at-1');
    expect(await hook.token()).toBe('at-2');

    expect(l.calls).toEqual([
      { serverId: 'docs', refused: false },
      { serverId: 'docs', refused: false },
    ]);
  });

  test('B2: a sign-out between requests rejects the next read with McpAuthRequiredError', async () => {
    const l = lookup(KEY('at-1', 'f1'), { kind: 'sign_in_required' });
    const hook = createProjectMcpOAuthHook('docs', l.tokens);
    expect(await hook.token()).toBe('at-1');

    const error = await rejection(hook.token());

    expect(error).toBeInstanceOf(McpAuthRequiredError);
    expect((error as Error).message).toBe('sign-in required: connect it in the project settings (MCP servers)');
  });

  test('B2: the renewed token is consumed by the retried request, and the one after it asks koda again', async () => {
    const l = lookup(KEY('at-1', 'f1'), KEY('at-2', 'f2'), KEY('at-3', 'f3'));
    const hook = createProjectMcpOAuthHook('docs', l.tokens);
    await hook.token();

    await hook.onUnauthorized?.(unauthorized());
    expect(await hook.token()).toBe('at-2');
    // The next ordinary request is not served the renewal from memory: it asks koda, which knows the lease.
    expect(await hook.token()).toBe('at-3');

    expect(l.calls).toEqual([
      { serverId: 'docs', refused: false },
      { serverId: 'docs', refused: true },
      { serverId: 'docs', refused: false },
    ]);
  });
});
