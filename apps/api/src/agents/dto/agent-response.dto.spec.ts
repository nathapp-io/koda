import { AgentResponseDto } from './agent-response.dto';

/**
 * US-002 — every `AgentResponseDto` route carries the account's last use. The row's `lastUsedAt` is a
 * `Date` (Prisma) or nothing at all (an agent that never authenticated, and every stub predating the
 * column), and the DTO answers ISO 8601 text or `null`.
 */
const agentRow = (lastUsedAt: Date | null | undefined) => ({
  id: 'agent-1',
  name: 'Bot',
  slug: 'bot',
  status: 'ACTIVE',
  maxConcurrentTickets: 3,
  capabilities: [],
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  lastUsedAt,
});

describe('AgentResponseDto', () => {
  it('AC-1: answers lastUsedAt as the date toISOString()', () => {
    const dto = AgentResponseDto.from(agentRow(new Date('2027-01-13T10:00:00.000Z')));

    expect(dto.lastUsedAt).toBe('2027-01-13T10:00:00.000Z');
  });

  it('AC-1: answers null when lastUsedAt is null', () => {
    expect(AgentResponseDto.from(agentRow(null)).lastUsedAt).toBeNull();
  });

  it('answers null when the row carries no lastUsedAt at all', () => {
    expect(AgentResponseDto.from(agentRow(undefined)).lastUsedAt).toBeNull();
  });

  it('maps every agent of a list through the same rule', () => {
    const [used, never] = AgentResponseDto.fromMany([
      agentRow(new Date('2027-01-13T10:00:00.000Z')),
      agentRow(null),
    ]);

    expect(used?.lastUsedAt).toBe('2027-01-13T10:00:00.000Z');
    expect(never?.lastUsedAt).toBeNull();
  });
});
