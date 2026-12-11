/** The repository a VCS connection points at. */
export interface VcsRepoRef {
  repoOwner: string;
  repoName: string;
}

/**
 * A record, as the import identity reads it: the repository it names, plus the bound repository when it
 * has one. A bare `VcsRepoRef` (the webhook intake's and the tests' hand-built target) is one of these
 * too — it simply carries no binding, so it imports under the legacy identity.
 */
export interface VcsIdentityRepo extends VcsRepoRef {
  provider?: string;
  fleetRepo?: { provider: string; owner: string; name: string; host: string } | null;
}

/**
 * How one import addresses its tickets (B3).
 *
 * `externalVcsRepo` is the repository's unambiguous identity (`provider:host/owner/name`), stored on every
 * ticket a repo-bound record imports, or null for a record that names no binding — a legacy record, whose
 * tickets were imported before any repository identity existed.
 *
 * `legacyFallback` says whether a ticket stored with no identity may still count as this repository's.
 * Pre-existing imports carry only `owner/repo#N`, so a repo-bound record has to adopt them or it imports
 * every issue a second time. That fallback is only sound while the project holds no *other* repository of
 * the same owner and name: with one, an unqualified id cannot be attributed to either, and adopting it
 * would silently drop the other repository's issue — the bug this identity exists to fix.
 */
export interface VcsImportIdentity {
  externalVcsRepo: string | null;
  legacyFallback: boolean;
}

/** The identity of a record with no bound repository: unqualified ids, and pre-existing rows still count. */
export const LEGACY_IMPORT_IDENTITY: VcsImportIdentity = { externalVcsRepo: null, legacyFallback: true };

/**
 * M11: the external id stored on a ticket imported from a VCS issue. Qualified
 * as `owner/repo#N`, so issue numbers from two repositories never collide.
 *
 * The id stays the display/human form of the issue, not an identity: two repositories of different
 * providers or hosts can share `owner/name` (B3). `externalVcsRepoFor` is the identity that tells them
 * apart; this id is kept as it is so rows imported before it existed still match.
 */
export function externalVcsIdFor(repo: VcsRepoRef, issueNumber: number): string {
  return `${repo.repoOwner}/${repo.repoName}#${issueNumber}`;
}

/**
 * B3: the unambiguous identity of the repository a record imports for —
 * `provider:host/owner/name`, e.g. `github:github.com/acme/app` or
 * `gitlab:gitlab.example.com/group/sub/app` — or null when the record names no repository of its own.
 *
 * The host is part of the identity because the same owner and name can exist on two GitLab hosts (and on
 * GitHub beside GitLab); without it, importing `acme/app#5` from one repository would skip `acme/app#5`
 * of the other. Owner and name are folded to lower case for GitHub, whose owner names are
 * case-insensitive, and kept exact for GitLab, whose namespaces are not.
 */
export function externalVcsRepoFor(repo: VcsIdentityRepo): string | null {
  const bound = repo.fleetRepo;
  if (bound === null || bound === undefined) return null;
  const provider = bound.provider.toLowerCase();
  const host = hostOf(bound.host);
  const path = provider === 'github'
    ? `${bound.owner.toLowerCase()}/${bound.name.toLowerCase()}`
    : `${bound.owner}/${bound.name}`;
  return `${provider}:${host}/${path}`;
}

/** A stored host as the identity spells it: no scheme, no trailing slash, lower case. */
function hostOf(host: string): string {
  const withoutScheme = host.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  return withoutScheme.replace(/\/+$/, '').toLowerCase();
}

/**
 * Whether a record and a repository name the same repository: same forge, and the same owner and name
 * under that forge's rules (GitHub case-insensitively, GitLab exactly).
 */
export function namesSameRepository(
  record: { provider: string; repoOwner: string; repoName: string },
  repo: { provider: string; owner: string; name: string },
): boolean {
  if (record.provider.toLowerCase() !== repo.provider.toLowerCase()) return false;
  if (repo.provider.toLowerCase() === 'github') {
    return record.repoOwner.toLowerCase() === repo.owner.toLowerCase()
      && record.repoName.toLowerCase() === repo.name.toLowerCase();
  }
  return record.repoOwner === repo.owner && record.repoName === repo.name;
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
