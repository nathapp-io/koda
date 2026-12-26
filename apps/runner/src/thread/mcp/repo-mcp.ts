import { MCP_LOCK_VERSION, parseMcpConfig, parseMcpLock, type McpConfig, type McpLockFile, type McpServerConfig } from '@nathapp/nax-agent/mcp';
import { errorMessage } from '../../errors';
import { type Git, GitError, reasonFromError } from '../../executor/git';
import { GIT_REF_RE } from '../../executor/refs';
import { isOperationalFailure, refSha } from '../thread-worktree';

export interface RepoMcp {
  readonly servers: Record<string, McpServerConfig>;
  readonly lock: McpLockFile | undefined;
  readonly unlocked: string[];
  readonly warnings: string[];
}

export interface ReadRepoMcpInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly baseRef: string;
}

const empty = (warnings: string[] = []): RepoMcp => ({ servers: {}, lock: undefined, unlocked: [], warnings });
const noSuchFile = (error: unknown): boolean => error instanceof GitError && !isOperationalFailure(error);

async function showFile(git: Git, repoDir: string, sha: string, path: string): Promise<string | undefined> {
  try {
    return await git.ok(['show', `${sha}:${path}`], { cwd: repoDir });
  } catch (error) {
    if (noSuchFile(error)) return undefined;
    throw error;
  }
}

/** A warning for a lock file of another version, which nax reads as no lock. Malformed files get none. */
function lockVersionWarning(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null || !('version' in raw)) return undefined;
  const { version } = raw;
  if (typeof version !== 'number' || version === MCP_LOCK_VERSION) return undefined;
  return `MCP: the repository's .nax/mcp-lock.json is version ${version}, and this runner reads version ${MCP_LOCK_VERSION},`
    + ' so its tools are withheld; refresh it with nax mcp lock';
}

export async function readRepoMcp({ git, repoDir, baseRef }: ReadRepoMcpInput): Promise<RepoMcp> {
  if (!GIT_REF_RE.test(baseRef)) return empty([`MCP: base ref ${baseRef} not found`]);

  let sha: string | null;
  try {
    sha = await refSha(git, repoDir, `refs/remotes/origin/${baseRef}`);
    if (!sha) sha = await refSha(git, repoDir, `${baseRef}^{commit}`);
  } catch (error) {
    return empty([`MCP: could not read the repository MCP config: ${reasonFromError(error)}`]);
  }
  if (!sha) return empty([`MCP: base ref ${baseRef} not found`]);

  let configText: string | undefined;
  try {
    configText = await showFile(git, repoDir, sha, '.nax/config.json');
  } catch (error) {
    return empty([`MCP: could not read the repository MCP config: ${reasonFromError(error)}`]);
  }
  if (configText === undefined) return empty();

  let raw: unknown;
  try {
    raw = JSON.parse(configText) as unknown;
  } catch (error) {
    return empty([`MCP: the repository's .nax/config.json mcp block is invalid: ${errorMessage(error)}`]);
  }
  if (typeof raw !== 'object' || raw === null || !('mcp' in raw)) return empty();

  const parsed = parseMcpConfig((raw as Record<string, unknown>).mcp);
  if (!parsed.ok) return empty([`MCP: the repository's .nax/config.json mcp block is invalid: ${parsed.error}`]);

  const warnings: string[] = [];
  let lock: McpLockFile | undefined;
  try {
    const lockText = await showFile(git, repoDir, sha, '.nax/mcp-lock.json');
    if (lockText !== undefined) {
      try {
        const rawLock = JSON.parse(lockText) as unknown;
        lock = parseMcpLock(rawLock);
        const warning = lockVersionWarning(rawLock);
        if (warning !== undefined) warnings.push(warning);
      } catch {
        lock = undefined;
      }
    }
  } catch (error) {
    return empty([`MCP: could not read the repository MCP config: ${reasonFromError(error)}`]);
  }

  const servers: Record<string, McpServerConfig> = {};
  const unlocked: string[] = [];
  for (const [id, server] of Object.entries((parsed.config as McpConfig).servers)) {
    if (id === 'web' || id === 'koda') {
      warnings.push(`MCP: repository server ${id} uses a reserved id; skipped`);
      continue;
    }
    if (server.command !== undefined && !(lock && Object.hasOwn(lock.servers, id))) {
      unlocked.push(id);
      continue;
    }
    servers[id] = server;
  }
  return { servers, lock, unlocked, warnings };
}
