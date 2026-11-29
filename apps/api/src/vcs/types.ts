/**
 * Represents a VCS issue from any provider (GitHub, GitLab, etc.)
 */
export interface VcsIssue {
  number: number;
  title: string;
  body: string | null;
  authorLogin: string;
  url: string;
  labels: string[];
  createdAt: Date;
}

/**
 * M10: one poll's worth of issues. `cursor` is the newest update time among
 * every item fetched (null when none); `capped` means more remained.
 */
export interface IssueFetchResult {
  issues: VcsIssue[];
  cursor: Date | null;
  capped: boolean;
}

/**
 * Parameters for creating a pull request
 */
export interface CreatePrParams {
  title: string;
  body: string;
  branchName?: string;
  headBranch?: string;
  baseBranch?: string;
  draft?: boolean;
}

/**
 * Represents a VCS pull request status from any provider
 */
export interface VcsPrStatus {
  author?: string;
  headSha?: string;
  number: number;
  state: string;
  draft: boolean;
  merged: boolean;
  mergedAt: Date | null;
  mergedBy: string | null;
  mergeSha: string | null;
  url: string;
  title: string;
  branchName?: string;
}

/**
 * Represents a VCS pull request from any provider
 */
export interface VcsPullRequest {
  number: number;
  url: string;
  branchName: string;
  state: string;
  draft: boolean;
}

/**
 * Represents a VCS commit from any provider
 */
export interface VcsCommit {
  sha: string;
  message: string;
  authorLogin: string;
  url: string;
  date: Date;
}

/**
 * Represents a source file with its path and content
 */
export interface SourceFile {
  path: string;
  content: string;
}

/** #535 SEC-1: the error code the default VCS HTTP client throws when a response body passes its cap. */
export const VCS_RESPONSE_TOO_LARGE = 'VCS_RESPONSE_TOO_LARGE';
