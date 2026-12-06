import { parseThreadLine } from './thread-line';

const usageLine = (fields: Record<string, unknown> = {}) => ({
  type: 'usage', turnId: 'turn-1', round: 1, inputTokens: 24000, outputTokens: 10,
  cacheRead: 0, cacheWrite: 0, costUsd: 0, ...fields,
});
const parseUsage = (fields: Record<string, unknown> = {}) => parseThreadLine(JSON.stringify(usageLine(fields)));

describe('parseThreadLine usage estimates (US-003)', () => {
  it('AC-1: retains a bounded estimate on unpriced usage', () => {
    expect(parseUsage({ costSource: 'unpriced', estimatedCostUsd: 0.0024 })).toMatchObject({
      type: 'usage', costSource: 'unpriced', estimatedCostUsd: 0.0024,
    });
  });

  it('AC-2: drops estimates on reported usage while retaining the usage line', () => {
    const parsed = parseUsage({ costSource: 'reported', estimatedCostUsd: 0.0024 });
    expect(parsed).toMatchObject({ type: 'usage', inputTokens: 24000, outputTokens: 10 });
    expect(parsed).not.toHaveProperty('estimatedCostUsd');
  });

  it('AC-3: drops estimates when costSource is absent while retaining the usage line', () => {
    const parsed = parseUsage({ estimatedCostUsd: 0.0024 });
    expect(parsed).toMatchObject({ type: 'usage', inputTokens: 24000, outputTokens: 10 });
    expect(parsed).not.toHaveProperty('estimatedCostUsd');
  });

  it('AC-9: drops estimates on computed usage while retaining the usage line', () => {
    const parsed = parseUsage({ costSource: 'computed', estimatedCostUsd: 0.0024 });
    expect(parsed).toMatchObject({ type: 'usage', inputTokens: 24000, outputTokens: 10 });
    expect(parsed).not.toHaveProperty('estimatedCostUsd');
  });

  it('AC-4: drops a negative estimate but preserves usage tokens', () => {
    const parsed = parseUsage({ costSource: 'unpriced', estimatedCostUsd: -1 });
    expect(parsed).toMatchObject({ type: 'usage', inputTokens: 24000, outputTokens: 10 });
    expect(parsed).not.toHaveProperty('estimatedCostUsd');
  });

  it('AC-5: drops a string estimate without rejecting usage', () => {
    const parsed = parseUsage({ costSource: 'unpriced', estimatedCostUsd: '0.5' });
    expect(parsed).toMatchObject({ type: 'usage', inputTokens: 24000, outputTokens: 10 });
    expect(parsed).not.toHaveProperty('estimatedCostUsd');
  });

  it('AC-6: drops estimates above the configured bound', () => {
    const parsed = parseUsage({ costSource: 'unpriced', estimatedCostUsd: 10_000.01 });
    expect(parsed).toMatchObject({ type: 'usage', inputTokens: 24000, outputTokens: 10 });
    expect(parsed).not.toHaveProperty('estimatedCostUsd');
  });

  it('AC-7: retains the inclusive maximum estimate', () => {
    expect(parseUsage({ costSource: 'unpriced', estimatedCostUsd: 10_000 })).toMatchObject({
      type: 'usage', estimatedCostUsd: 10_000,
    });
  });

  it('AC-8: drops a non-finite estimate without rejecting usage', () => {
    const parsed = parseThreadLine('{"type":"usage","turnId":"turn-1","round":1,"inputTokens":24000,"outputTokens":10,"costUsd":0,"costSource":"unpriced","estimatedCostUsd":1e999}');
    expect(parsed).toMatchObject({ type: 'usage', inputTokens: 24000, outputTokens: 10 });
    expect(parsed).not.toHaveProperty('estimatedCostUsd');
  });
});
