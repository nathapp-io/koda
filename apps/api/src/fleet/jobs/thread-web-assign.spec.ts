import type { RunnerCapabilities } from '../common/protocol';
import type { ThreadAssign } from '../common/thread-jobs';
import { withThreadWeb } from './thread-web-assign';

const thread = (overrides: Partial<ThreadAssign> = {}): ThreadAssign => ({
  threadId: 'thread-1', action: 'SESSION', kind: 'REPO', feature: 'feature', resume: false,
  instructions: '', backend: { kind: 'native', model: 'm1' }, skills: [], initialMessage: null, ...overrides,
});
const incapable: RunnerCapabilities = {
  nax: { version: '1', protocols: ['native'] }, sandbox: { available: true, probedAt: '2026-10-01T00:00:00.000Z' }, profiles: {}, credentials: [],
  tools: { git: true, gh: true, glab: true }, executors: ['host'],
};
const capable: RunnerCapabilities = { ...incapable, threadWeb: true };
const projectWeb = (webSearchBackend: string | null, webSearchBaseUrl: string | null = null) => ({
  webEnabled: true, webSearchBackend, webSearchBaseUrl,
});

describe('withThreadWeb', () => {
  it('AC-1: attaches tavily search to a native SESSION REPO thread', () => {
    expect(withThreadWeb(thread(), capable, projectWeb('tavily'))?.web).toEqual({ search: { backend: 'tavily' } });
  });
  it('AC-2: attaches tavily search to a native SESSION PROJECT thread', () => {
    expect(withThreadWeb(thread({ kind: 'PROJECT' }), capable, projectWeb('tavily'))?.web).toEqual({ search: { backend: 'tavily' } });
  });
  it('AC-3: attaches an empty web block when the backend is null', () => {
    expect(withThreadWeb(thread(), capable, projectWeb(null))?.web).toEqual({});
  });
  it('AC-4: includes the base URL only for searxng', () => {
    expect(withThreadWeb(thread(), capable, projectWeb('searxng', 'http://searx.lan:8080'))?.web)
      .toEqual({ search: { backend: 'searxng', baseUrl: 'http://searx.lan:8080' } });
  });
  it('AC-5: leaves searxng without a base URL fetch-only', () => {
    expect(withThreadWeb(thread(), capable, projectWeb('searxng'))?.web).toEqual({});
  });
  it('AC-6: omits a stored base URL for exa', () => {
    expect(withThreadWeb(thread(), capable, projectWeb('exa', 'http://ignored.invalid'))?.web).toEqual({ search: { backend: 'exa' } });
  });
  it('AC-7: leaves an unknown stored backend fetch-only', () => {
    expect(withThreadWeb(thread(), capable, projectWeb('google'))?.web).toEqual({});
  });
  it('AC-8: returns the thread unchanged without threadWeb capability', () => {
    const input = thread();
    expect(withThreadWeb(input, incapable, projectWeb('tavily'))).toBe(input);
  });
  it('AC-9: returns the thread unchanged when project web is disabled', () => {
    const input = thread();
    expect(withThreadWeb(input, capable, { ...projectWeb('tavily'), webEnabled: false })).toBe(input);
  });
  it('AC-10: returns the thread unchanged for missing project settings', () => {
    const input = thread();
    expect(withThreadWeb(input, capable, null)).toBe(input);
  });
  it('AC-11: returns an ACP thread unchanged', () => {
    const input = thread({ backend: { kind: 'acp', agent: 'claude' } });
    expect(withThreadWeb(input, capable, projectWeb('tavily'))).toBe(input);
  });
  it('AC-12: returns a WORKSPACE thread unchanged', () => {
    const input = thread({ kind: 'WORKSPACE' });
    expect(withThreadWeb(input, capable, projectWeb('tavily'))).toBe(input);
  });
  it('AC-13: returns a PUBLISH thread unchanged', () => {
    const input = thread({ action: 'PUBLISH' });
    expect(withThreadWeb(input, capable, projectWeb('tavily'))).toBe(input);
  });
});
