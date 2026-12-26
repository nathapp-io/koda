import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../helpers/tmp';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import { createFileTranscriptStore, createMemoryTranscriptStore, nativeBackend, type AgentSession, type CreateAgentSessionOptions, type NativeBackendOptions, type SessionBackend } from '@nathapp/nax-agent';
import type { AcpBackendOptions } from '@nathapp/nax-agent-acp/client';
import { threadRecordDir, threadTranscriptDir } from '../../src/thread/thread-paths';
import { CREDENTIAL_ENV_VARS } from '../../src/credentials/credential-env';
import { jobVariableNameProblem } from '../../src/credentials/job-variable-names';
import type { ProcessRecorder } from '../../src/daemon/owned-processes';
import { cursorModelVariants } from '../../src/capabilities/acp-model-variants';
import { createAcpModelVariantStore, type AcpModelVariantStore } from '../../src/capabilities/acp-model-variant-store';

const factoryModule = await import('../../src/thread/session-factory').catch(() => undefined);

const session: AgentSession = {
  id: 'thread-1',
  backend: { kind: 'native', capabilities: {} },
  lastTurn: undefined,
  async *send() {},
  answer: () => 'unknown',
  cancel: () => undefined,
  close: async () => undefined,
};

function thread(overrides: Partial<ThreadAssign> = {}): ThreadAssign {
  return {
    threadId: 'thread-1',
    action: 'SESSION',
    feature: 'feature',
    resume: false,
    instructions: 'instructions',
    backend: { kind: 'native', model: 'm/x' },
    skills: [],
    initialMessage: null,
    ...overrides,
  };
}

function setup(overrides: {
  resume?: boolean;
  backend?: ThreadAssign['backend'];
  models?: string[];
  defaultModel?: string | null;
  modelSet?: import('../../src/thread/native-models').NativeModelSet;
  createError?: Error;
  resumeError?: Error;
  tools?: CreateAgentSessionOptions['tools'];
  createStore?: typeof createFileTranscriptStore;
  processes?: ProcessRecorder;
  acpModelVariants?: AcpModelVariantStore;
  privatePaths?: () => Promise<readonly string[]>;
  homeDir?: string;
} = {}) {
  const calls: {
    create: Array<{ options: CreateAgentSessionOptions }>;
    resume: Array<{ sessionId: string; options: CreateAgentSessionOptions }>;
    native: NativeBackendOptions[];
    acp: AcpBackendOptions[];
    nativeModels: number;
    backendResults: CreateAgentSessionOptions['backend'][];
    transcript: string[];
  } = { create: [], resume: [], native: [], acp: [], nativeModels: 0, backendResults: [], transcript: [] };
  // The injected ACP factory's result: this spec fakes the session itself, so the backend is only ever
  // compared by identity — an `open` that throws proves the factory never let nax-agent use it.
  const acpSentinel: SessionBackend = {
    kind: 'acp:codex',
    open: async () => { throw new Error('this spec never opens an ACP backend'); },
  };
  const agent = {
    createAgentSession: async (options: CreateAgentSessionOptions) => {
      calls.create.push({ options });
      if (overrides.createError) throw overrides.createError;
      return session;
    },
    resumeAgentSession: async (sessionId: string, options: CreateAgentSessionOptions) => {
      calls.resume.push({ sessionId, options });
      if (overrides.resumeError) throw overrides.resumeError;
      return session;
    },
    nativeBackend: (options: NativeBackendOptions) => {
      calls.native.push(options);
      const backend = nativeBackend(options);
      calls.backendResults.push(backend);
      return backend;
    },
    acpBackend: (options: AcpBackendOptions) => {
      calls.acp.push(options);
      calls.backendResults.push(acpSentinel);
      return acpSentinel;
    },
    createFileTranscriptStore: (directory: string) => {
      calls.transcript.push(directory);
      return (overrides.createStore ?? createFileTranscriptStore)(directory);
    },
  };
  const factory = factoryModule && new factoryModule.ThreadSessionFactory({
    privatePaths: overrides.privatePaths ?? (async () => []),
    homeDir: overrides.homeDir ?? '/runner-home',
    naxHome: '/nax-home',
    nativeModels: async () => {
      calls.nativeModels += 1;
      return overrides.modelSet ?? { models: overrides.models ?? ['m/x', 'm/b'], defaultModel: overrides.defaultModel === undefined ? 'm/b' : overrides.defaultModel };
    },
    agent,
    ...(overrides.processes ? { processes: overrides.processes } : {}),
    ...(overrides.acpModelVariants === undefined ? {} : { acpModelVariants: overrides.acpModelVariants }),
  });
  // `resume` and `backend` seed the thread handed to open(), so a test can vary the assign either
  // here or, for a single call, through open()'s second argument.
  const assigned = thread({
    resume: overrides.resume ?? false,
    backend: overrides.backend ?? { kind: 'native', model: 'm/x' },
  });
  return { calls, acpSentinel, open: (jobId = 'job-1', value = assigned, transcriptSignal?: AbortSignal, commandEnv?: Readonly<Record<string, string>>) => {
    expect(factoryModule).toBeDefined();
    if (factory === undefined) throw new Error('ThreadSessionFactory is unavailable');
    return factory.open({ jobId, thread: value, worktree: '/work/tree', transcriptSignal, tools: overrides.tools ?? [], approvalTimeoutSec: 60, commandEnv });
  } };
}

