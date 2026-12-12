import { ApiProperty } from '@nestjs/swagger';
import { AgentResponseDto } from './agent-response.dto';
import { noProjectAccess, type AgentProjectAccess } from '../domain/agent.domain';

/** Agent accounts US-002: one project an agent account may act in. */
export class AgentProjectDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  slug!: string;

  @ApiProperty()
  name!: string;
}

/**
 * Agent accounts US-002: an agent account row — the agent itself plus the projects its bindings reach.
 *
 * Only the account reads (`GET /agents`, `GET /agents/:slug`) answer this; `findBySlug` keeps answering
 * `AgentResponseDto` so the mutation routes that resolve their target with it run no project read.
 */
export class AgentAccountDto extends AgentResponseDto {
  @ApiProperty({ type: AgentProjectDto, isArray: true })
  projects!: AgentProjectDto[];

  @ApiProperty()
  allProjects!: boolean;

  static from(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agent: any,
    access: AgentProjectAccess = noProjectAccess(),
  ): AgentAccountDto {
    return {
      ...AgentResponseDto.from(agent),
      projects: access.projects.map((project) => ({ id: project.id, slug: project.slug, name: project.name })),
      allProjects: access.allProjects,
    };
  }

  static fromMany(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agents: readonly any[],
    access: ReadonlyMap<string, AgentProjectAccess> = new Map(),
  ): AgentAccountDto[] {
    return agents.map((agent) => AgentAccountDto.from(agent, access.get(agent.id) ?? noProjectAccess()));
  }
}
