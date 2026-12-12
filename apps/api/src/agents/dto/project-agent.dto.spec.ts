import { ProjectAgentDto, type ProjectAgentRecord } from './project-agent.dto';

/** One repository row; the roster maps it to the DTO the project agents page consumes. */
const record = (overrides: Partial<ProjectAgentRecord> = {}): ProjectAgentRecord => ({
  id: 'agent-1',
  slug: 'bot',
  name: 'Probe Bot',
  status: 'ACTIVE',
  capabilities: [],
  openTicketCount: 0,
  openTicketRefs: [],
  addedAt: new Date('2026-01-01T00:00:00Z'),
  addedById: null,
  addedByName: null,
  lastUsedAt: null,
  ...overrides,
});

describe('ProjectAgentDto', () => {
  it('US-001 AC-1: copies the agent row id into the roster DTO', () => {
    const dto = ProjectAgentDto.from(record());

    expect(dto.id).toBe('agent-1');
  });

  it('agent accounts US-002: maps lastUsedAt to an ISO string', () => {
    const dto = ProjectAgentDto.from(record({ lastUsedAt: new Date('2027-01-13T10:00:00.000Z') }));

    expect(dto.lastUsedAt).toBe('2027-01-13T10:00:00.000Z');
  });

  it('agent accounts US-002: answers null for a roster row that never signed in', () => {
    expect(ProjectAgentDto.from(record({ lastUsedAt: null })).lastUsedAt).toBeNull();
  });

  it('agent accounts US-002: maps every roster row through the same rule', () => {
    const [used, never] = ProjectAgentDto.fromMany([
      record({ lastUsedAt: new Date('2027-01-13T10:00:00.000Z') }),
      record({ id: 'agent-2', lastUsedAt: null }),
    ]);

    expect(used?.lastUsedAt).toBe('2027-01-13T10:00:00.000Z');
    expect(never?.lastUsedAt).toBeNull();
  });
});
