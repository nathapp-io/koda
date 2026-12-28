import { lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { errorMessage } from '../../errors';
import type { Git, GitResult } from '../git';
import { transportEnv } from '../workspace';
import { NO_REPLACE } from './protected-paths';

export interface PhaseRemote {
  readonly git: Git;
  readonly mirrorDir: string;
  readonly cloneUrl: string;
  readonly allowLocalCloneUrls: boolean;
  /** For one git call; unset keeps the wrapper's own. */
  readonly timeoutMs?: number;
  /** As read before the agent ran; unset reads them now. */
  readonly settings?: RemoteSettings;
}

export interface RemoteCall {
  readonly credentialHelper?: string | null;
  readonly signal?: AbortSignal;
}

export type RemoteGit = (args: readonly string[], call?: RemoteCall) => Promise<GitResult>;

/** What a host may need to reach the server at all; everything else of its git config stays out. */
const KEPT = [
  ['proxy', []],
  ['sslCAInfo', ['--type=path']],
  ['sslCAPath', ['--type=path']],
] as const;

export type RemoteSettings = readonly (readonly [key: (typeof KEPT)[number][0], value: string])[];

/** From the user's and the system's config, the way git would apply them to this URL. */
export async function readRemoteSettings({ git, mirrorDir, cloneUrl }: Pick<PhaseRemote, 'git' | 'mirrorDir' | 'cloneUrl'>): Promise<RemoteSettings> {
  if (!/^https?:/i.test(cloneUrl)) return [];
  const found = await Promise.all(KEPT.map(async ([key, type]) => {
    const result = await git.run(['config', ...type, '--get-urlmatch', `http.${key}`, cloneUrl], { cwd: mirrorDir, env: { GIT_DIR: mirrorDir } });
    return result.code === 0 ? [[key, result.stdout.replace(/\n$/, '')] as const] : [];
  }));
  return found.flat();
}

/** A line break or a NUL has no safe place in a config line: a setting whose value holds one is left out. */
const writable = (value: string): boolean => !/[\r\n]/.test(value) && !value.includes('\0');
const quoted = (value: string): string => `"${value.replace(/[\\"]/g, '\\$&')}"`;

/** A file rather than `-c`: a proxy URL may hold a password, and any local user can read a command line. */
const configText = (settings: RemoteSettings): string =>
  ['[http]', ...settings.filter(([, value]) => writable(value)).map(([key, value]) => `\t${key} = ${quoted(value)}`), ''].join('\n');

const CONFIG_FILE = '.gitconfig';

const HOME_PREFIX = '.no-config-';
/** The prefix and the six characters `mkdtemp` adds. */
const HOME_NAME = /^\.no-config-[A-Za-z0-9]{6}$/;

/**
 * An environment in which git reads no config of the user or the system: a rewrite there (`url.*.insteadOf` to SSH,
 * say) would send the call elsewhere, with the person's own key. The one user config is the file in the temporary
 * HOME, which holds the kept settings. git 2.30, which does not know `GIT_CONFIG_GLOBAL`, reads it as `$HOME`'s; the
 * variables cover a daemon that was started with one of them set.
 */
const noUserConfig = (home: string): Readonly<Record<string, string>> => ({
  HOME: home, XDG_CONFIG_HOME: home,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, CONFIG_FILE), GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: '',
});

/**
 * Talks to the assigned URL from the mirror, with only the mirror's settings. Each call is its own process group, so
 * that a time limit or an abort also ends the helpers of a server that does not answer.
 */
export async function withRemote<T>(remote: PhaseRemote, use: (run: RemoteGit) => Promise<T>): Promise<T> {
  const { git, mirrorDir, allowLocalCloneUrls, timeoutMs } = remote;
  const settings = remote.settings ?? await readRemoteSettings(remote);
  const home = await mkdtemp(join(dirname(mirrorDir), HOME_PREFIX));
  try {
    await writeFile(join(home, CONFIG_FILE), configText(settings), { mode: 0o600, flag: 'wx' });
    return await use((args, call = {}) => git.run(args, {
      cwd: mirrorDir, processGroup: true, credentialHelper: call.credentialHelper ?? null,
      ...(call.signal ? { signal: call.signal } : {}), ...(timeoutMs === undefined ? {} : { timeoutMs }),
      fileProtocol: allowLocalCloneUrls ? 'always' : 'never',
      env: { ...transportEnv(allowLocalCloneUrls), ...noUserConfig(home), ...NO_REPLACE, GIT_DIR: mirrorDir },
    }));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * At daemon start: the temporary HOMEs a killed daemon left beside the mirrors, which may hold a proxy password. No
 * path to one is stored and every call makes its own, so no job, live ones included, uses one after a restart. Links
 * are not followed; a failure is a warning.
 */
export async function sweepNoConfigFolders(mirrorRoot: string, warn: (message: string) => void): Promise<void> {
  try {
    const found = await lstat(mirrorRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (found === null || !found.isDirectory()) return;
    const entries = await readdir(mirrorRoot, { withFileTypes: true });
    for (const entry of entries.filter((candidate) => candidate.isDirectory() && HOME_NAME.test(candidate.name))) {
      await rm(join(mirrorRoot, entry.name), { recursive: true, force: true })
        .catch((error: unknown) => warn(`a temporary git folder could not be removed: ${errorMessage(error)}`));
    }
  } catch (error) {
    warn(`temporary git folders could not be swept: ${errorMessage(error)}`);
  }
}

/** True when `sha` is the head of the remote branch or an ancestor of it. A read token answers this. */
export async function remoteHolds(
  remote: PhaseRemote, branch: string, sha: string, call: RemoteCall = {},
): Promise<boolean> {
  return withRemote(remote, async (run) => {
    const ref = `refs/heads/${branch}`;
    const listed = await run(['ls-remote', '--', remote.cloneUrl, ref], call);
    const head = listed.code === 0 ? listed.stdout.split('\t')[0] : '';
    if (head === sha) return true;
    if (!head) return false;
    const fetched = await run(['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', remote.cloneUrl, `+${ref}:refs/koda/remote-head`], call);
    return fetched.code === 0 && (await run(['merge-base', '--is-ancestor', sha, 'refs/koda/remote-head'])).code === 0;
  });
}