test('US-006 AC-1: creates a non-resumed session with the read profile', async () => {
  const h = setup();
  const result = await h.open();
  expect(h.calls.create[0]?.options.profile).toBe('read');
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-006 AC-2: resumes a requested session with the read profile', async () => {
  const h = setup({ resume: true });
  const result = await h.open();
  expect(h.calls.create).toHaveLength(0);
  expect(h.calls.resume[0]?.options.profile).toBe('read');
  expect(result).toEqual({ ok: true, session, resumed: true });
});

test('US-006 AC-1: ask mode is passed as the session profile', async () => {
  const h = setup();
  await h.open('job-1', thread({ mode: 'ask' }));
  expect(h.calls.create[0]?.options.profile).toBe('ask');
});

test('US-006 AC-2: full mode is passed as the session profile', async () => {
  const h = setup();
  await h.open('job-1', thread({ mode: 'full' }));
  expect(h.calls.create[0]?.options.profile).toBe('full');
});

test('US-006 AC-3: missing mode falls back to the read profile', async () => {
  const h = setup();
  await h.open('job-1', thread({ mode: undefined }));
  expect(h.calls.create[0]?.options.profile).toBe('read');
});

test('US-006 AC-4: native ask enables unsandboxed sessions while read leaves it unset', async () => {
  const ask = setup();
  await ask.open('job-1', thread({ mode: 'ask' }));
  expect(ask.calls.native[0]).toHaveProperty('allowUnsandboxed', true);
  const read = setup();
  await read.open('job-1', thread({ mode: 'read' }));
  expect(read.calls.native[0]).not.toHaveProperty('allowUnsandboxed');
});

test('US-006 AC-5: ACP full mode is passed as the session profile', async () => {
  const h = setup();
  await h.open('job-1', thread({ mode: 'full', backend: { kind: 'acp', agent: 'codex' } }));
  expect(h.calls.create[0]?.options.profile).toBe('full');
});

test('US-006 AC-6: resume receives the selected profile', async () => {
  const h = setup();
  await h.open('job-1', thread({ resume: true, mode: 'ask' }));
  expect(h.calls.resume[0]?.options.profile).toBe('ask');
});

