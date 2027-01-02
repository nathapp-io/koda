import { KODA_TOOL_LIMITS } from '@nathapp/fleet-protocol';
import { CapabilityValidationError, parseAcpModelEfforts, parseAcpOffers, parseCapabilitiesCore, parseNativeCatalog } from './capabilities-core';

const valid = {
  nax: { version: '0.83.0', protocols: ['native', 'acp'] },
  sandbox: { available: true, probedAt: '2026-09-30T00:00:00.000Z' },
  profiles: { native: { protocol: 'native', providers: ['deepseek'], sandbox: true } },
  credentials: [{ providerId: 'deepseek', available: true, stored: { kind: 'api-key', expired: false }, ambient: false }],
  tools: { git: true, gh: true, glab: false },
  executors: ['host'],
};

/** Returns what parseCapabilitiesCore threw, so the assertion reads the error rather than the message text. */
function rejection(raw: unknown): unknown {
  try {
    parseCapabilitiesCore(raw);
  } catch (err) {
    return err;
  }
  throw new Error('expected parseCapabilitiesCore to throw');
}

const models = (count: number): string[] => Array.from({ length: count }, (_, i) => `model-${i}`);

describe('parseAcpModelEfforts (cursor-reasoning-efforts US-001)', () => {
  it('AC-1: keeps a valid per-model effort map', () => {
    expect(parseAcpModelEfforts({ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } })).toEqual({ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } });
  });

  it('AC-2: returns null when absent', () => {
    expect(parseAcpModelEfforts(undefined)).toBeNull();
  });

  it('AC-3: rejects an unrecognized agent', () => {
    expect(parseAcpModelEfforts({ gemini: { 'gpt-5.5': ['low'] } })).toBeNull();
  });

  it('review M3: drops only an unrecognized agent and keeps the others', () => {
    expect(parseAcpModelEfforts({ gemini: { 'gpt-5.5': ['low'] }, cursor: { 'gpt-5.5': ['low'] } })).toEqual({ cursor: { 'gpt-5.5': ['low'] } });
  });

  it('AC-4: rejects more than 32 models per agent', () => {
    const modelEfforts = Object.fromEntries(models(33).map((model) => [model, ['low']]));
    expect(parseAcpModelEfforts({ cursor: modelEfforts })).toBeNull();
  });

  it('AC-5: rejects an empty effort list', () => {
    expect(parseAcpModelEfforts({ cursor: { 'gpt-5.5': [] } })).toBeNull();
  });

  it('AC-6: rejects more than 8 efforts', () => {
    expect(parseAcpModelEfforts({ cursor: { 'gpt-5.5': Array.from({ length: 9 }, (_, index) => `e${index}`) } })).toBeNull();
  });

  it('AC-7: rejects duplicate efforts', () => {
    expect(parseAcpModelEfforts({ cursor: { 'gpt-5.5': ['low', 'low'] } })).toBeNull();
  });

  it('review M3: drops only the malformed model and keeps its valid siblings', () => {
    const value = { cursor: { 'gpt-5.5': ['low', 'high'], ' bad id': ['low'], 'gpt-6': ['Low!'], 'gpt-7': [] } };
    expect(parseAcpModelEfforts(value)).toEqual({ cursor: { 'gpt-5.5': ['low', 'high'] } });
  });

  it('review M3: reports each dropped entry by name', () => {
    const dropped: string[] = [];
    parseAcpModelEfforts({ gemini: {}, cursor: { 'gpt-5.5': ['low'], 'gpt-6': ['low', 'low'] } }, (what) => dropped.push(what));
    expect(dropped).toEqual(['threadAcpModelEfforts.gemini', 'threadAcpModelEfforts.cursor.gpt-6']);
  });

  it('AC-8: rejects malformed effort names', () => {
    expect(parseAcpModelEfforts({ cursor: { 'gpt-5.5': ['Low!'] } })).toBeNull();
  });

  it('AC-9: rejects malformed model ids', () => {
    expect(parseAcpModelEfforts({ cursor: { ' bad id': ['low'] } })).toBeNull();
  });

  it('AC-10: rejects an empty map', () => {
    expect(parseAcpModelEfforts({})).toBeNull();
  });

  it('AC-11: rejects an agent with no models', () => {
    expect(parseAcpModelEfforts({ cursor: {} })).toBeNull();
  });

  it('AC-12/13: drops a malformed map alone while retaining threadBackends', () => {
    const threadBackends = { native: ['m1'], acp: ['cursor'] };
    const parsed = parseCapabilitiesCore({ ...valid, threadBackends, threadAcpModelEfforts: { cursor: { 'gpt-5.5': [] } } });
    expect(parsed).not.toHaveProperty('threadAcpModelEfforts');
    expect(parsed.threadBackends).toEqual(threadBackends);
  });

  it('AC-14: retains a valid map in parsed capabilities', () => {
    const threadAcpModelEfforts = { cursor: { 'gpt-5.5': ['low', 'high'] } };
    expect(parseCapabilitiesCore({ ...valid, threadAcpModelEfforts }).threadAcpModelEfforts).toEqual(threadAcpModelEfforts);
  });

  it('omits threadAcpModelEfforts when older reports do not include the field', () => {
    const parsed = parseCapabilitiesCore({ ...valid, threadBackends: { native: ['m1'], acp: ['cursor'] } });
    expect(parsed).not.toHaveProperty('threadAcpModelEfforts');
    expect(parsed.threadBackends).toEqual({ native: ['m1'], acp: ['cursor'] });
  });
});

