export const PROJECT_REPOSITORY = Symbol('PROJECT_REPOSITORY');

export interface IProjectRepository {
  findBySlug(slug: string): Promise<ProjectDomain | null>;
  findByKey(key: string): Promise<ProjectDomain | null>;
  findAll(): Promise<ProjectDomain[]>;
  createProject(data: CreateProjectData): Promise<ProjectDomain>;
  updateBySlug(slug: string, data: Partial<Omit<ProjectDomain, 'id' | 'createdAt' | 'updatedAt'>>): Promise<ProjectDomain>;
  findAllIds(): Promise<{ id: string }[]>;
  findMembershipRole(projectId: string, userId: string): Promise<string | null>;
  /** US-002: whether the agent has an access source in the project (roster row or binding). */
  isAgentOnRoster(projectId: string, agentId: string): Promise<boolean>;
  /** US-002: every non-deleted project the agent has an access source in, ascending by id. */
  findAllForAgent(agentId: string): Promise<ProjectDomain[]>;
}

export interface ProjectDomain {
  id: string;
  name: string;
  slug: string;
  key: string;
  description: string | null;
  /** S5b US-001: optional so existing project literals in tests stay valid. */
  brief?: string | null;
  gitRemoteUrl: string | null;
  autoIndexOnClose: boolean;
  autoAssign: string;
  graphifyEnabled: boolean;
  graphifyLastImportedAt: Date | null;
  ciWebhookToken: string | null;
  /** thread-web-tools US-002: optional so existing project literals in tests stay valid. */
  webEnabled?: boolean;
  webSearchBackend?: string | null;
  webSearchBaseUrl?: string | null;
  /**
   * pr-commands US-011 (PUBLISH-ENH-1): whether a thread-published PR body links back to the koda thread. Optional so
   * existing project literals in tests stay valid; absent reads as the column default, `true`.
   */
  threadPrKodaLink?: boolean;
  /** US-003: ordered recommended machine-profile chain, empty by default. */
  recommendedProfiles?: string[];
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateProjectData {
  name: string;
  slug: string;
  key: string;
  description?: string | null;
  gitRemoteUrl?: string | null;
  autoIndexOnClose?: boolean;
  autoAssign?: string;
}
