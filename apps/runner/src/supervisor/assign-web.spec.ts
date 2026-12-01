import { describe, expect, test } from 'bun:test';
import type { FleetCommandOut, ThreadAssign } from '@nathapp/fleet-protocol';
import { assignFor } from '../../test/helpers/assign';
import { parseAssign } from './assign-parser';

/**
 * thread-web-tools US-006: the ASSIGN's optional `thread.web` block, re-validated on the runner. The server is
 * trusted to deliver, not to be well formed (D30), so every refusal is the parser's own `web` detail and the
 * accepted block is a clean copy — never the payload's object.
 *
 * The 2048-character base-URL bound is written here as the spec states it (design "Runner: assign parsing"),
 * not read from the implementation.
 */
const BASE_URL_MAX_CHARS = 2_048;

const cmd = (payload: unknown): FleetCommandOut => ({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: payload as never });

const threadAssign = (over: Partial<ThreadAssign> = {}): ThreadAssign => ({
  threadId: 'thread-1', action: 'SESSION', kind: 'REPO', feature: 'thread-thread-1', resume: false,
  instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [],
  initialMessage: null, ...over,
});

const parseThread = (over: Partial<ThreadAssign> = {}) => parseAssign(cmd(assignFor('THREAD', { jobId: 'j1', thread: threadAssign(over) })));

/** The parsed thread block of a successful parse, so an assertion reads the value the runner would act on. */
function parsedThread(over: Partial<ThreadAssign> = {}): ThreadAssign {
  const parsed = parseThread(over);
  if (!parsed.ok) throw new Error(`expected a parsed ASSIGN, got detail ${parsed.detail}`);
  return parsed.assign.thread as ThreadAssign;
}

describe('thread.web: accepted blocks (thread-web-tools US-006)', () => {
  test('AC-2: a native SESSION REPO thread with web: {} parses to thread.web deep-equal to {}', () => {
    expect(parsedThread({ kind: 'REPO', web: {} }).web).toEqual({});
  });

  test('AC-2: an absent kind means REPO, so web: {} is accepted there too', () => {
    const thread = threadAssign({ web: {} });
    delete (thread as { kind?: unknown }).kind;
    expect(parsedThread(thread).web).toEqual({});
  });

  test('AC-3: a native SESSION PROJECT thread keeps a searxng search with its base URL', () => {
    const web = { search: { backend: 'searxng' as const, baseUrl: 'http://searx.lan:8080' } };
    expect(parsedThread({ kind: 'PROJECT', web }).web).toEqual(web);
  });

  test('a keyless backend carries no base URL and is copied as sent', () => {
    expect(parsedThread({ web: { search: { backend: 'brave' } } }).web).toEqual({ search: { backend: 'brave' } });
    expect(parsedThread({ web: { search: { backend: 'exa' } } }).web).toEqual({ search: { backend: 'exa' } });
    expect(parsedThread({ web: { search: { backend: 'tavily' } } }).web).toEqual({ search: { backend: 'tavily' } });
  });

  test(`a base URL of exactly ${BASE_URL_MAX_CHARS} characters is the limit, and it is accepted`, () => {
    const baseUrl = `http://searx.lan/${'a'.repeat(BASE_URL_MAX_CHARS - 'http://searx.lan/'.length)}`;
    expect(baseUrl).toHaveLength(BASE_URL_MAX_CHARS);
    expect(parsedThread({ web: { search: { backend: 'searxng', baseUrl } } }).web).toEqual({ search: { backend: 'searxng', baseUrl } });
  });
});

describe('thread.web: refused blocks answer detail web (thread-web-tools US-006)', () => {
  test.each([
    ['AC-4: an unknown backend', { search: { backend: 'google' } }],
    ['AC-5: searxng without a base URL', { search: { backend: 'searxng' } }],
    ['AC-6: a base URL on a backend that is not searxng', { search: { backend: 'tavily', baseUrl: 'https://x.example' } }],
    ['AC-7: a searxng base URL that is not http(s)', { search: { backend: 'searxng', baseUrl: 'file:///etc/passwd' } }],
    ['AC-8: a searxng base URL one character over the limit', { search: { backend: 'searxng', baseUrl: `http://searx.lan/${'a'.repeat(BASE_URL_MAX_CHARS - 'http://searx.lan/'.length + 1)}` } }],
    ['AC-12: a key beside search', { search: { backend: 'tavily' }, apiKey: 'k' }],
    ['a web that is not an object', 'yes'],
    ['a null web', null],
    ['an array web', []],
    ['a search that is not an object', { search: 'tavily' }],
    ['a key inside search', { search: { backend: 'tavily', apiKey: 'k' } }],
    ['a searxng base URL of another scheme', { search: { backend: 'searxng', baseUrl: 'ftp://searx.lan' } }],
    ['a searxng base URL that is not a URL', { search: { backend: 'searxng', baseUrl: 'searx.lan:8080' } }],
    ['a searxng base URL that is empty', { search: { backend: 'searxng', baseUrl: '' } }],
    ['a backend that is not a string', { search: { backend: 7 } }],
  ])('%s is refused with detail web', (_label, web) => {
    expect(parseThread({ web: web as ThreadAssign['web'] })).toEqual({ ok: false, detail: 'web' });
  });

  test.each([
    ['AC-9: a WORKSPACE thread', { kind: 'WORKSPACE' as const }],
    ['AC-10: an acp backend', { backend: { kind: 'acp' as const, agent: 'claude' as const } }],
    ['AC-11: a PUBLISH action', { action: 'PUBLISH' as const }],
    ['a DISCARD action', { action: 'DISCARD' as const }],
  ])('%s carrying web: {} is refused with detail web', (_label, over) => {
    expect(parseThread({ ...over, web: {} })).toEqual({ ok: false, detail: 'web' });
  });
});

describe('thread.web: absent (thread-web-tools US-006)', () => {
  test('AC-13: a thread without web parses to a thread with no web property', () => {
    const thread = parsedThread();
    expect('web' in thread).toBe(false);
    expect(thread).toEqual(threadAssign());
    // The contrast: the same parse keeps an empty block, so the missing key above is the block's absence and not
    // a field the copy path drops for everyone.
    expect(parsedThread({ web: {} }).web).toEqual({});
  });

  test('every other thread block is untouched by the web check', () => {
    const over: Partial<ThreadAssign> = { kind: 'PROJECT', title: 'Divide', kodaTools: [], projectRepos: [], web: {} };
    expect(parsedThread(over)).toEqual({ ...threadAssign(over), web: {} });
  });
});
