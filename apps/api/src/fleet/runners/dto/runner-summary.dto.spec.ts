import { RunnerSummaryDto } from './runner-summary.dto';
import type { RunnerRecord } from '../domain/runner.domain';

const now = new Date('2026-10-01T12:00:00.000Z');
const record = (capabilities: unknown, over: Partial<RunnerRecord> = {}): RunnerRecord => ({
  id: 'r1', name: 'box', os: 'darwin', arch: 'arm64', labels: ['mac'], capacity: 2, threadCapacity: 2, capabilities,
  daemonVersion: '0.1.0', protocolVersion: 1, bootId: 'b', bootedAt: null, enabled: true,
  lastSeenAt: now, createdById: 'u1', diskUsage: null, createdAt: now, updatedAt: now, ...over,
});

describe('RunnerSummaryDto.from', () => {
  it('lists machine profile names sorted, and nothing else from the capability report', () => {
    const dto = RunnerSummaryDto.from(record({ profiles: { zeta: {}, alpha: {} }, credentials: [{ providerId: 'x' }] }), { now, offlineSec: 90 });
    expect(dto).toEqual({ id: 'r1', name: 'box', os: 'darwin', arch: 'arm64', labels: ['mac'], enabled: true, online: true, profiles: ['alpha', 'zeta'], profileDescriptions: {}, threadBackends: { native: [], acp: [] }, projectThreads: false, workspaceThreads: false });
  });

  it('AC-9: surfaces only valid stored profile descriptions', () => {
    const dto = RunnerSummaryDto.from(record({ profiles: { a: { description: 'Alpha' }, b: {}, c: { description: 4 } } }), { now, offlineSec: 90 });
    expect(dto.profileDescriptions).toEqual({ a: 'Alpha' });
  });

  it('AC-10: omits descriptions with malformed values', () => {
    expect(RunnerSummaryDto.from(record({ profiles: { a: { description: 42 } } }), { now, offlineSec: 90 }).profileDescriptions).toEqual({});
  });

  it('AC-11: returns an empty description map without stored capabilities', () => {
    expect(RunnerSummaryDto.from(record(null), { now, offlineSec: 90 }).profileDescriptions).toEqual({});
  });

  it('answers no profiles for a malformed or empty report instead of throwing', () => {
    for (const caps of [null, {}, { profiles: null }, { profiles: ['a'] }, 'x']) {
      expect(RunnerSummaryDto.from(record(caps), { now, offlineSec: 90 }).profiles).toEqual([]);
    }
  });

  it('US-001 AC11: reads validated threadBackends from a protocol v4 report', () => {
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1', 'm2'], acp: [] } }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).toEqual({ native: ['m1', 'm2'], acp: [] });
  });

  it('US-002 AC-1: exposes a valid stored native catalog', () => {
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1'], acp: [] }, threadNativeCatalog: ['openai/gpt-5', 'zai/glm-5'] }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends.nativeCatalog).toEqual(['openai/gpt-5', 'zai/glm-5']);
  });

  it('US-002 AC-2: omits an absent native catalog', () => {
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1'], acp: [] } }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).not.toHaveProperty('nativeCatalog');
  });

  it('US-002 AC-3 (review M3): drops a malformed stored catalog entry alone without changing native models', () => {
    const capabilities = { threadBackends: { native: ['m1'], acp: [] }, threadNativeCatalog: ['openai/gpt-5', 7] };
    const dto = RunnerSummaryDto.from(record(capabilities, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).toEqual({ native: ['m1'], acp: [], nativeCatalog: ['openai/gpt-5'] });
    expect(capabilities.threadNativeCatalog).toEqual(['openai/gpt-5', 7]);
  });

  it('US-002 AC-4: hides the native catalog below the thread protocol floor', () => {
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1'], acp: [] }, threadNativeCatalog: ['openai/gpt-5'] }, { protocolVersion: 3 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).toEqual({ native: [], acp: [] });
  });

  it('US-003 AC-1: exposes validated per-model ACP efforts for a protocol v4 runner', () => {
    const dto = RunnerSummaryDto.from(record({
      threadBackends: { native: [], acp: ['cursor'] },
      threadAcpModelEfforts: { cursor: { 'gpt-5.5': ['low', 'high'] } },
    }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends.acpModelEfforts).toEqual({ cursor: { 'gpt-5.5': ['low', 'high'] } });
  });

  it('US-003: documents agent-to-model effort arrays in Swagger metadata', () => {
    const metadata = Reflect.getMetadata('swagger/apiModelPropertiesArray', RunnerSummaryDto.prototype) as string[];
    const propertyKey = metadata.find((key) => key === ':threadBackends');
    const properties = Reflect.getMetadata('swagger/apiModelProperties', RunnerSummaryDto.prototype, propertyKey?.slice(1)) as {
      properties?: Record<string, { type: string; required?: boolean; additionalProperties?: unknown }>;
    };
    expect(properties.properties?.acpModelEfforts).toMatchObject({
      type: 'object',
      additionalProperties: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
    });
    expect(properties.properties?.acpModelEfforts).not.toHaveProperty('required', true);
  });

  it('US-003 AC-2: omits per-model ACP efforts when the capability is absent', () => {
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: [], acp: ['cursor'] } }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).not.toHaveProperty('acpModelEfforts');
  });

  it('US-003 AC-3: drops an invalid empty effort list without dropping offers', () => {
    const acpOffers = [{ agent: 'cursor', launchable: true, loggedIn: true, models: ['gpt-5.5'], efforts: ['low'] }];
    const dto = RunnerSummaryDto.from(record({
      threadBackends: { native: [], acp: ['cursor'], acpOffers },
      threadAcpModelEfforts: { cursor: { 'gpt-5.5': [] } },
    }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).not.toHaveProperty('acpModelEfforts');
    expect(dto.threadBackends.acpOffers).toEqual(acpOffers);
  });

  it('US-003 AC-4: drops malformed efforts while preserving stored ACP offers', () => {
    const acpOffers = [{ agent: 'cursor', launchable: true, loggedIn: true, models: ['gpt-5.5'], efforts: ['low'] }];
    const dto = RunnerSummaryDto.from(record({
      threadBackends: { native: [], acp: ['cursor'], acpOffers },
      threadAcpModelEfforts: { gemini: { 'gpt-5.5': ['low'] } },
    }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends.acpOffers).toEqual(acpOffers);
    expect(dto.threadBackends).not.toHaveProperty('acpModelEfforts');
  });

  it('US-002 AC-5: declares optional nativeCatalog as an array of strings in Swagger metadata', () => {
    const metadata = Reflect.getMetadata('swagger/apiModelPropertiesArray', RunnerSummaryDto.prototype) as string[];
    const propertyKey = metadata.find((key) => key === ':threadBackends');
    const properties = Reflect.getMetadata('swagger/apiModelProperties', RunnerSummaryDto.prototype, propertyKey?.slice(1)) as { properties?: Record<string, { type: string; required?: boolean }> };
    expect(properties.properties?.nativeCatalog).toMatchObject({ type: 'array', items: { type: 'string' } });
    expect(properties.properties?.nativeCatalog).not.toHaveProperty('required', true);
  });

  it('US-001 AC12: hides stored threadBackends below the protocol floor', () => {
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1', 'm2'], acp: [] } }, { protocolVersion: 3 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).toEqual({ native: [], acp: [] });
  });

  it('US-001 AC13: drops threadBackends whose native list holds non-strings', () => {
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: [1], acp: [] } }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).toEqual({ native: [], acp: [] });
  });

  it('AC-7: exposes a valid acpOffers list unchanged under threadBackends', () => {
    const acpOffers = [{
      agent: 'cursor', launchable: true, loggedIn: true,
      models: ['gpt-5.5[context=272k,reasoning=medium]'], efforts: ['high', 'low'],
    }];
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1'], acp: ['cursor'], acpOffers } }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends).toEqual({ native: ['m1'], acp: ['cursor'], acpOffers });
  });

  it('US-001 AC-12: preserves checkedAt and lastError from stored offers', () => {
    const acpOffers = [{
      agent: 'codex', launchable: true, loggedIn: null, models: [], efforts: [],
      checkedAt: '2026-11-22T02:00:00.000Z',
      lastError: { code: 'timeout', at: '2026-11-22T02:00:00.000Z' },
    }];
    const dto = RunnerSummaryDto.from(record({ threadBackends: { native: [], acp: [], acpOffers } }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.threadBackends.acpOffers).toEqual(acpOffers);
  });

  it('AC-7: drops a malformed acpOffers list but keeps the native and acp lists beside it', () => {
    for (const acpOffers of [
      [{ agent: 'cursor', launchable: true, loggedIn: true, models: ['bad model!'], efforts: [] }],
      [{ agent: 'gemini', launchable: true, loggedIn: true, models: [], efforts: [] }],
      [{ agent: 'cursor', launchable: true, models: [], efforts: [] }],
      [{ agent: 'cursor' }],
      'not-an-array',
    ]) {
      const dto = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1'], acp: ['cursor'], acpOffers } }, { protocolVersion: 4 }), { now, offlineSec: 90 });
      expect(dto.threadBackends).toEqual({ native: ['m1'], acp: ['cursor'] });
    }
  });

  it('AC-7: omits acpOffers for a report that has none and below the protocol floor', () => {
    const noOffers = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1'], acp: ['cursor'] } }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(noOffers.threadBackends).not.toHaveProperty('acpOffers');
    const belowFloor = RunnerSummaryDto.from(record({ threadBackends: { native: ['m1'], acp: ['cursor'], acpOffers: [{ agent: 'cursor', launchable: true, loggedIn: null, models: [], efforts: [] }] } }, { protocolVersion: 3 }), { now, offlineSec: 90 });
    expect(belowFloor.threadBackends).toEqual({ native: [], acp: [] });
  });

  it('US-001 AC5: reports projectThreads for a protocol v4 runner whose report advertises it', () => {
    const dto = RunnerSummaryDto.from(record({ projectThreads: true }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.projectThreads).toBe(true);
  });

  it('US-001 AC6: reports no projectThreads for a protocol v4 runner whose report omits it', () => {
    const dto = RunnerSummaryDto.from(record({ profiles: {} }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.projectThreads).toBe(false);
  });

  it('US-001 AC7: hides stored projectThreads below the protocol floor', () => {
    const dto = RunnerSummaryDto.from(record({ projectThreads: true }, { protocolVersion: 3 }), { now, offlineSec: 90 });
    expect(dto.projectThreads).toBe(false);
  });

  it('US-001 AC7: answers no projectThreads for a malformed report instead of throwing', () => {
    for (const caps of [null, {}, { projectThreads: 'yes' }, { projectThreads: 1 }]) {
      expect(RunnerSummaryDto.from(record(caps, { protocolVersion: 4 }), { now, offlineSec: 90 }).projectThreads).toBe(false);
    }
  });

  it('US-001 AC-6: reports workspaceThreads for a protocol v4 runner whose report advertises it', () => {
    const dto = RunnerSummaryDto.from(record({ workspaceThreads: true }, { protocolVersion: 4 }), { now, offlineSec: 90 });
    expect(dto.workspaceThreads).toBe(true);
  });

  it('US-001 AC-7: hides stored workspaceThreads below the protocol floor', () => {
    const dto = RunnerSummaryDto.from(record({ workspaceThreads: true }, { protocolVersion: 3 }), { now, offlineSec: 90 });
    expect(dto.workspaceThreads).toBe(false);
  });

  it('US-001 AC-7: answers no workspaceThreads for a protocol v4 report that omits it or stores a malformed value', () => {
    for (const caps of [null, {}, { workspaceThreads: 'yes' }, { workspaceThreads: 1 }]) {
      expect(RunnerSummaryDto.from(record(caps, { protocolVersion: 4 }), { now, offlineSec: 90 }).workspaceThreads).toBe(false);
    }
  });

  it('US-001: exposes exactly the summary keys the project runner list contract pins', () => {
    const dto = RunnerSummaryDto.from(record({ profiles: {} }), { now, offlineSec: 90 });
    expect(Object.keys(dto).sort())
      .toEqual(['arch', 'enabled', 'id', 'labels', 'name', 'online', 'os', 'profileDescriptions', 'profiles', 'projectThreads', 'threadBackends', 'workspaceThreads']);
  });
});