test('US-006 AC-3: supplies the requested worktree when creating a session', async () => {
  const h = setup();
  const result = await h.open();
  expect(h.calls.create[0]?.options.workdir).toBe('/work/tree');
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-006 AC-4: stores the transcript below the thread home directory', async () => {
  const h = setup();
  const result = await h.open();
  expect(h.calls.transcript).toEqual([join('/runner-home', 'thread-records', 'thread-1', 'transcript')]);
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('a resumed session reads the admitted transcript save and rejects its predecessor’s late marker', async () => {
  const memory = createMemoryTranscriptStore();
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = setup({ createStore: () => ({
    ...memory,
    async save(id, doc) { writing.resolve(); await release.promise; await memory.save(id, doc); },
  }) });
  const oldRun = new AbortController();
  await h.open('old', thread({}), oldRun.signal);
  const oldStore = h.calls.create[0].options.transcriptStore;
  const doc = { savedAt: '2026-01-10T00:00:00Z', messages: [] };
  const save = oldStore.save('thread-1', doc);
  try {
    await writing.promise;
    oldRun.abort();
    await h.open('new', thread({ resume: true }), new AbortController().signal);
    const resumed = h.calls.resume[0].options.transcriptStore;
    const reading = resumed.load('thread-1');
    await h.open('other', thread({ threadId: 'other' }), new AbortController().signal);
    expect(await h.calls.create[1].options.transcriptStore.load('other')).toBeNull();
    release.resolve();
    expect(await reading).toMatchObject(doc);
    await expect(oldStore.markTurn('thread-1', { turnId: 'old', state: 'ended' })).rejects.toThrow();
    expect((await resumed.load('thread-1'))?.turn).toBeUndefined();
  } finally {
    release.resolve();
    await save;
  }
});

test('US-006 AC-5: creates the session with the assigned thread id', async () => {
  const h = setup();
  const result = await h.open();
  expect(h.calls.create[0]?.options.sessionId).toBe('thread-1');
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-006 AC-6: passes the injected native backend to session creation', async () => {
  const h = setup();
  const result = await h.open();
  expect(h.calls.create[0]?.options.backend).toBe(h.calls.backendResults[0]);
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-006 AC-7: includes the selected effort in the native model identifier', async () => {
  const h = setup();
  const result = await h.open('job-1', thread({ backend: { kind: 'native', model: 'm/x', effort: 'high' } }));
  expect(h.calls.native[0]?.model).toBe('m/x[high]');
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-006 AC-8: chooses the default model when the backend omits a model', async () => {
  const h = setup({ backend: { kind: 'native' }, defaultModel: 'm/b' });
  const result = await h.open();
  expect(h.calls.native[0]?.model).toBe('m/b');
  expect(result).toEqual({ ok: true, session, resumed: false, resolvedModel: 'm/b' });
});

test('US-006 AC-9: preserves conversation history across native models', async () => {
  const h = setup();
  const result = await h.open();
  expect(h.calls.native[0]?.carryHistoryAcrossModels).toBe(true);
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-006 AC-10: rejects a model absent from the advertised model set', async () => {
  const h = setup({ models: ['m/x'] });
  const result = await h.open('job-1', thread({ backend: { kind: 'native', model: 'm/z' } }));
  expect(result).toEqual({ ok: false, reason: 'model_unknown' });
});

test('US-006 AC-10: does not create a session for an unadvertised model', async () => {
  const h = setup({ models: ['m/x'] });
  await h.open('job-1', thread({ backend: { kind: 'native', model: 'm/z' } }));
  expect(h.calls.create).toHaveLength(0);
});

test('US-005 AC-4: opens a catalog-only model through the native backend', async () => {
  const h = setup({ backend: { kind: 'native', model: 'openai-codex/c' }, modelSet: { models: ['openai-codex/c'], defaultModel: 'openai-codex/c', configured: [] } });
  const result = await h.open();
  expect(result.ok).toBe(true);
  expect(h.calls.native[0]?.model).toBe('openai-codex/c');
});

test('US-005 AC-5: refuses an absent model without constructing a native backend', async () => {
  const h = setup({ backend: { kind: 'native', model: 'openai-codex/missing' }, modelSet: { models: ['openai-codex/c'], defaultModel: 'openai-codex/c' } });
  expect(await h.open()).toEqual({ ok: false, reason: 'model_unknown' });
  expect(h.calls.native).toHaveLength(0);
});

test('US-005 AC-6: forwards raw catalog overrides to the native backend', async () => {
  const catalogOverrides = [{ provider: 'strata', models: [] }];
  const h = setup({ modelSet: { models: ['m/x'], defaultModel: 'm/x', catalogOverrides } });
  await h.open();
  expect(h.calls.native[0]?.catalogOverrides).toEqual(catalogOverrides);
});

test('US-005 AC-7: omits empty catalog overrides from native backend options', async () => {
  const h = setup({ modelSet: { models: ['m/x'], defaultModel: 'm/x', catalogOverrides: [] } });
  await h.open();
  expect(h.calls.native[0]).not.toHaveProperty('catalogOverrides');
});

test('US-005 AC-8: default model works with legacy model sets and no catalog override option', async () => {
  const h = setup({ backend: { kind: 'native' }, modelSet: { models: ['opencode-go/b'], defaultModel: 'opencode-go/b' } });
  await h.open();
  expect(h.calls.native[0]?.model).toBe('opencode-go/b');
  expect(h.calls.native[0]).not.toHaveProperty('catalogOverrides');
});

test('US-006 AC-11: rejects a missing default model', async () => {
  const h = setup({ defaultModel: null });
  const result = await h.open('job-1', thread({ backend: { kind: 'native' } }));
  expect(result).toEqual({ ok: false, reason: 'model_unknown' });
});

// thread-agents-modes US-003: an `acp` backend is opened through the injected ACP factory. The assign parser and
// nax-agent own the rest of the contract; this factory only wires the options and maps the failure codes.
test('US-003 AC-6: an acp open constructs no native backend and consults no native models', async () => {
  const h = setup();
  const result = await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'claude' } }));
  expect(result.ok).toBe(true);
  expect(h.calls.native).toHaveLength(0);
  expect(h.calls.nativeModels).toBe(0);
});

