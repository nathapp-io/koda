import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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
}

export interface RemoteCall {
  readonly credentialHelper?: string | null;
  readonly signal?: AbortSignal;
}

export type RemoteGit = (args: readonly string[], call?: RemoteCall) => Promise<GitResult>;

/** What a host may need to reach the server at all; everything else of its git config stays out. */
const KEPT: readonly (readonly [string, readonly string[]])[] = [
  ['http.proxy', []],
  ['http.sslCAInfo', ['--type=path']],
  ['http.sslCAPath', ['--type=path']],
];

/** As `-c` arguments, read from the user's and the system's config the way git would apply them to this URL. */
async function keptSettings({ git, mirrorDir, cloneUrl }: PhaseRemote): Promise<string[]> {
  if (!/^https?:/i.test(cloneUrl)) return [];
  const found = await Promise.all(KEPT.map(async ([key, type]) => {
    const result = await git.run(['config', ...type, '--get-urlmatch', key, cloneUrl], { cwd: mirrorDir, env: { GIT_DIR: mirrorDir } });
    return result.code === 0 ? ['-c', `${key}=${result.stdout.replace(/\n$/, '')}`] : [];
  }));
  return found.flat();
}

/**
 * An environment in which git reads no config of the user or the system: a rewrite there (`url.*.insteadOf` to SSH,
 * say) would send the call elsewhere, with the person's own key. An empty HOME does it on git 2.30, which does not
 * know `GIT_CONFIG_GLOBAL`; the variables cover a daemon that was started with one of them set.
 */
const noUserConfig = (home: string): Readonly<Record<string, string>> => ({
  HOME: home, XDG_CONFIG_HOME: home,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: '',
});

/**
 * Talks to the assigned URL from the mirror, with only the mirror's settings. Each call is its own process group, so
 * that a time limit or an abort also ends the helpers of a server that does not answer.
 */
export async function withRemote<T>(remote: PhaseRemote, use: (run: RemoteGit) => Promise<T>): Promise<T> {
  const { git, mirrorDir, allowLocalCloneUrls, timeoutMs } = remote;
  const kept = await keptSettings(remote);
  const home = await mkdtemp(join(dirname(mirrorDir), '.no-config-'));
  try {
    return await use((args, call = {}) => git.run([...kept, ...args], {
      cwd: mirrorDir, processGroup: true, credentialHelper: call.credentialHelper ?? null,
      ...(call.signal ? { signal: call.signal } : {}), ...(timeoutMs === undefined ? {} : { timeoutMs }),
      fileProtocol: allowLocalCloneUrls ? 'always' : 'never',
      env: { ...transportEnv(allowLocalCloneUrls), ...noUserConfig(home), ...NO_REPLACE, GIT_DIR: mirrorDir },
    }));
  } finally {
    await rm(home, { recursive: true, force: true });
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
