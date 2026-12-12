export const AUTH_REPOSITORY = Symbol('AUTH_REPOSITORY');

export interface UserDomain {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  tokenVersion: number;
  disabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface AgentDomain {
  id: string;
  slug: string;
  status: string;
  apiKeyHash: string;
  /** US-001: null means the agent has never authenticated; absent where a lookup does not read it. */
  lastUsedAt?: Date | null;
}

export interface RunnerDomain {
  id: string;
  name: string;
  labels: string[];
  enabled: boolean;
  capacity: number;
}