describe('parseCapabilitiesCore threadMcpOAuth (thread-mcp-oauth US-001)', () => {
  it('AC-1: keeps threadMcpOAuth true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadMcpOAuth: true })).toHaveProperty('threadMcpOAuth', true);
  });
  it('AC-2: omits threadMcpOAuth when absent', () => {
    expect(parseCapabilitiesCore(valid)).not.toHaveProperty('threadMcpOAuth');
  });
  it('AC-3: refuses threadMcpOAuth false', () => {
    const err = rejection({ ...valid, threadMcpOAuth: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadMcpOAuth' });
  });
});

describe('parseCapabilitiesCore threadMcpComposer (thread-mcp-composer US-001)', () => {
  it('AC-5: keeps threadMcpComposer when exactly true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadMcpComposer: true })).toHaveProperty('threadMcpComposer', true);
  });

  it('AC-6: omits threadMcpComposer when absent', () => {
    const parsed = parseCapabilitiesCore(valid);
    expect(parsed).not.toHaveProperty('threadMcpComposer');
    expect(parseCapabilitiesCore({ ...valid, threadMcpComposer: true })).toHaveProperty('threadMcpComposer', true);
  });

  it("AC-7: rejects threadMcpComposer: 'yes' naming threadMcpComposer", () => {
    const err = rejection({ ...valid, threadMcpComposer: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadMcpComposer' });
  });
});

describe('parseCapabilitiesCore threadImages (thread-images US-001)', () => {
  it('AC-3: keeps threadImages when exactly true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadImages: true })).toHaveProperty('threadImages', true);
  });

  it('AC-4: omits threadImages when absent', () => {
    const parsed = parseCapabilitiesCore(valid);
    expect(parsed).not.toHaveProperty('threadImages');
    expect(parseCapabilitiesCore({ ...valid, threadImages: true })).toHaveProperty('threadImages', true);
  });

  it("AC-5: rejects threadImages: 'yes' naming threadImages", () => {
    const err = rejection({ ...valid, threadImages: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadImages' });
  });
});

describe('parseCapabilitiesCore threadWeb (thread-web-tools US-001)', () => {
  it('AC-3: keeps threadWeb when exactly true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadWeb: true })).toHaveProperty('threadWeb', true);
  });

  it('AC-4: omits threadWeb when absent', () => {
    const parsed = parseCapabilitiesCore(valid);
    expect(parsed).not.toHaveProperty('threadWeb');
    expect(parseCapabilitiesCore({ ...valid, threadWeb: true })).toHaveProperty('threadWeb', true);
  });

  it("AC-5: rejects threadWeb: 'yes' naming threadWeb", () => {
    const err = rejection({ ...valid, threadWeb: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadWeb' });
  });
});

describe('thread native catalog (US-001)', () => {
  it('AC-1: keeps a valid top-level threadNativeCatalog', () => {
    const models = ['openai/gpt-5', 'zai/glm-5'];
    expect(parseCapabilitiesCore({ ...valid, threadNativeCatalog: models }).threadNativeCatalog).toEqual(models);
  });

  it('AC-2: omits threadNativeCatalog when absent', () => {
    expect(parseCapabilitiesCore(valid)).not.toHaveProperty('threadNativeCatalog');
  });

  it('AC-3: drops a non-array catalog without throwing', () => {
    expect(parseCapabilitiesCore({ ...valid, threadNativeCatalog: 'openai/gpt-5' })).not.toHaveProperty('threadNativeCatalog');
  });

  it('AC-4: rejects more than 256 distinct ids', () => {
    const ids = Array.from({ length: 257 }, (_, i) => `model-${i}`);
    expect(parseNativeCatalog(ids)).toBeNull();
  });

  it('AC-5 (review M3): drops an invalid model id and keeps the rest', () => {
    expect(parseNativeCatalog(['openai/gpt-5', 'bad id'])).toEqual(['openai/gpt-5']);
  });

  it('AC-6 (review M3): keeps the first of duplicate ids', () => {
    expect(parseNativeCatalog(['openai/gpt-5', 'openai/gpt-5'])).toEqual(['openai/gpt-5']);
  });

  it('review M3: a catalog with no valid id is dropped, and the drops are reported', () => {
    const dropped: string[] = [];
    expect(parseNativeCatalog(['bad id', 7], (what) => dropped.push(what))).toBeNull();
    expect(dropped).toEqual(['threadNativeCatalog[0]', 'threadNativeCatalog[1]']);
  });

  it('review F-low: a whole field dropped is reported too', () => {
    const dropped: string[] = [];
    parseCapabilitiesCore({ ...valid, threadNativeCatalog: 'x', threadAcpModelEfforts: {} }, (what) => dropped.push(what));
    expect(dropped).toEqual(['threadNativeCatalog', 'threadAcpModelEfforts']);
  });

  it('review M3: parseCapabilitiesCore hands its drop reporter to both maps', () => {
    const dropped: string[] = [];
    parseCapabilitiesCore({ ...valid, threadNativeCatalog: ['ok/m', 'bad id'], threadAcpModelEfforts: { cursor: { 'x y': ['low'] } } }, (what) => dropped.push(what));
    expect(dropped).toEqual(['threadNativeCatalog[1]', 'threadAcpModelEfforts.cursor.x y', 'threadAcpModelEfforts']);
  });

  it('AC-7: rejects an empty catalog', () => {
    expect(parseNativeCatalog([])).toBeNull();
  });

  it('AC-8: drops a malformed catalog while retaining valid threadBackends', () => {
    const parsed = parseCapabilitiesCore({ ...valid, threadNativeCatalog: ['bad id'], threadBackends: { native: ['openai/gpt-5'], acp: [] } });
    expect(parsed.threadBackends?.native).toEqual(['openai/gpt-5']);
    expect(parsed).not.toHaveProperty('threadNativeCatalog');
  });
});

describe('parseCapabilitiesCore threadBackends (US-001)', () => {
  it('AC-4: keeps threadModes only when exactly true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadModes: true })).toHaveProperty('threadModes', true);
    for (const threadModes of ['yes', false, 1, null]) expect(parseCapabilitiesCore({ ...valid, threadModes })).not.toHaveProperty('threadModes');
  });
  it('US-001: keeps a valid threadBackends report', () => {
    const parsed = parseCapabilitiesCore({ ...valid, threadBackends: { native: ['deepseek-v3'], acp: ['claude'] } });
    expect(parsed.threadBackends).toEqual({ native: ['deepseek-v3'], acp: ['claude'] });
  });

  it('US-001: omits the threadBackends key when the report has none', () => {
    const parsed = parseCapabilitiesCore(valid);
    expect(parsed).not.toHaveProperty('threadBackends');
  });

  it('US-001: refuses 33 distinct native model ids (cap is 32)', () => {
    const err = rejection({ ...valid, threadBackends: { native: models(33), acp: [] } });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadBackends' });
  });

  it('US-001: accepts exactly 32 distinct native model ids (boundary)', () => {
    const parsed = parseCapabilitiesCore({ ...valid, threadBackends: { native: models(32), acp: [] } });
    expect(parsed.threadBackends?.native).toHaveLength(32);
  });

  it('US-001: refuses an acp agent outside claude and codex', () => {
    const err = rejection({ ...valid, threadBackends: { native: [], acp: ['gemini'] } });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadBackends' });
  });

  it('US-001: refuses a native model id with a space', () => {
    const err = rejection({ ...valid, threadBackends: { native: ['bad model'], acp: [] } });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadBackends' });
  });

  it('US-001: refuses a threadBackends object with an extra key', () => {
    const err = rejection({ ...valid, threadBackends: { native: [], acp: [], other: [] } });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadBackends' });
  });

  it('US-001: refuses duplicate native model ids', () => {
    const err = rejection({ ...valid, threadBackends: { native: ['m1', 'm1'], acp: [] } });
    expect(err).toMatchObject({ reason: 'threadBackends' });
  });

  it('US-001: refuses duplicate acp agents', () => {
    const err = rejection({ ...valid, threadBackends: { native: [], acp: ['claude', 'claude'] } });
    expect(err).toMatchObject({ reason: 'threadBackends' });
  });

  it('US-001: refuses a threadBackends object missing acp', () => {
    const err = rejection({ ...valid, threadBackends: { native: [] } });
    expect(err).toMatchObject({ reason: 'threadBackends' });
  });

  it('US-001: refuses a non-object threadBackends', () => {
    const err = rejection({ ...valid, threadBackends: ['claude'] });
    expect(err).toMatchObject({ reason: 'threadBackends' });
  });
});

/** One ACP discovery offer as the runner reports it; `over` makes a single field malformed. */
const offer = (over: Record<string, unknown> = {}) => ({
  agent: 'cursor', launchable: true, loggedIn: true, models: ['gpt-5.5[context=272k,reasoning=medium]'], efforts: ['high'], ...over,
});

/** Parses a report whose threadBackends carries `acpOffers`, and answers the parsed backends. */
const parsedWith = (acpOffers: unknown, over: Record<string, unknown> = {}) =>
  parseCapabilitiesCore({ ...valid, threadBackends: { native: ['m1'], acp: ['cursor'], acpOffers, ...over } }).threadBackends;

describe('parseCapabilitiesCore ACP agents on threadBackends (thread-agents-modes US-001)', () => {
  it('US-001 AC-1: accepts checkedAt on an offer', () => {
    expect(parseAcpOffers([offer({ checkedAt: '2026-11-22T02:00:00.000Z' })])?.[0].checkedAt).toBe('2026-11-22T02:00:00.000Z');
  });

  it('US-001 AC-2: accepts a timeout lastError on an offer', () => {
    const lastError = { code: 'timeout', at: '2026-11-22T02:00:00.000Z' } as const;
    expect(parseAcpOffers([offer({ loggedIn: null, lastError })])?.[0].lastError).toEqual(lastError);
  });

  it.each(['unavailable', 'error'] as const)('US-001 AC-3: accepts lastError code %s', (code) => {
    expect(parseAcpOffers([offer({ lastError: { code, at: '2026-11-22T02:00:00.000Z' } })])?.[0].lastError?.code).toBe(code);
  });

  it('US-001 AC-4: rejects an unknown lastError code', () => {
    expect(parseAcpOffers([offer({ lastError: { code: 'timeout', at: '2026-11-22T02:00:00.000Z' } })])).not.toBeNull();
    expect(parseAcpOffers([offer({ lastError: { code: 'oops', at: '2026-11-22T02:00:00.000Z' } })])).toBeNull();
  });

  it('US-001 AC-5: rejects additional lastError fields', () => {
    expect(parseAcpOffers([offer({ lastError: { code: 'timeout', at: '2026-11-22T02:00:00.000Z' } })])).not.toBeNull();
    expect(parseAcpOffers([offer({ lastError: { code: 'timeout', at: '2026-11-22T02:00:00.000Z', detail: 'x' } })])).toBeNull();
  });

  it.each([
    ['invalid text', 'not-a-date'],
    ['numeric timestamp', 1732240800000],
    ['excess timestamp precision', '2026-11-22T02:00:00.0000000000Z'],
  ])('US-001 AC-6/7/8: rejects checkedAt with %s', (_label, checkedAt) => {
    expect(parseAcpOffers([offer({ checkedAt: '2026-11-22T02:00:00.000Z' })])).not.toBeNull();
    expect(parseAcpOffers([offer({ checkedAt })])).toBeNull();
  });

  it('US-001 AC-9: rejects an impossible lastError timestamp', () => {
    expect(parseAcpOffers([offer({ lastError: { code: 'timeout', at: '2026-11-22T02:00:00.000Z' } })])).not.toBeNull();
    expect(parseAcpOffers([offer({ lastError: { code: 'timeout', at: '2026-13-45T99:00:00.000Z' } })])).toBeNull();
  });

  it('US-001 AC-10: omits optional offer fields when absent', () => {
    const result = parsedWith([offer()])?.acpOffers?.[0];
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty('checkedAt');
    expect(result).not.toHaveProperty('lastError');
  });

  it('US-001 AC-11: drops a malformed offer list without dropping acp agents', () => {
    expect(parseCapabilitiesCore({ ...valid, threadBackends: { native: [], acp: ['codex'], acpOffers: [offer({ agent: 'codex', checkedAt: '2026-11-22T02:00:00.000Z' })] } }).threadBackends?.acpOffers).toBeDefined();
    const backends = parseCapabilitiesCore({ ...valid, threadBackends: { native: [], acp: ['codex'], acpOffers: [offer({ agent: 'codex', checkedAt: 'x' })] } }).threadBackends;
    expect(backends?.acp).toEqual(['codex']);
    expect(backends).not.toHaveProperty('acpOffers');
  });
  it('AC-1: keeps acp: [cursor]', () => {
    const parsed = parseCapabilitiesCore({ ...valid, threadBackends: { native: [], acp: ['cursor'] } });
    expect(parsed.threadBackends).toEqual({ native: [], acp: ['cursor'] });
  });

  it('AC-2: refuses acp: [gemini] with the same refusal as any unknown agent', () => {
    const unknownAgent = rejection({ ...valid, threadBackends: { native: [], acp: ['not-an-agent'] } });
    const gemini = rejection({ ...valid, threadBackends: { native: [], acp: ['gemini'] } });
    expect(gemini).toBeInstanceOf(CapabilityValidationError);
    expect(gemini).toMatchObject({ reason: 'threadBackends' });
    expect(gemini).toEqual(unknownAgent);
  });

  it('AC-3: keeps a valid acpOffers list unchanged', () => {
    const acpOffers = [offer()];
    const parsed = parseCapabilitiesCore({ ...valid, threadBackends: { native: ['m1'], acp: ['cursor'], acpOffers } });
    expect(parsed.threadBackends).toEqual({ native: ['m1'], acp: ['cursor'], acpOffers });
  });

  it('AC-4: drops acpOffers whose models hold an invalid id, keeping native and acp', () => {
    const backends = parsedWith([offer({ models: ['bad model!'] })]);
    expect(backends).toEqual({ native: ['m1'], acp: ['cursor'] });
    expect(backends).not.toHaveProperty('acpOffers');
  });

  it('AC-5: drops acpOffers that name the same agent twice', () => {
    const backends = parsedWith([offer(), offer({ launchable: false, loggedIn: null })]);
    expect(backends).toEqual({ native: ['m1'], acp: ['cursor'] });
    expect(backends).not.toHaveProperty('acpOffers');
  });

  it('AC-6: still refuses a threadBackends object with an extra key', () => {
    const err = rejection({ ...valid, threadBackends: { native: [], acp: [], other: [] } });
    expect(err).toMatchObject({ reason: 'threadBackends' });
    // A valid offer list does not make an unknown sibling key acceptable: the object stays strict.
    const withExtra = rejection({ ...valid, threadBackends: { native: [], acp: [], acpOffers: [offer()], extra: 1 } });
    expect(withExtra).toMatchObject({ reason: 'threadBackends' });
  });

  it('keeps an offer whose loggedIn is null (not probed, or the probe failed)', () => {
    expect(parsedWith([offer({ loggedIn: null })])?.acpOffers).toEqual([offer({ loggedIn: null })]);
  });

  it('keeps a launchable but not-logged-in agent that is absent from acp', () => {
    const backends = parsedWith([offer({ agent: 'claude', loggedIn: false, models: [], efforts: [] })], { acp: ['cursor'] });
    expect(backends?.acp).toEqual(['cursor']);
    expect(backends?.acpOffers).toEqual([{ agent: 'claude', launchable: true, loggedIn: false, models: [], efforts: [] }]);
  });

  it.each([
    ['loggedIn missing', offer({ loggedIn: undefined })],
    ['loggedIn a string', offer({ loggedIn: 'yes' })],
    ['launchable a string', offer({ launchable: 'yes' })],
    ['agent gemini', offer({ agent: 'gemini' })],
    ['models missing', offer({ models: undefined })],
    ['models not an array', offer({ models: 'gpt-5.5' })],
    ['33 model ids', offer({ models: models(33) })],
    ['efforts missing', offer({ efforts: undefined })],
    ['effort with a space', offer({ efforts: ['high effort'] })],
    ['effort longer than 32 characters', offer({ efforts: ['a'.repeat(33)] })],
    ['9 efforts', offer({ efforts: Array.from({ length: 9 }, (_, i) => `e${i}`) })],
    ['an extra key', { ...offer(), secret: true }],
  ])('drops acpOffers when an entry has %s', (_name, entry) => {
    const backends = parsedWith([entry]);
    expect(backends).toEqual({ native: ['m1'], acp: ['cursor'] });
  });

  it('drops acpOffers that is not an array or holds more than 8 entries', () => {
    expect(parsedWith('[not-an-array]')).toEqual({ native: ['m1'], acp: ['cursor'] });
    const nine = Array.from({ length: 9 }, (_, i) => offer({ agent: 'cursor', models: [`m${i}`] }));
    expect(parsedWith(nine)).toEqual({ native: ['m1'], acp: ['cursor'] });
  });

  it('keeps one offer per agent and 32 model ids per offer', () => {
    // The agent set is three, so a valid list is at most three offers long whatever the array cap says.
    const three = ['claude', 'codex', 'cursor'].map((agent) => offer({ agent }));
    expect(parsedWith(three)?.acpOffers).toHaveLength(3);
    expect(parsedWith([offer({ models: models(32) })])?.acpOffers?.[0].models).toHaveLength(32);
  });

  it('omits acpOffers when the report has none', () => {
    expect(parsedWith(undefined)).toEqual({ native: ['m1'], acp: ['cursor'] });
  });
});

describe('parseCapabilitiesCore workspaceThreads (US-001 AC-3-AC-5)', () => {
  it('AC-3: keeps workspaceThreads: true', () => {
    const parsed = parseCapabilitiesCore({ ...valid, workspaceThreads: true });
    expect(parsed.workspaceThreads).toBe(true);
  });

  it('AC-4: omits the workspaceThreads key when the report has none', () => {
    const parsed = parseCapabilitiesCore({ ...valid, projectThreads: true });
    expect(parsed).not.toHaveProperty('workspaceThreads');
    // Positive control: the same report with the flag set does carry the key, so the absence above is a real
    // absence and not a parser that never emits it.
    expect(parseCapabilitiesCore({ ...valid, workspaceThreads: true })).toHaveProperty('workspaceThreads', true);
  });

  it("AC-5: refuses workspaceThreads: 'yes' with reason workspaceThreads", () => {
    const err = rejection({ ...valid, workspaceThreads: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'workspaceThreads' });
  });

  it('AC-5: refuses workspaceThreads: false with reason workspaceThreads', () => {
    const err = rejection({ ...valid, workspaceThreads: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'workspaceThreads' });
  });
});

describe('parseCapabilitiesCore projectThreads (US-001 AC2-AC4)', () => {
  it('US-001 AC2: keeps projectThreads: true', () => {
    const parsed = parseCapabilitiesCore({ ...valid, projectThreads: true });
    expect(parsed.projectThreads).toBe(true);
  });

  it('US-001 AC3: omits the projectThreads key when the report has none', () => {
    const parsed = parseCapabilitiesCore({ ...valid, threadWrite: true });
    expect(parsed).not.toHaveProperty('projectThreads');
    expect(Object.keys(parsed).sort()).toEqual(['credentials', 'executors', 'nax', 'profiles', 'sandbox', 'threadWrite', 'tools']);
  });

  it('US-001 AC4: refuses projectThreads: false with reason projectThreads', () => {
    const err = rejection({ ...valid, projectThreads: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'projectThreads' });
  });

  it("US-001 AC4: refuses projectThreads: 'yes' with reason projectThreads", () => {
    const err = rejection({ ...valid, projectThreads: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'projectThreads' });
  });
});

describe('parseCapabilitiesCore projectCode (US-001 AC2-AC4)', () => {
  it('US-001 AC2: keeps projectCode: true', () => {
    const parsed = parseCapabilitiesCore({ ...valid, projectCode: true });
    expect(parsed.projectCode).toBe(true);
  });

  it('US-001 AC3: omits the projectCode key when the report has none', () => {
    const parsed = parseCapabilitiesCore({ ...valid, kodaTools: true });
    expect(parsed).not.toHaveProperty('projectCode');
    // Positive control: the same report with the flag set does carry the key, so the
    // absence above is a real absence and not a parser that never emits it.
    expect(parseCapabilitiesCore({ ...valid, projectCode: true })).toHaveProperty('projectCode', true);
  });

  it('US-001 AC4: refuses projectCode: false with reason projectCode', () => {
    const err = rejection({ ...valid, projectCode: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'projectCode' });
  });

  it("US-001 AC4: refuses projectCode: 'yes' with reason projectCode", () => {
    const err = rejection({ ...valid, projectCode: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'projectCode' });
  });
});

describe('parseCapabilitiesCore kodaTools (US-001 AC1-AC3)', () => {
  it('US-001 AC1: keeps kodaTools: true', () => {
    const parsed = parseCapabilitiesCore({ ...valid, kodaTools: true });
    expect(parsed.kodaTools).toBe(true);
  });

  it('US-001 AC2: omits the kodaTools key when the report has none', () => {
    const parsed = parseCapabilitiesCore({ ...valid, projectThreads: true });
    expect(parsed).not.toHaveProperty('kodaTools');
  });

  it('US-001 AC3: refuses kodaTools: false with reason kodaTools', () => {
    const err = rejection({ ...valid, kodaTools: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'kodaTools' });
  });

  it("US-001 AC3: refuses kodaTools: 'yes' with reason kodaTools", () => {
    const err = rejection({ ...valid, kodaTools: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'kodaTools' });
  });
});

describe('KODA_TOOL_LIMITS (US-001 AC4)', () => {
  it('US-001 AC4: nameRe accepts koda_get_ticket and rejects get_ticket', () => {
    expect(KODA_TOOL_LIMITS.nameRe.test('koda_get_ticket')).toBe(true);
    expect(KODA_TOOL_LIMITS.nameRe.test('get_ticket')).toBe(false);
  });
});

describe('parseCapabilitiesCore threadSteer (thread-steer US-001)', () => {
  it('AC-1: keeps threadSteer: true when the raw report has threadSteer: true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadSteer: true })).toHaveProperty('threadSteer', true);
  });

  it('AC-2: returns no threadSteer key when the raw report has none', () => {
    const parsed = parseCapabilitiesCore({ ...valid, threadPublishPr: true });
    expect(parsed).not.toHaveProperty('threadSteer');
    // Positive control: the same report with the flag set does carry the key, so the absence above is a real
    // absence and not a parser that never emits it.
    expect(parseCapabilitiesCore({ ...valid, threadSteer: true })).toHaveProperty('threadSteer', true);
  });

  it('AC-3: throws CapabilityValidationError when the raw report has threadSteer: false', () => {
    const err = rejection({ ...valid, threadSteer: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadSteer' });
  });
});

describe('parseCapabilitiesCore threadPublishPr (thread-publish-pr US-001)', () => {
  it('AC-1: keeps threadPublishPr: true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadPublishPr: true })).toHaveProperty('threadPublishPr', true);
  });

  it('AC-2: omits threadPublishPr when absent', () => {
    expect(parseCapabilitiesCore(valid)).not.toHaveProperty('threadPublishPr');
  });

  it('AC-3: rejects threadPublishPr: false', () => {
    const err = rejection({ ...valid, threadPublishPr: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadPublishPr' });
  });
});

describe('parseCapabilitiesCore threadWrite (US-001 AC3-AC6)', () => {
  it('US-001 AC3: keeps threadWrite: true', () => {
    const parsed = parseCapabilitiesCore({ ...valid, threadWrite: true });
    expect(parsed.threadWrite).toBe(true);
  });

  it('US-001 AC4: omits the threadWrite key when the report has none', () => {
    const parsed = parseCapabilitiesCore(valid);
    expect(parsed).not.toHaveProperty('threadWrite');
  });

  it('US-001 AC5: refuses threadWrite: false with reason threadWrite', () => {
    const err = rejection({ ...valid, threadWrite: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadWrite' });
  });

  it("US-001 AC6: refuses threadWrite: 'yes' with reason threadWrite", () => {
    const err = rejection({ ...valid, threadWrite: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'threadWrite' });
  });
});

describe('parseCapabilitiesCore worktreeCleanup (worktree-cleanup US-003 AC-1)', () => {
  it('AC-1: keeps worktreeCleanup: true and every existing flag parsed as before', () => {
    const parsed = parseCapabilitiesCore({
      ...valid, worktreeCleanup: true, projectThreads: true, threadWrite: true, threadModes: true, botFix: true,
    });
    expect(parsed.worktreeCleanup).toBe(true);
    // The rest of the report is unchanged: the new flag is additive, not a replacement for the existing ones.
    expect(parsed.projectThreads).toBe(true);
    expect(parsed.threadWrite).toBe(true);
    expect(parsed.threadModes).toBe(true);
    expect(parsed.botFix).toBe(true);
    expect(parsed.nax).toEqual(valid.nax);
    expect(parsed.tools).toEqual(valid.tools);
    expect(parsed.credentials).toEqual(valid.credentials);
  });

  it('AC-1: omits the worktreeCleanup key when the report has none', () => {
    const parsed = parseCapabilitiesCore({ ...valid, projectThreads: true });
    expect(parsed).not.toHaveProperty('worktreeCleanup');
    // Positive control: the same report with the flag set does carry it, so the absence above means something.
    expect(parseCapabilitiesCore({ ...valid, worktreeCleanup: true })).toHaveProperty('worktreeCleanup', true);
  });

  it("AC-1: refuses worktreeCleanup: 'yes' with reason worktreeCleanup", () => {
    const err = rejection({ ...valid, worktreeCleanup: 'yes' });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'worktreeCleanup' });
  });

  it('AC-1: refuses worktreeCleanup: false like the other strict flags', () => {
    const err = rejection({ ...valid, worktreeCleanup: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'worktreeCleanup' });
  });
});

describe('parseCapabilitiesCore threadMocks (mock-publish)', () => {
  it('keeps threadMocks: true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadMocks: true })).toHaveProperty('threadMocks', true);
  });

  it('omits threadMocks when absent', () => {
    expect(parseCapabilitiesCore(valid)).not.toHaveProperty('threadMocks');
  });

  it('rejects any other value', () => {
    expect(rejection({ ...valid, threadMocks: false })).toMatchObject({ reason: 'threadMocks' });
  });
});

describe('parseCapabilitiesCore leftovers (operator-leftovers US-009)', () => {
  it('AC-1: keeps leftovers: true', () => {
    const parsed = parseCapabilitiesCore({ ...valid, leftovers: true });
    expect(parsed.leftovers).toBe(true);
  });

  it('AC-2: refuses leftovers: false with the field name leftovers', () => {
    const err = rejection({ ...valid, leftovers: false });
    expect(err).toBeInstanceOf(CapabilityValidationError);
    expect(err).toMatchObject({ reason: 'leftovers' });
  });

  it('AC-12: accepts the older capability document without leftovers and returns it without that field', () => {
    expect(parseCapabilitiesCore(valid)).not.toHaveProperty('leftovers');
    // Positive control: the same document with the capability does carry it, so the absence above means something.
    expect(parseCapabilitiesCore({ ...valid, leftovers: true })).toHaveProperty('leftovers', true);
  });
});
