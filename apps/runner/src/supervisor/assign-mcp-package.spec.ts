import { describe, expect, test } from 'bun:test';
import { createMcpPool } from '@nathapp/nax-agent/mcp';

describe('nax-agent MCP public API (US-009)', () => {
  test('AC-9: exports createMcpPool as a function', () => {
    expect(typeof createMcpPool).toBe('function');
  });
});
