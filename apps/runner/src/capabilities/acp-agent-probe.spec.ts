import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentSessionError, type OpenedBackend, type SessionBackend } from '@nathapp/nax-agent';
import type { AcpBackendOptions, LaunchCandidateKind } from '@nathapp/nax-agent-acp/client';
import type { ThreadAcpOffer, ThreadAgent } from '@nathapp/fleet-protocol';
import { waitFor } from '../../test/helpers/wait';
import { ACP_AGENTS, probeAcpAgents, type AcpProbeDeps, type AcpProbeTimers } from './acp-agent-probe';
import { cursorModelVariants } from './acp-model-variants';
import { createAcpModelVariantStore, type AcpModelVariantStore } from './acp-model-variant-store';

/** The probe's workdir only has to exist: every backend in this file is injected and writes nothing. */
const WORKDIR = tmpdir();

/** A frozen stand-in for nax-agent's opened session; `close` is how the probe releases it. */
function openedBackend(input: { capabilities?: Record<string, unknown>; onClose: () => void }): OpenedBackend {
  const handle = { id: 'probe-session', agentName: 'claude' };
  return {
    info: { kind: 'acp:probe', capabilities: input.capabilities ?? {} },
    adapter: {
      openSession: async () => handle,
      sendTurn: async () => {
        throw new Error('the probe never sends a turn');
      },
      closeSession: async () => undefined,
    },
    handle,
    turnOpts: () => ({ interactionHandler: { onInteraction: async () => null } }),
    close: async () => {
      input.onClose();
    },
  };
}

function nameOf(options: AcpBackendOptions): ThreadAgent {
  const name = typeof options.agent === 'string' ? options.agent : options.agent.name;
  if (name !== 'claude' && name !== 'codex' && name !== 'cursor') throw new Error(`unexpected agent ${name}`);
  return name;
}

interface HarnessInput {
  /** The agents the injected launch check finds a candidate for; the rest answer "no candidate". */
  readonly launchable?: readonly ThreadAgent[];
  /** What an opened session reports as `backend.capabilities`. */
  readonly capabilities?: (agent: ThreadAgent) => Record<string, unknown>;
  /** Overrides the open itself (a refusal, a hang); `opened` builds a close-recording session. */
  readonly open?: (agent: ThreadAgent, opened: (agent: ThreadAgent) => OpenedBackend) => Promise<OpenedBackend>;
  readonly timers?: AcpProbeTimers;
  readonly now?: () => Date;
}

function harness(input: HarnessInput = {}) {
  const calls = { launch: [] as ThreadAgent[], backend: [] as AcpBackendOptions[], open: [] as ThreadAgent[], closed: [] as ThreadAgent[], workdirsRemoved: 0 };
  const openedFor = (agent: ThreadAgent): OpenedBackend =>
    openedBackend({ capabilities: input.capabilities?.(agent) ?? {}, onClose: () => calls.closed.push(agent) });
  const deps: AcpProbeDeps = {
    launchCandidate: (agent): LaunchCandidateKind | undefined => {
      calls.launch.push(agent);
      return (input.launchable ?? ACP_AGENTS).includes(agent) ? 'local' : undefined;
    },
    backend: (options): SessionBackend => {
      calls.backend.push(options);
      const name = nameOf(options);
      return {
        kind: `acp:${name}`,
        open: async () => {
          calls.open.push(name);
          return await (input.open?.(name, openedFor) ?? Promise.resolve(openedFor(name)));
        },
      };
    },
    makeWorkdir: async () => ({
      dir: WORKDIR,
      remove: async () => {
        calls.workdirsRemoved += 1;
      },
    }),
    now: input.now ?? (() => new Date('2026-11-22T02:00:00.000Z')),
    ...(input.timers === undefined ? {} : { timers: input.timers }),
  };
  return { deps, calls, openedFor };
}

