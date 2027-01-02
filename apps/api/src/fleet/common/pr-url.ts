/** The identity of a repository that a pull request URL is compared with. */
export interface PrRepo {
  provider: 'github' | 'gitlab';
  owner: string;
  name: string;
  host?: string;
}

const GITHUB_PR = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/;
const GITLAB_MR = /^\/(.+)\/([^/]+)\/-\/merge_requests\/(\d+)\/?$/;

/** The path prefix of a GitLab host served below a path (`https://gitlab.example.com/gl` -> `/gl`), else ''. */
function hostPathPrefix(host: string | undefined): string {
  if (host === undefined) return '';
  try {
    return new URL(host).pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/**
 * The PR/MR number, only when the URL path names this job's own repo (plan D19). A GitLab repo on a
 * host with a path prefix carries that prefix in every web url, so it is removed before the repo path
 * is matched; GitHub urls never carry one.
 */
export function prNumberFor(repo: PrRepo, url: string): number | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  if (repo.provider === 'gitlab') {
    const prefix = hostPathPrefix(repo.host);
    if (prefix !== '' && path.startsWith(`${prefix}/`)) path = path.slice(prefix.length);
  }
  const match = (repo.provider === 'github' ? GITHUB_PR : GITLAB_MR).exec(path);
  if (!match) return null;
  const decode = (s: string): string | null => { try { return decodeURIComponent(s); } catch { return null; } };
  const same = (a: string, b: string) => { const da = decode(a); return da !== null && da.toLowerCase() === b.toLowerCase(); };
  const ownerMatch = same(match[1], repo.owner);
  const nameMatch = same(match[2], repo.name);
  return ownerMatch && nameMatch ? Number(match[3]) : null;
}

/**
 * #849: `prNumberFor` for a URL that a person or an agent typed. A runner's URL is trusted to name its own forge;
 * this one is not, so its origin must be the repository's host too.
 */
export function linkedPrNumber(repo: PrRepo & { host: string }, url: string): number | null {
  try {
    if (new URL(url).origin !== new URL(repo.host).origin) return null;
  } catch {
    return null;
  }
  return prNumberFor(repo, url);
}