test('US-003 AC-1: opens an acp thread through the injected acp backend factory', async () => {
  const h = setup();
  const result = await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'codex', model: 'gpt-5-codex' } }));
  expect(h.calls.acp).toHaveLength(1);
  expect(h.calls.acp[0]).toEqual({ agent: 'codex', allowUnsandboxed: true, inheritEnv: true, model: 'gpt-5-codex' });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(result.session).toBe(session);
  expect(result.resumed).toBe(false);
});

test('#518: an acp open reports the agent process to the ledger as a group leader, and its exit', async () => {
  const seen: string[] = [];
  const processes: ProcessRecorder = {
    spawned: (pid, how) => { seen.push(`spawned:${pid}:${how.group}:${how.source}`); },
    exited: (pid) => { seen.push(`exited:${pid}`); },
  };
  const h = setup({ processes });
  await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'codex' } }));
  const hooks = h.calls.acp[0]?.onProcess;
  expect(hooks).toBeDefined();
  hooks?.spawned?.(4242);
  hooks?.exited?.(4242);
  expect(seen).toEqual(['spawned:4242:true:acp', 'exited:4242']);
});

test('US-003 AC-2: forwards an acp effort to the backend factory', async () => {
  const h = setup();
  const result = await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'codex', model: 'gpt-5-codex', effort: 'high' } }));
  expect(h.calls.acp[0]?.effort).toBe('high');
  expect(result.ok).toBe(true);
});

test('US-003 AC-2: an acp backend without a model or effort keeps both keys off the factory options', async () => {
  const h = setup();
  await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'claude' } }));
  expect(h.calls.acp[0]).toEqual({ agent: 'claude', allowUnsandboxed: true, inheritEnv: true });
});

test('US-003 AC-3: passes the declared tools, the worktree and the instructions to the acp session', async () => {
  const tools: CreateAgentSessionOptions['tools'] = [{
    name: 'read_file',
    description: 'reads one file of the worktree',
    inputSchema: { type: 'object' },
    approval: 'never',
    run: async () => ({ content: '' }),
  }];
  const h = setup({ tools });
  const result = await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'cursor' }, instructions: 'koda instructions' }));
  expect(h.calls.create[0]?.options.tools).toBe(tools);
  expect(h.calls.create[0]?.options.workdir).toBe('/work/tree');
  expect(h.calls.create[0]?.options.instructions).toBe('koda instructions');
  expect(h.calls.create[0]?.options.backend).toBe(h.acpSentinel);
  expect(result.ok).toBe(true);
});

