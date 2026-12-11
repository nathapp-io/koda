export const AVAILABLE_PAGE_SIZE = 100;
export const MAX_INSTALLATION_PAGES = 5;
export const MAX_REPO_PAGES_PER_INSTALLATION = 10;

export interface AvailableInstallation {
  installationId: bigint;
  account: string;
  accountType: 'User' | 'Organization';
  repos: { owner: string; name: string; private: boolean; defaultBranch: string }[];
}

export interface AvailableRepoListing {
  installations: AvailableInstallation[];
  truncated: boolean;
}