/** A 20 s deadline the test fires by hand, so no spec waits. */
function fakeTimers() {
  const pending = new Map<number, () => void>();
  const delays: number[] = [];
  let next = 0;
  const timers: AcpProbeTimers = {
    setTimeout: (callback, ms) => {
      delays.push(ms);
      pending.set(next, callback);
      return next++;
    },
    clearTimeout: (handle) => {
      if (typeof handle === 'number') pending.delete(handle);
    },
  };
  return { timers, delays, fire: () => { for (const [handle, callback] of [...pending]) { pending.delete(handle); callback(); } }, get waiting() { return pending.size; } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const offerFor = (offers: readonly ThreadAcpOffer[], agent: ThreadAgent): ThreadAcpOffer | undefined => offers.find((offer) => offer.agent === agent);
const never = (): Promise<OpenedBackend> => new Promise<OpenedBackend>(() => undefined);

describe('probeAcpAgents: launch check (US-002 AC-1)', () => {
  test('AC-1: an agent the launch check cannot start is not launchable and opens no session', async () => {
    const h = harness({ launchable: ['claude', 'cursor'] });
    const offers = await probeAcpAgents(h.deps);
    expect(offerFor(offers, 'codex')).toEqual({ agent: 'codex', launchable: false, loggedIn: null, models: [], efforts: [], checkedAt: '2026-11-22T02:00:00.000Z' });
    expect(h.calls.open).not.toContain('codex');
    expect(h.calls.backend.map(nameOf)).toEqual(['claude', 'cursor']);
  });

  test('every known ACP agent is probed, in report order', async () => {
    const h = harness();
    const offers = await probeAcpAgents(h.deps);
    expect(offers.map((offer) => offer.agent)).toEqual(['claude', 'codex', 'cursor']);
    expect(h.calls.launch).toEqual(['claude', 'codex', 'cursor']);
  });

  test('an npx-only candidate is launchable too', async () => {
    const h = harness({ launchable: ['claude'] });
    const deps: AcpProbeDeps = { ...h.deps, launchCandidate: (agent) => (agent === 'claude' ? 'npx' : undefined) };
    expect(offerFor(await probeAcpAgents(deps), 'claude')).toMatchObject({ launchable: true, loggedIn: true });
  });
});

describe('probeAcpAgents: what a launched agent offers (US-002 AC-2, AC-3, AC-4)', () => {
  test('AC-2: a launchable claude reports its offered models and efforts and the session is closed', async () => {
    const h = harness({ launchable: ['claude'], capabilities: () => ({ offeredModels: ['claude-sonnet-4-5'], offeredEfforts: ['high'] }) });
    const offers = await probeAcpAgents(h.deps);
    expect(offerFor(offers, 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: true, models: ['claude-sonnet-4-5'], efforts: ['high'], checkedAt: '2026-11-22T02:00:00.000Z' });
    expect(h.calls.closed).toEqual(['claude']);
  });

  test('AC-3: an offered model that fails ACP_MODEL_ID_RE is dropped and the valid ones are kept', async () => {
    const tooLong = `m${'x'.repeat(200)}`;
    const h = harness({
      launchable: ['claude'],
      capabilities: () => ({ offeredModels: ['claude-sonnet-4-5', 'bad model!', tooLong, 'gpt-5.5[context=272k,reasoning=medium]'] }),
    });
    expect(offerFor(await probeAcpAgents(h.deps), 'claude')?.models).toEqual(['claude-sonnet-4-5']);
  });

  test('AC-4: at most 32 models and 8 efforts are kept per agent', async () => {
    const models = Array.from({ length: 40 }, (_, i) => `model-${i}`);
    const efforts = Array.from({ length: 12 }, (_, i) => `effort${i}`);
    const h = harness({ launchable: ['claude'], capabilities: () => ({ offeredModels: models, offeredEfforts: efforts }) });
    const claude = offerFor(await probeAcpAgents(h.deps), 'claude');
    expect(claude?.models).toEqual(models.slice(0, 32));
    expect(claude?.efforts).toEqual(efforts.slice(0, 8));
  });

  test('an offered id that is not a string, or a capabilities record without offers, yields empty lists', async () => {
    const h = harness({ launchable: ['claude', 'codex'], capabilities: (agent) => (agent === 'claude' ? { offeredModels: ['ok', 7, null], offeredEfforts: 'high' } : {}) });
    const offers = await probeAcpAgents(h.deps);
    expect(offerFor(offers, 'claude')).toMatchObject({ loggedIn: true, models: ['ok'], efforts: [] });
    expect(offerFor(offers, 'codex')).toMatchObject({ loggedIn: true, models: [], efforts: [] });
  });
});

describe('probeAcpAgents: failures (US-002 AC-5, AC-6, AC-7, AC-15)', () => {
  test('AC-5: AGENT_SESSION_AUTH_REQUIRED from the open is loggedIn false with empty lists', async () => {
    const h = harness({
      launchable: ['cursor'],
      open: async () => {
        throw new AgentSessionError('cursor needs a login', 'AGENT_SESSION_AUTH_REQUIRED');
      },
    });
    const offers = await probeAcpAgents(h.deps);
    expect(offerFor(offers, 'cursor')).toEqual({ agent: 'cursor', launchable: true, loggedIn: false, models: [], efforts: [], checkedAt: '2026-11-22T02:00:00.000Z' });
    expect(h.calls.closed).toEqual([]);
  });

  test('AC-15: a non-authentication probe failure is loggedIn null, and the other agents are still reported', async () => {
    const h = harness({
      launchable: ['claude', 'codex'],
      capabilities: () => ({ offeredModels: ['gpt-5.5'], offeredEfforts: ['low'] }),
      open: async (agent, opened) => {
        if (agent === 'claude') throw new Error('the agent process died during initialize');
        return opened(agent);
      },
    });
    const offers = await probeAcpAgents(h.deps);
    expect(offerFor(offers, 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: null, models: [], efforts: [], checkedAt: '2026-11-22T02:00:00.000Z', lastError: { code: 'error', at: '2026-11-22T02:00:00.000Z' } });
    expect(offerFor(offers, 'codex')).toEqual({ agent: 'codex', launchable: true, loggedIn: true, models: ['gpt-5.5'], efforts: ['low'], checkedAt: '2026-11-22T02:00:00.000Z' });
  });

  test('AC-6: an open that does not settle within 20 s is loggedIn null and the other agents still come back', async () => {
    const clock = fakeTimers();
    const started = deferred<void>();
    const h = harness({
      launchable: ['claude', 'codex'],
      timers: clock.timers,
      capabilities: () => ({ offeredModels: ['gpt-5.5'], offeredEfforts: ['low'] }),
      open: async (agent, opened) => {
        if (agent !== 'claude') return opened(agent);
        started.resolve();
        return await never();
      },
    });
    const running = probeAcpAgents(h.deps);
    await started.promise;
    // Both agents registered their deadline; codex's session settled, so only its probe's timer is cleared.
    await waitFor(() => clock.delays.length === 2 && clock.waiting === 1);
    expect(clock.delays.every((ms) => ms === 20_000)).toBe(true);
    clock.fire();
    const offers = await running;
    expect(offerFor(offers, 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: null, models: [], efforts: [], checkedAt: '2026-11-22T02:00:00.000Z', lastError: { code: 'timeout', at: '2026-11-22T02:00:00.000Z' } });
    expect(offerFor(offers, 'codex')).toMatchObject({ launchable: true, loggedIn: true, models: ['gpt-5.5'] });
    expect(clock.waiting).toBe(0);
  });

  test('AC-7: a session that opens after its timeout is closed when it settles', async () => {
    const clock = fakeTimers();
    const late = deferred<OpenedBackend>();
    const h = harness({ launchable: ['claude'], timers: clock.timers, open: async () => await late.promise });
    const running = probeAcpAgents(h.deps);
    await waitFor(() => clock.waiting === 1);
    clock.fire();
    expect(offerFor(await running, 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: null, models: [], efforts: [], checkedAt: '2026-11-22T02:00:00.000Z', lastError: { code: 'timeout', at: '2026-11-22T02:00:00.000Z' } });
    expect(h.calls.closed).toEqual([]);
    late.resolve(h.openedFor('claude'));
    await waitFor(() => h.calls.closed.length === 1);
    expect(h.calls.closed).toEqual(['claude']);
  });

  test('a launch check that throws is a failed probe, not a false "not installed"', async () => {
    const h = harness();
    const deps: AcpProbeDeps = {
      ...h.deps,
      launchCandidate: (agent) => {
        if (agent === 'codex') throw new Error('PATH unreadable');
        return 'local';
      },
    };
    expect(offerFor(await probeAcpAgents(deps), 'codex')).toMatchObject({ launchable: true });
    expect(h.calls.open).toContain('codex');
  });
});

describe('probeAcpAgents: offer probe time and failure codes (US-002)', () => {
  const at = '2026-11-22T02:00:00.000Z';

  test('AC-1: stamps a successful session offer with checkedAt and no lastError', async () => {
    const h = harness({ launchable: ['claude'] });
    expect(offerFor(await probeAcpAgents(h.deps), 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: true, models: [], efforts: [], checkedAt: at });
  });

  test('AC-2: classifies an open that misses the deadline as timeout', async () => {
    const clock = fakeTimers();
    const started = deferred<void>();
    const h = harness({ launchable: ['claude'], timers: clock.timers, open: async () => { started.resolve(); return await never(); } });
    const running = probeAcpAgents(h.deps);
    await started.promise;
    await waitFor(() => clock.waiting === 1);
    clock.fire();
    expect(offerFor(await running, 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: null, models: [], efforts: [], checkedAt: at, lastError: { code: 'timeout', at } });
  });

  test('AC-3: classifies backend unavailable without exposing its text', async () => {
    const h = harness({ launchable: ['claude'], open: async () => { throw new AgentSessionError('private stderr detail', 'AGENT_SESSION_BACKEND_UNAVAILABLE'); } });
    expect(offerFor(await probeAcpAgents(h.deps), 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: null, models: [], efforts: [], checkedAt: at, lastError: { code: 'unavailable', at } });
  });

  test('AC-4: classifies an arbitrary open error as error without exposing its text', async () => {
    const h = harness({ launchable: ['claude'], open: async () => { throw new Error('boom'); } });
    expect(offerFor(await probeAcpAgents(h.deps), 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: null, models: [], efforts: [], checkedAt: at, lastError: { code: 'error', at } });
  });

  test('AC-5: classifies workdir construction failure as error', async () => {
    const h = harness({ launchable: ['claude'] });
    const deps: AcpProbeDeps = { ...h.deps, makeWorkdir: async () => { throw new Error('workdir failure'); } };
    expect(offerFor(await probeAcpAgents(deps), 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: null, models: [], efforts: [], checkedAt: at, lastError: { code: 'error', at } });
  });

  test('AC-6: keeps auth-required as loggedIn false without a lastError', async () => {
    const h = harness({ launchable: ['claude'], open: async () => { throw new AgentSessionError('login required', 'AGENT_SESSION_AUTH_REQUIRED'); } });
    expect(offerFor(await probeAcpAgents(h.deps), 'claude')).toEqual({ agent: 'claude', launchable: true, loggedIn: false, models: [], efforts: [], checkedAt: at });
  });

  test('AC-7: stamps an unlaunchable offer without a lastError', async () => {
    const h = harness({ launchable: ['claude'] });
    expect(offerFor(await probeAcpAgents(h.deps), 'codex')).toEqual({ agent: 'codex', launchable: false, loggedIn: null, models: [], efforts: [], checkedAt: at });
  });

  test('AC-8: uses the system clock when no now dependency is provided', async () => {
    const h = harness({ launchable: ['claude'] });
    const { now: _now, ...deps } = h.deps;
    const before = Date.now();
    const offer = offerFor(await probeAcpAgents(deps), 'claude');
    const checked = Date.parse(offer?.checkedAt ?? '');
    expect(Number.isNaN(checked)).toBe(false);
    expect(Math.abs(checked - before)).toBeLessThanOrEqual(5_000);
  });
});

describe('probeAcpAgents: the open it builds (US-002 AC-8, AC-9)', () => {
  test('AC-8: the backend factory gets initializeTimeoutMs 20000, unsandboxed and the agent it probes', async () => {
    const h = harness({ launchable: ['claude', 'codex'] });
    await probeAcpAgents(h.deps);
    expect(h.calls.backend).toEqual([
      { agent: 'claude', allowUnsandboxed: true, inheritEnv: true, initializeTimeoutMs: 20_000 },
      { agent: 'codex', allowUnsandboxed: true, inheritEnv: true, initializeTimeoutMs: 20_000 },
    ]);
  });

  test('discovery authenticates with an environment-selected Codex home like thread sessions', async () => {
    const previousHome = process.env['CODEX_HOME'];
    const customHome = join(tmpdir(), 'koda-probe-custom-codex-home');
    const observedHomes: (string | undefined)[] = [];
    const h = harness({ launchable: ['codex'] });
    process.env['CODEX_HOME'] = customHome;
    try {
      const offers = await probeAcpAgents({
        ...h.deps,
        backend: (options) => ({
          kind: 'acp:codex',
          open: async () => {
            // Model the ACP backend's environment policy without starting a real agent or reading credentials.
            const home = options.inheritEnv === true ? process.env['CODEX_HOME'] : undefined;
            observedHomes.push(home);
            if (home !== customHome) throw new AgentSessionError('codex needs a login', 'AGENT_SESSION_AUTH_REQUIRED');
            return h.openedFor('codex');
          },
        }),
      });
      expect(observedHomes).toEqual([customHome]);
      expect(offerFor(offers, 'codex')).toMatchObject({ launchable: true, loggedIn: true });
      expect(h.calls.closed).toEqual(['codex']);
      expect(h.calls.workdirsRemoved).toBe(1);
    } finally {
      if (previousHome === undefined) delete process.env['CODEX_HOME'];
      else process.env['CODEX_HOME'] = previousHome;
    }
  });

  test('AC-9: the opens of two launchable agents start before either resolves', async () => {
    const gates = new Map<ThreadAgent, ReturnType<typeof deferred<OpenedBackend>>>([
      ['claude', deferred<OpenedBackend>()],
      ['codex', deferred<OpenedBackend>()],
    ]);
    const started = deferred<void>();
    const seen: ThreadAgent[] = [];
    const h = harness({
      launchable: ['claude', 'codex'],
      open: async (agent) => {
        seen.push(agent);
        if (seen.length === 2) started.resolve();
        const gate = gates.get(agent);
        if (gate === undefined) throw new Error(`no gate for ${agent}`);
        return await gate.promise;
      },
    });
    const running = probeAcpAgents(h.deps);
    await started.promise;
    expect([...seen].sort()).toEqual(['claude', 'codex']);
    expect(h.calls.closed).toEqual([]);
    for (const [agent, gate] of gates) gate.resolve(h.openedFor(agent));
    const offers = await running;
    expect(offers.filter((offer) => offer.launchable).map((offer) => offer.loggedIn)).toEqual([true, true]);
    expect([...h.calls.closed].sort()).toEqual(['claude', 'codex']);
  });

  test('the probe removes its throwaway workdir once an agent is done, and never creates one for an unlaunchable agent', async () => {
    const h = harness({ launchable: ['claude'] });
    await probeAcpAgents(h.deps);
    expect(h.calls.workdirsRemoved).toBe(1);
  });
});

describe('probeAcpAgents: agent-specific bare model ids (US-003)', () => {
  async function models(agent: ThreadAgent, offeredModels: unknown): Promise<string[]> {
    const h = harness({ launchable: [agent], capabilities: () => ({ offeredModels }) });
    return offerFor(await probeAcpAgents(h.deps), agent)?.models ?? [];
  }

  test('AC-1: Claude drops bracketed model ids', async () => {
    expect(await models('claude', ['claude-sonnet-4-5', 'claude-sonnet-4-5[1m]', 'opus']))
      .toEqual(['claude-sonnet-4-5', 'opus']);
  });

  test('AC-2: Codex drops bracketed ids and de-duplicates bare ids in offer order', async () => {
    expect(await models('codex', ['gpt-6.1-terra', 'gpt-6.1-terra[low]', 'gpt-6.1-terra[high]', 'gpt-6-luna', 'gpt-6-luna']))
      .toEqual(['gpt-6.1-terra', 'gpt-6-luna']);
  });

  test('AC-3: Cursor keeps unique bare names after removing one trailing options group', async () => {
    expect(await models('cursor', ['default[]', 'grok-4.7[context=256k,fast=true]', 'composer-2.5[fast=true]', 'composer-2.5[fast=false]', 'gemini-3.1-pro']))
      .toEqual(['default', 'grok-4.7', 'gemini-3.1-pro']);
  });

  test('AC-4: Cursor drops ambiguous names shared by bare and configured ids', async () => {
    expect(await models('cursor', ['gemini-3.1-pro', 'gemini-3.1-pro[reasoning_effort=high]', 'gpt-5.5[a=1]']))
      .toEqual(['gpt-5.5']);
  });

  test('AC-5: the 32-model cap applies after Codex bracketed ids are removed', async () => {
    const ids = Array.from({ length: 40 }, (_, index) => `model-${index}`);
    const offered = ids.flatMap((id) => [id, `${id}[low]`]);
    expect(await models('codex', offered)).toEqual(ids.slice(0, 32));
  });

  test('AC-6: Claude filters invalid bare ids while keeping valid ones', async () => {
    expect(await models('claude', ['claude-sonnet-4-5', 'claude-sonnet-4-5[1m]', 'bad model!']))
      .toEqual(['claude-sonnet-4-5']);
  });

  test('AC-7: Codex efforts remain unchanged alongside normalized model ids', async () => {
    const h = harness({
      launchable: ['codex'],
      capabilities: () => ({ offeredModels: ['gpt-6.1-terra', 'gpt-6.1-terra[low]'], offeredEfforts: ['low', 'high'] }),
    });
    expect(offerFor(await probeAcpAgents(h.deps), 'codex')).toMatchObject({ models: ['gpt-6.1-terra'], efforts: ['low', 'high'] });
  });

  test('US-004 AC-12: Cursor offers a model with distinct reasoning variants', async () => {
    const h = harness({
      launchable: ['cursor'],
      capabilities: () => ({ offeredModels: [
        'gpt-5.5[context=272k,reasoning=low]',
        'gpt-5.5[context=272k,reasoning=medium]',
        'gpt-5.5[context=272k,reasoning=high]',
      ] }),
    });
    expect(offerFor(await probeAcpAgents(h.deps), 'cursor')?.models).toContain('gpt-5.5');
  });

  test('US-004 AC-13: preserves the fast-mode pair with no reasoning key', async () => {
    const h = harness({ launchable: ['cursor'], capabilities: () => ({ offeredModels: [
      'default[]', 'grok-4.7[context=256k,fast=true]', 'composer-2.5[fast=true]', 'composer-2.5[fast=false]', 'gemini-3.1-pro',
    ] }) });
    expect(offerFor(await probeAcpAgents(h.deps), 'cursor')?.models).toEqual(['default', 'grok-4.7', 'gemini-3.1-pro']);
  });

  test('US-004 AC-14: reasoning_effort settings do not count as reasoning variants', async () => {
    const h = harness({ launchable: ['cursor'], capabilities: () => ({ offeredModels: [
      'gemini-3.1-pro', 'gemini-3.1-pro[reasoning_effort=high]', 'gpt-5.5[a=1]',
    ] }) });
    expect(offerFor(await probeAcpAgents(h.deps), 'cursor')?.models).toEqual(['gpt-5.5']);
  });
});

describe('probeAcpAgents: Cursor variant store lifecycle (US-005)', () => {
  /** The three gpt-5.5 reasoning ids the story quotes. */
  const REASONING_IDS = [
    'gpt-5.5[context=272k,reasoning=low]',
    'gpt-5.5[context=272k,reasoning=medium]',
    'gpt-5.5[context=272k,reasoning=high]',
  ];
  const CURSOR_EFFORTS = { cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } };

  /**
   * A real store behind a write log. The log is what makes AC-12 and AC-13 say "the probe left the store alone" and
   * not merely "the table happens to look the same": a clear that a later set undoes would still show up here.
   */
  function spyStore() {
    const inner = createAcpModelVariantStore();
    const calls: string[] = [];
    const store: AcpModelVariantStore = {
      set: (agent, table) => {
        calls.push(`set:${agent}`);
        inner.set(agent, table);
      },
      clear: (agent) => {
        calls.push(`clear:${agent}`);
        inner.clear(agent);
      },
      efforts: () => inner.efforts(),
      resolve: (agent, model, effort) => inner.resolve(agent, model, effort),
    };
    return { store, calls, inner };
  }

  /** The spy as an earlier logged-in Cursor probe would have left it (seeded directly, so the log starts empty). */
  function storeWithCursor() {
    const spy = spyStore();
    spy.inner.set('cursor', cursorModelVariants(REASONING_IDS));
    return spy;
  }

  test('AC-9: a logged-in Cursor session writes its variant table into the injected store', async () => {
    const spy = spyStore();
    const h = harness({ launchable: ['cursor'], capabilities: () => ({ offeredModels: REASONING_IDS, offeredEfforts: [] }) });
    await probeAcpAgents({ ...h.deps, variants: spy.store });
    expect(spy.calls).toEqual(['set:cursor']);
    expect(spy.store.efforts()).toEqual(CURSOR_EFFORTS);
  });

  test('AC-10: a Cursor open that fails with auth required clears the earlier table', async () => {
    const spy = storeWithCursor();
    const h = harness({
      launchable: ['cursor'],
      open: async () => {
        throw new AgentSessionError('cursor needs a login', 'AGENT_SESSION_AUTH_REQUIRED');
      },
    });
    const offers = await probeAcpAgents({ ...h.deps, variants: spy.store });
    expect(offerFor(offers, 'cursor')).toMatchObject({ launchable: true, loggedIn: false });
    expect(spy.calls).toEqual(['clear:cursor']);
    expect(spy.store.efforts()).toEqual({});
    expect(spy.store.efforts().cursor).toBeUndefined();
  });

  test('AC-11: a launch check reporting Cursor not launchable clears the earlier table', async () => {
    const spy = storeWithCursor();
    const h = harness({ launchable: ['claude', 'codex'] });
    const offers = await probeAcpAgents({ ...h.deps, variants: spy.store });
    expect(offerFor(offers, 'cursor')).toMatchObject({ launchable: false, loggedIn: null });
    expect(spy.calls).toEqual(['clear:cursor']);
    expect(spy.store.efforts()).toEqual({});
    expect(spy.store.efforts().cursor).toBeUndefined();
  });

  test('AC-12: a timed-out Cursor probe keeps the earlier table', async () => {
    const spy = storeWithCursor();
    const clock = fakeTimers();
    const started = deferred<void>();
    const h = harness({
      launchable: ['cursor'],
      timers: clock.timers,
      open: async () => {
        started.resolve();
        return await never();
      },
    });
    const running = probeAcpAgents({ ...h.deps, variants: spy.store });
    await started.promise;
    await waitFor(() => clock.waiting === 1);
    clock.fire();
    const offers = await running;
    expect(offerFor(offers, 'cursor')).toMatchObject({ launchable: true, loggedIn: null, lastError: { code: 'timeout', at: '2026-11-22T02:00:00.000Z' } });
    // A timeout is a probe miss, not a verdict: the store is not written at all.
    expect(spy.calls).toEqual([]);
    expect(spy.store.efforts()).toEqual(CURSOR_EFFORTS);
    expect(spy.store.resolve('cursor', 'gpt-5.5', 'high')).toEqual({ kind: 'exact', id: 'gpt-5.5[context=272k,reasoning=high]' });
  });

  test('AC-13: a Cursor probe that errors keeps the earlier table', async () => {
    const spy = storeWithCursor();
    const h = harness({ launchable: ['cursor'], open: async () => { throw new Error('boom'); } });
    const offers = await probeAcpAgents({ ...h.deps, variants: spy.store });
    expect(offerFor(offers, 'cursor')).toMatchObject({ launchable: true, loggedIn: null, lastError: { code: 'error', at: '2026-11-22T02:00:00.000Z' } });
    expect(spy.calls).toEqual([]);
    expect(spy.store.efforts()).toEqual(CURSOR_EFFORTS);
    expect(spy.store.resolve('cursor', 'gpt-5.5', 'high')).toEqual({ kind: 'exact', id: 'gpt-5.5[context=272k,reasoning=high]' });
  });

  test('AC-14: a caller that omits the store still gets the Cursor offer unchanged', async () => {
    const capabilities = () => ({ offeredModels: ['composer-1[]'], offeredEfforts: [] });
    const withoutStore = offerFor(await probeAcpAgents(harness({ launchable: ['cursor'], capabilities }).deps), 'cursor');
    expect(withoutStore).toEqual({
      agent: 'cursor', launchable: true, loggedIn: true, models: ['composer-1'], efforts: [], checkedAt: '2026-11-22T02:00:00.000Z',
    });
    // The injected store is the only difference: the offer is the same, and the store took the table.
    const spy = spyStore();
    const withStore = offerFor(await probeAcpAgents({ ...harness({ launchable: ['cursor'], capabilities }).deps, variants: spy.store }), 'cursor');
    expect(withStore).toEqual(withoutStore);
    expect(spy.calls).toEqual(['set:cursor']);
  });

  test('a successful singleton-only Cursor probe replaces an earlier multi-variant table', async () => {
    const spy = storeWithCursor();
    const h = harness({ launchable: ['cursor'], capabilities: () => ({ offeredModels: ['composer-1[]'], offeredEfforts: [] }) });
    await probeAcpAgents({ ...h.deps, variants: spy.store });
    expect(spy.calls).toEqual(['set:cursor']);
    expect(spy.store.efforts()).toEqual({});
    expect(spy.store.resolve('cursor', 'gpt-5.5', 'high')).toEqual({ kind: 'unlisted' });
  });

  test('the Cursor offer keeps the efforts nax reports, never a union of the variant keys', async () => {
    const spy = spyStore();
    const h = harness({ launchable: ['cursor'], capabilities: () => ({ offeredModels: REASONING_IDS, offeredEfforts: [] }) });
    const offers = await probeAcpAgents({ ...h.deps, variants: spy.store });
    expect(offerFor(offers, 'cursor')?.efforts).toEqual([]);
    expect(offerFor(offers, 'cursor')?.models).toEqual(['gpt-5.5']);
  });
});
