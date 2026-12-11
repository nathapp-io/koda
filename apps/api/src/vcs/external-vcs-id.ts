/** The repository a VCS connection points at. */
export interface VcsRepoRef {
  repoOwner: string;
  repoName: string;
}

/**
 * M11: the external id stored on a ticket imported from a VCS issue. Qualified
 * as `owner/repo#N`, so issue numbers from two repositories never collide.
 */
export function externalVcsIdFor(repo: VcsRepoRef, issueNumber: number): string {
  return `${repo.repoOwner}/${repo.repoName}#${issueNumber}`;
}

/**
 * US-005 (repo issue import): the repository an external id was imported from, or null when the id names
 * no repository — a bare `12` from rows imported before M11 qualified them, or any malformed value.
 *
 * Split at the LAST `#`, then at the LAST `/`: a GitLab project can live under a nested namespace
 * (`group/sub/app#3`), so `app` is the segment after the last slash and `group/sub` everything before it.
 * Both segments must be non-empty; an id with no issue number after `#` names no repository either.
 *
 * A null answer is why the callers fall back to "the project's only record": nothing must be guessed from
 * a half-parsed id.
 */
export function repoRefFromExternalVcsId(externalVcsId: string | null): VcsRepoRef | null {
  if (externalVcsId === null) return null;
  const hash = externalVcsId.lastIndexOf('#');
  if (hash <= 0 || hash === externalVcsId.length - 1) return null;
  const path = externalVcsId.slice(0, hash);
  const slash = path.lastIndexOf('/');
  if (slash <= 0 || slash === path.length - 1) return null;
  return { repoOwner: path.slice(0, slash), repoName: path.slice(slash + 1) };
}