test('US-003 AC-3: an acp session keeps the native session options', async () => {
  const h = setup();
  const result = await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'claude' } }));
  expect(h.calls.create[0]?.options.sessionId).toBe('thread-1');
  expect(h.calls.create[0]?.options.profile).toBe('read');
  expect(h.calls.create[0]?.options.turnTimeoutSeconds).toBe(900);
  expect(h.calls.create[0]?.options.approvalTimeoutMs).toBe(60_000);
  expect(h.calls.create[0]?.options.metadata).toEqual({ threadId: 'thread-1', jobId: 'job-1' });
  expect(h.calls.transcript).toEqual([join('/runner-home', 'thread-records', 'thread-1', 'transcript')]);
  expect(result.ok).toBe(true);
});

test('US-003 AC-4: an acp agent that needs login returns agent_not_logged_in', async () => {
  const { AgentSessionError } = await import('@nathapp/nax-agent');
  const h = setup({ createError: new AgentSessionError('login required', 'AGENT_SESSION_AUTH_REQUIRED') });
  const result = await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'cursor' } }));
  expect(result).toEqual({ ok: false, reason: 'agent_not_logged_in' });
});

test('US-003 AC-5: an unlaunchable acp agent returns backend_unavailable', async () => {
  const { AgentSessionError } = await import('@nathapp/nax-agent');
  const h = setup({ createError: new AgentSessionError('no agent', 'AGENT_SESSION_BACKEND_UNAVAILABLE') });
  const result = await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'codex' } }));
  // The code is mapped from the agent session, not from the backend kind: the ACP factory and a create
  // attempt come first.
  expect(h.calls.acp).toHaveLength(1);
  expect(h.calls.create).toHaveLength(1);
  expect(result).toEqual({ ok: false, reason: 'backend_unavailable' });
});

test('US-003: an acp session that already exists falls back to resume', async () => {
  const { AgentSessionError } = await import('@nathapp/nax-agent');
  const h = setup({ createError: new AgentSessionError('exists', 'AGENT_SESSION_EXISTS') });
  const result = await h.open('job-1', thread({ backend: { kind: 'acp', agent: 'codex' } }));
  expect(h.calls.resume[0]?.sessionId).toBe('thread-1');
  expect(h.calls.resume[0]?.options.backend).toBe(h.acpSentinel);
  expect(result).toEqual({ ok: true, session, resumed: true });
});

test('US-003: a resumed acp session that is gone falls back to create', async () => {
  const { AgentSessionError } = await import('@nathapp/nax-agent');
  const h = setup({ resumeError: new AgentSessionError('not found', 'AGENT_SESSION_NOT_FOUND') });
  const result = await h.open('job-1', thread({ resume: true, backend: { kind: 'acp', agent: 'claude' } }));
  expect(h.calls.create[0]?.options.sessionId).toBe('thread-1');
  expect(h.calls.acp).toHaveLength(1);
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-003 AC-6: a native open never calls the acp backend factory', async () => {
  const h = setup();
  const result = await h.open();
  expect(h.calls.acp).toHaveLength(0);
  expect(h.calls.backendResults).toHaveLength(1);
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-006 AC-13: creates a missing resumed session and reports it as new', async () => {
  const { AgentSessionError } = await import('@nathapp/nax-agent');
  const h = setup({ resumeError: new AgentSessionError('not found', 'AGENT_SESSION_NOT_FOUND') });
  const result = await h.open('job-1', thread({ resume: true }));
  expect(result).toEqual({ ok: true, session, resumed: false });
});

test('US-006 AC-14: resumes an existing session after create reports a conflict', async () => {
  const { AgentSessionError } = await import('@nathapp/nax-agent');
  const h = setup({ createError: new AgentSessionError('exists', 'AGENT_SESSION_EXISTS') });
  const result = await h.open();
  expect(result).toEqual({ ok: true, session, resumed: true });
});

test('US-006 AC-15: reports an unauthenticated agent session', async () => {
  const { AgentSessionError } = await import('@nathapp/nax-agent');
  const h = setup({ createError: new AgentSessionError('login required', 'AGENT_SESSION_AUTH_REQUIRED') });
  const result = await h.open();
  expect(result).toEqual({ ok: false, reason: 'agent_not_logged_in' });
});

