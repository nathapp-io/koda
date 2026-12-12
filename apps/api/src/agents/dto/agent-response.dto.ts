import { ApiProperty } from '@nestjs/swagger';

/**
 * One capability of an agent. An agent's roles are role bindings, not an `AgentRoleEntry` list
 * (Permissions P1l US-006), so there is no `AgentRoleDto`: read `GET /role-bindings` for them.
 */
export class AgentCapabilityDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  agentId!: string;

  @ApiProperty()
  capability!: string;
}

export class AgentResponseDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty()
  slug!: string;

  @ApiProperty()
  status!: string;

  @ApiProperty()
  maxConcurrentTickets!: number;

  @ApiProperty({ type: AgentCapabilityDto, isArray: true })
  capabilities!: AgentCapabilityDto[];

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty()
  updatedAt!: Date;

  /**
   * Agent accounts US-002: when the account's key last authenticated, as ISO 8601, or `null` when it
   * never has. The guard writes it at most once a minute (US-001); nothing decides auth from it.
   */
  @ApiProperty({ type: String, nullable: true })
  lastUsedAt!: string | null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static from(agent: any): AgentResponseDto {
    return {
      id: agent.id,
      name: agent.name,
      slug: agent.slug,
      status: agent.status,
      maxConcurrentTickets: agent.maxConcurrentTickets,
      capabilities: Array.isArray(agent.capabilities) ? agent.capabilities : [],
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      // A row that never authenticated, and every stub predating the column, answers null.
      lastUsedAt: agent.lastUsedAt instanceof Date ? agent.lastUsedAt.toISOString() : null,
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static fromMany(agents: any[]): AgentResponseDto[] {
    return agents.map(a => AgentResponseDto.from(a));
  }
}
