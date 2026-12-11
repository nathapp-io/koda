export interface VcsBoundRepoDomain {
  id: string;
  provider: string;
  owner: string;
  name: string;
  host: string;
  githubInstallationId: bigint | null;
}

export interface VcsConnectionDomain {
  id: string;
  projectId: string;
  provider: string;
  repoOwner: string;
  repoName: string;
  encryptedToken: string | null;
  fleetRepoId: string | null;
  fleetRepo: VcsBoundRepoDomain | null;
  syncMode: string;
  allowedAuthors: string;
  pollingIntervalMs: number;
  webhookSecret: string | null;
  isActive: boolean;
  lastSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VcsSyncLogDomain {
  id: string;
  vcsConnectionId: string;
  syncType: string;
  issuesSynced: number;
  issuesSkipped: number;
  errorMessage: string | null;
  startedAt: Date;
  completedAt: Date;
}

export interface VcsProjectDomain {
  id: string;
  key: string;
  slug: string;
}

export interface VcsConnectionWithProjectDomain extends VcsConnectionDomain {
  project: VcsProjectDomain;
}

export interface VcsTicketDomain {
  id: string;
  number: number;
  externalVcsId: string | null;
  /** B3: the repository identity the issue was imported from; null for a row imported without one. */
  externalVcsRepo?: string | null;
}
