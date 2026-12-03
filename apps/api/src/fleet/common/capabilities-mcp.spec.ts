import { CapabilityValidationError, parseCapabilitiesCore } from './capabilities-core';

const valid = {
  nax: { version: '0.83.0', protocols: ['native', 'acp'] },
  sandbox: { available: true, probedAt: '2026-09-30T00:00:00.000Z' },
  profiles: { native: { protocol: 'native', providers: ['deepseek'], sandbox: true } },
  credentials: [{ providerId: 'deepseek', available: true, stored: { kind: 'api-key', expired: false }, ambient: false }],
  tools: { git: true, gh: true, glab: false },
  executors: ['host'],
};

describe('parseCapabilitiesCore threadMcp (thread-mcp US-001)', () => {
  it('AC-1: returns threadMcp when exactly true', () => {
    expect(parseCapabilitiesCore({ ...valid, threadMcp: true })).toHaveProperty('threadMcp', true);
  });

  it('AC-2: omits threadMcp when absent', () => {
    const parsed = parseCapabilitiesCore(valid);
    expect(parsed).not.toHaveProperty('threadMcp');
    expect(parseCapabilitiesCore({ ...valid, threadMcp: true })).toHaveProperty('threadMcp', true);
  });

  it("AC-3: rejects threadMcp: 'yes' naming threadMcp", () => {
    let error: unknown;
    try {
      parseCapabilitiesCore({ ...valid, threadMcp: 'yes' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CapabilityValidationError);
    expect(error).toMatchObject({ reason: 'threadMcp' });
  });
});