// cursor-reasoning-efforts US-006: nax-agent-acp's `resolveModelValue` refuses a bare name that matches several ids,
// so a Cursor session is opened with the exact id the last probe discovered, and a keyed pair it cannot resolve is
// refused instead of guessed.
describe('ThreadSessionFactory, exact ACP model variants (US-006)', () => {
  /** The three gpt-5.5 reasoning ids the story quotes, as a Cursor table. */
  const REASONING_IDS = [
    'gpt-5.5[context=272k,reasoning=low]',
    'gpt-5.5[context=272k,reasoning=medium]',
    'gpt-5.5[context=272k,reasoning=high]',
  ];
  function cursorStore(ids: readonly string[] = REASONING_IDS): AcpModelVariantStore {
    const store = createAcpModelVariantStore();
    store.set('cursor', cursorModelVariants(ids));
    return store;
  }
  const acpThread = (backend: Extract<ThreadAssign['backend'], { kind: 'acp' }>) => thread({ backend });

  test('AC-4: a keyed Cursor pair opens the exact variant id and carries no effort', async () => {
    const h = setup({ acpModelVariants: cursorStore() });
    const result = await h.open('job-1', acpThread({ kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' }));
    expect(h.calls.acp).toHaveLength(1);
    expect(h.calls.acp[0]).toEqual({
      agent: 'cursor', allowUnsandboxed: true, inheritEnv: true, model: 'gpt-5.5[context=272k,reasoning=high]',
    });
    expect(h.calls.acp[0]).not.toHaveProperty('effort');
    expect(result.ok).toBe(true);
  });

  test('AC-5: a keyed Cursor model with no effort is refused before any backend is built', async () => {
    // The case an older API leaves behind: it ignored threadAcpModelEfforts and placed the bare name with no effort.
    const h = setup({ acpModelVariants: cursorStore() });
    const result = await h.open('job-1', acpThread({ kind: 'acp', agent: 'cursor', model: 'gpt-5.5' }));
    expect(result).toEqual({ ok: false, reason: 'model_unknown' });
    expect(h.calls.acp).toHaveLength(0);
    expect(h.calls.create).toHaveLength(0);
  });

  test('AC-6: an agent with no table in the store forwards its bare model and effort unchanged', async () => {
    const h = setup({ acpModelVariants: cursorStore() });
    const result = await h.open('job-1', acpThread({ kind: 'acp', agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }));
    expect(h.calls.acp[0]).toEqual({
      agent: 'codex', allowUnsandboxed: true, inheritEnv: true, model: 'gpt-6.3-astra', effort: 'high',
    });
    expect(result.ok).toBe(true);
  });

  test('AC-7: with no store at all a Cursor bare model and effort are forwarded unchanged', async () => {
    const h = setup();
    const result = await h.open('job-1', acpThread({ kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' }));
    expect(h.calls.acp[0]).toEqual({
      agent: 'cursor', allowUnsandboxed: true, inheritEnv: true, model: 'gpt-5.5', effort: 'high',
    });
    expect(result.ok).toBe(true);
  });

  test('AC-15: an empty store falls back to the bare model, and the agent\'s ambiguous-model refusal is a session_error', async () => {
    const { AgentSessionError } = await import('@nathapp/nax-agent');
    const backend = { kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' } as const;
    // Restart before the first probe: the store exists but holds no Cursor table.
    const pending = setup({ acpModelVariants: createAcpModelVariantStore() });
    await pending.open('job-1', acpThread(backend));
    expect(pending.calls.acp[0]).toEqual({
      agent: 'cursor', allowUnsandboxed: true, inheritEnv: true, model: 'gpt-5.5', effort: 'high',
    });
    // The fallback is exactly today's options: nax-agent-acp's own resolveModelValue sees the bare name.
    const withoutStore = setup();
    await withoutStore.open('job-1', acpThread(backend));
    expect(pending.calls.acp[0]).toEqual(withoutStore.calls.acp[0]);

    const refused = setup({
      acpModelVariants: createAcpModelVariantStore(),
      createError: new AgentSessionError('"gpt-5.5" matches several offered models', 'AGENT_SESSION_CAPABILITY_UNSUPPORTED'),
    });
    expect(await refused.open('job-1', acpThread({ kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' }))).toEqual({ ok: false, reason: 'session_error' });
  });

  test('the thread id is validated before the pair is resolved, so a bad id is still a session_error', async () => {
    const h = setup({ acpModelVariants: cursorStore() });
    const result = await h.open('job-1', thread({ threadId: 'bad id!', backend: { kind: 'acp', agent: 'cursor', model: 'gpt-5.5' } }));
    expect(result).toEqual({ ok: false, reason: 'session_error' });
    expect(h.calls.acp).toHaveLength(0);
  });
});

describe('the variables of a session', () => {
  const SENTINEL = 'sentinel-thread-value';
  const env = { DATABASE_URL: SENTINEL, KODA_API_KEY: 'k', NODE_ENV: 'test', NODE_AUTH_TOKEN: 't' };

  test.each(['ask', 'full'] as const)('a %s session gets the variables and none of the forge ones', async (mode) => {
    const h = setup();
    expect(await h.open('job-1', thread({ mode }), undefined, env)).toMatchObject({ ok: true });
    expect(h.calls.native[0]).toMatchObject({ commandEnv: env, stripEnvVars: [...CREDENTIAL_ENV_VARS] });
  });

  test('without variables only the forge ones are removed', async () => {
    const h = setup();
    await h.open('job-1', thread({ mode: 'ask' }), undefined, {});
    expect(h.calls.native[0]).not.toHaveProperty('commandEnv');
    expect(h.calls.native[0]?.stripEnvVars).toEqual([...CREDENTIAL_ENV_VARS]);
  });

  test('a read session gets neither option', async () => {
    const h = setup();
    await h.open('job-1', thread({ mode: 'read' }), undefined, env);
    expect(h.calls.native[0]).not.toHaveProperty('commandEnv');
    expect(h.calls.native[0]).not.toHaveProperty('stripEnvVars');
  });

  test('an external agent never sees a value', async () => {
    const h = setup();
    await h.open('job-1', thread({ mode: 'full', backend: { kind: 'acp', agent: 'claude' } }), undefined, env);
    expect(h.calls.acp).toHaveLength(1);
    expect(JSON.stringify(h.calls.acp)).not.toContain(SENTINEL);
  });

  test('an open that fails answers with a code only, whatever the error says', async () => {
    const h = setup({ createError: new Error(`refused ${SENTINEL}`) });
    const result = await h.open('job-1', thread({ mode: 'full' }), undefined, env);
    expect(result).toEqual({ ok: false, reason: 'session_error' });
  });

  test.each(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'NODE_OPTIONS', 'NAX_ANYTHING', ...CREDENTIAL_ENV_VARS])(
    'koda never grants %s, which nax-agent would refuse',
    (name) => {
      expect(jobVariableNameProblem(name)).toBe('reserved');
    },
  );
});

test('an acting session does not open when the private paths cannot be listed', async () => {
  const h = setup({ privatePaths: async () => { throw new Error('unreadable home'); } });
  expect(await h.open('job-1', thread({ mode: 'full' }))).toEqual({ ok: false, reason: 'session_error' });
  expect(h.calls.create).toHaveLength(0);
});

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

test('a session\'s record folders are the owner\'s alone before its transcript is written', async () => {
  const homeDir = await tmp.make('factory-home');
  expect((await setup({ homeDir }).open()).ok).toBe(true);
  for (const folder of [threadRecordDir(homeDir, 'thread-1'), threadTranscriptDir(homeDir, 'thread-1')]) {
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
  }
});

describe('ThreadSessionFactory and a thread whose record has not moved', () => {
  test('opens no session and leaves the record where it is', async () => {
    const homeDir = await tmp.make('unmoved');
    await mkdir(join(homeDir, 'threads', 'thread-1', 'transcript'), { recursive: true });
    await mkdir(join(homeDir, 'thread-records'));
    await writeFile(threadRecordDir(homeDir, 'thread-1'), 'in the way');
    const context = setup({ homeDir, resume: true });
    const result = await context.open();
    expect(result).toEqual({ ok: false, reason: 'thread records could not be moved' });
    expect(context.calls.create).toEqual([]);
    expect(context.calls.resume).toEqual([]);
  });
});
