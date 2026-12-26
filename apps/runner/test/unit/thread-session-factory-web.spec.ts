import { expect, test } from 'bun:test';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import { createFileTranscriptStore, nativeBackend, type AgentSession, type CreateAgentSessionOptions, type NativeBackendOptions } from '@nathapp/nax-agent';
import { createSearchBackend, createSessionWeb, type SessionWebOptions } from '@nathapp/nax-agent/web';
import { ThreadSessionFactory, type ThreadWebInput } from '../../src/thread/session-factory';

const session: AgentSession = {
  id: 'thread-web', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
  async *send() {}, answer: () => 'unknown', cancel: () => undefined, close: async () => undefined,
};
const snapshot: NonNullable<ThreadWebInput['snapshot']> = {
  exposedAt: '2026-12-01T00:00:00.000Z', seenUrls: [], searches: 0,
};

const PRIVATE = ['/runner-home/identity.json', '/sockets'];

function setup(options: { threadWeb?: ThreadAssign['web']; web?: ThreadWebInput; acp?: boolean; mode?: ThreadAssign['mode'] } = {}) {
  const native: NativeBackendOptions[] = [];
  const webCalls: SessionWebOptions[] = [];
  let sessionWebCalls = 0;
  const backend: ThreadAssign['backend'] = options.acp ? { kind: 'acp', agent: 'codex' } : { kind: 'native', model: 'm/x' };
  const thread: ThreadAssign = {
    threadId: 'thread-web', action: 'SESSION', feature: 'feature', resume: false,
    instructions: 'instructions', backend, skills: [], initialMessage: null,
    ...(options.threadWeb === undefined ? {} : { web: options.threadWeb }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
  };
  const sentinel = { kind: 'native' as const, open: async () => { throw new Error('not opened'); } };
  const factory = new ThreadSessionFactory({
    privatePaths: async () => PRIVATE,
    homeDir: '/runner-home', naxHome: '/nax-home', nativeModels: async () => ({ models: ['m/x'], defaultModel: 'm/x' }),
    agent: {
      createAgentSession: async (_args: CreateAgentSessionOptions) => session,
      resumeAgentSession: async () => session,
      nativeBackend: (args) => { native.push(args); return nativeBackend(args); },
      acpBackend: () => sentinel,
      createFileTranscriptStore,
      createSearchBackend,
      createSessionWeb: (args) => { sessionWebCalls += 1; webCalls.push(args); return createSessionWeb(args); },
    },
  });
  const open = () => factory.open({
    jobId: 'job-web', thread, worktree: '/work/tree', tools: [], approvalTimeoutSec: 60,
    ...(options.web === undefined ? {} : { web: options.web }),
  });
  return { native, webCalls, get sessionWebCalls() { return sessionWebCalls; }, open };
}

const webInput: ThreadWebInput = { remoteHosts: ['github.com'] };

test('AC-1: web-enabled native open installs one web tool provider', async () => {
  const h = setup({ threadWeb: {}, web: webInput }); await h.open();
  expect(h.native[0]?.toolProviders).toHaveLength(1);
});
test('AC-2: web-enabled native open passes the default unrestricted network sandbox', async () => {
  const h = setup({ threadWeb: {}, web: webInput }); await h.open();
  expect(h.native[0]?.sandbox?.network?.allowedDomains).toEqual(['*']);
});
test('AC-3: web-enabled native open passes the exposure guard to host ports', async () => {
  const h = setup({ threadWeb: {}, web: webInput }); await h.open();
  expect(h.native[0]?.hostPorts?.webExposure?.assess).toBeFunction();
});
test('AC-4: web-enabled open preserves the credential protected path', async () => {
  const h = setup({ threadWeb: {}, web: webInput }); await h.open();
  expect(h.sessionWebCalls).toBe(1);
  expect(h.native[0]?.hostPorts?.protectedPaths?.credentialDir).toBe('/nax-home');
});
test('AC-5: createSessionWeb receives the established result limit', async () => {
  const h = setup({ threadWeb: {}, web: webInput }); await h.open();
  expect(h.webCalls[0]?.maxResults).toBe(8);
});
test('AC-6: createSessionWeb receives established fetch bounds', async () => {
  const h = setup({ threadWeb: {}, web: webInput }); await h.open();
  expect(h.webCalls[0]?.fetch).toEqual({ maxBytes: 200_000, timeoutMs: 15_000 });
});
test('AC-7: createSessionWeb receives the configured remote hosts', async () => {
  const h = setup({ threadWeb: {}, web: webInput }); await h.open();
  expect(h.webCalls[0]?.remoteHosts).toEqual(['github.com']);
});
test('AC-8: the result carries an exposure initialized from the supplied snapshot', async () => {
  const h = setup({ threadWeb: {}, web: { ...webInput, snapshot } }); const result = await h.open();
  expect(result.ok && result.web?.exposure.isExposed()).toBe(true);
});
test('AC-9: searxng receives its base URL in session web options', async () => {
  const h = setup({ threadWeb: { search: { backend: 'searxng', baseUrl: 'http://searx.lan:8080' } }, web: webInput }); await h.open();
  expect(h.webCalls[0]?.searchBaseUrl).toBe('http://searx.lan:8080');
});
test('AC-10: an exposed native thread without assigned web still receives the exposure guard', async () => {
  const h = setup({ web: { remoteHosts: [], snapshot } }); await h.open();
  expect(h.native[0]?.hostPorts?.webExposure?.assess).toBeFunction();
});
test('AC-11: an exposed thread without assigned web receives no web tool providers', async () => {
  const h = setup({ web: { remoteHosts: [], snapshot } }); await h.open();
  expect(h.sessionWebCalls).toBe(1);
  expect(h.native[0]).not.toHaveProperty('toolProviders');
});
test('AC-12: native opens without web keep web options absent', async () => {
  const h = setup(); await h.open();
  expect(h.native[0]).not.toHaveProperty('toolProviders');
  expect(h.native[0]).not.toHaveProperty('sandbox');
  expect(h.native[0]?.hostPorts).not.toHaveProperty('webExposure');
});
test('AC-13: native opens without web omit the result web metadata', async () => {
  const h = setup(); const result = await h.open();
  expect(result).not.toHaveProperty('web');
});
test('AC-14: ACP opens carrying web input do not construct session web pieces', async () => {
  const h = setup({ acp: true, threadWeb: {}, web: webInput }); await h.open();
  expect(h.sessionWebCalls).toBe(0);
});

test.each(['ask', 'full'] as const)('a web-enabled %s session cannot read the private paths and keeps the web network rules', async (mode) => {
  const h = setup({ threadWeb: {}, web: webInput, mode }); const result = await h.open();
  expect(result.ok).toBe(true);
  expect(h.native[0]?.sandbox?.filesystem?.denyRead).toEqual(PRIVATE);
  expect(h.native[0]?.sandbox?.network?.allowedDomains).toEqual(['*']);
});

test.each(['ask', 'full'] as const)('a %s session without web tools cannot read the private paths', async (mode) => {
  const h = setup({ mode }); const result = await h.open();
  expect(result.ok).toBe(true);
  expect(h.native[0]?.sandbox).toEqual({ filesystem: { denyRead: PRIVATE } });
});

test('a read session keeps the sandbox it had: none without web tools, the web one with them', async () => {
  const plain = setup({ mode: 'read' }); await plain.open();
  expect(plain.native[0]).not.toHaveProperty('sandbox');
  const web = setup({ mode: 'read', threadWeb: {}, web: webInput }); await web.open();
  expect(web.native[0]?.sandbox?.filesystem?.denyRead).toEqual([]);
});

test('an ACP session is given no sandbox', async () => {
  const h = setup({ mode: 'full', acp: true }); const result = await h.open();
  expect(result.ok).toBe(true);
  expect(h.native).toHaveLength(0);
});
