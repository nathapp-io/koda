import type { RunnerCapabilities } from '../common/protocol';
import type { BoardRunner } from './credential-board';
import { buildModelProviders, isToolProvider } from './model-providers';

const capabilities = (overrides: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  credentials: [], profiles: {}, providerVault: false, ...overrides,
} as RunnerCapabilities);
const runner = (overrides: Partial<BoardRunner> & Pick<BoardRunner, 'capabilities'>): BoardRunner => ({
  id: 'runner-1', name: 'Runner', enabled: true, online: true, lastSeenAt: null, ...overrides,
});
const ids = (result: ReturnType<typeof buildModelProviders>) => result.providers.map(({ providerId }) => providerId);
const provider = (result: ReturnType<typeof buildModelProviders>, id: string) => result.providers.find(({ providerId }) => providerId === id);

describe('isToolProvider', () => {
  it('AC-1: identifies MCP providers', () => expect(isToolProvider('mcp-github')).toBe(true));
  it('AC-2: identifies web search backends', () => expect(isToolProvider('searxng')).toBe(true));
  it('AC-3: excludes model providers', () => expect(isToolProvider('anthropic')).toBe(false));
});

describe('buildModelProviders', () => {
  it('AC-4: unions sorted runner and koda model providers while excluding tools', () => {
    const result = buildModelProviders([runner({ capabilities: capabilities({
      credentials: [{ providerId: 'anthropic', available: true, stored: null, ambient: false }],
      profiles: { coding: { protocol: 'native', providers: ['openai'], sandbox: false } },
    }) })], new Set(['deepseek', 'mcp-github', 'tavily']));
    expect(ids(result)).toEqual(['anthropic', 'deepseek', 'openai']);
  });
  it('AC-5: includes providers reported by offline runners', () => {
    const result = buildModelProviders([runner({ online: false, capabilities: capabilities({ credentials: [{ providerId: 'anthropic', available: true, stored: null, ambient: false }] }) })], new Set());
    expect(ids(result)).toContain('anthropic');
  });
  it('AC-6: offline credentials do not count as a login', () => {
    const result = buildModelProviders([runner({ online: false, capabilities: capabilities({ credentials: [{ providerId: 'anthropic', available: true, stored: null, ambient: false }] }) })], new Set());
    expect(provider(result, 'anthropic')?.runnerLogin).toBe(false);
  });
  it('AC-7: counts an available login on a usable runner', () => {
    const result = buildModelProviders([runner({ capabilities: capabilities({ credentials: [{ providerId: 'anthropic', available: true, stored: null, ambient: false }] }) })], new Set());
    expect(provider(result, 'anthropic')?.runnerLogin).toBe(true);
  });
  it('AC-8: does not count an unavailable credential', () => {
    const result = buildModelProviders([runner({ capabilities: capabilities({ credentials: [{ providerId: 'anthropic', available: false, stored: null, ambient: false }] }) })], new Set());
    expect(provider(result, 'anthropic')?.runnerLogin).toBe(false);
  });
  it('AC-9: counts available OAuth even when the stored token is expired', () => {
    const result = buildModelProviders([runner({ capabilities: capabilities({ credentials: [{ providerId: 'anthropic', available: true, stored: { kind: 'oauth', expired: true }, ambient: false }] }) })], new Set());
    expect(provider(result, 'anthropic')?.runnerLogin).toBe(true);
  });
  it('AC-10: ignores unreadable capabilities when building provider inventory', () => {
    const result = buildModelProviders([runner({ capabilities: null })], new Set());
    expect(result.providers).toEqual([]);
  });
  it('AC-11: counts only usable vault runners', () => {
    const result = buildModelProviders([
      runner({ capabilities: capabilities({ providerVault: true }) }),
      runner({ id: 'runner-2', online: false, capabilities: capabilities({ providerVault: true }) }),
    ], new Set());
    expect(result.vaultRunners).toBe(1);
  });
  it('AC-12: model is available through a key and a usable vault runner', () => {
    const result = buildModelProviders([runner({ capabilities: capabilities({ providerVault: true }) })], new Set(['anthropic']));
    expect(result.modelAvailable).toBe(true);
  });
  it('AC-13: a key without a usable vault runner is not available', () => {
    const result = buildModelProviders([runner({ online: false, capabilities: capabilities({ providerVault: true }) })], new Set(['anthropic']));
    expect(result.modelAvailable).toBe(false);
  });
  it('AC-14: a runner login makes the model available without a vault', () => {
    const result = buildModelProviders([runner({ capabilities: capabilities({ credentials: [{ providerId: 'anthropic', available: true, stored: null, ambient: false }] }) })], new Set());
    expect(result.vaultRunners).toBe(0);
    expect(result.modelAvailable).toBe(true);
  });
  it('AC-15: enabled, online runners with unreadable capabilities are not usable', () => {
    const result = buildModelProviders([runner({ capabilities: null })], new Set(['anthropic']));
    expect(result.vaultRunners).toBe(0);
  });
});
