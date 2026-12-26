// apps/runner/src/credentials/forge-token-files.ts
import { createHash } from 'node:crypto';
import { readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureSocketDir } from './socket-dir';

/** Where an older runner put a job's token, inside the job directory. Only ever removed. */
export const LEGACY_TOKEN_FILE = 'forge-token';
const SUFFIX = '.forge';

/** What names a token file: one per job and lease. */
export interface ForgeTokenJob {
  readonly jobId: string;
  readonly leaseEpoch: number;
}

const digest = (text: string, length: number): string => createHash('sha256').update(text).digest('hex').slice(0, length);

/**
 * US-006, the one file exception to D88 (`A git token never goes to ... a file`): `nax bot review` accepts an injected
 * forge identity (nax feature `bot-forge-identity`, "K0") and rejects a login without a token file, and a GitHub App
 * token cannot answer "who am I". nax reads the file and deletes it at startup; the runner owns what is left behind.
 *
 * The files sit in the socket folder, which no sandboxed command may read. Every name starts with the runner's own
 * mark, so daemons sharing a folder remove only their own.
 */
export class ForgeTokenFiles {
  constructor(private readonly deps: { readonly socketDir: string; readonly runnerId: string; readonly uid: number }) {}

  path({ jobId, leaseEpoch }: ForgeTokenJob): string {
    const { socketDir, runnerId } = this.deps;
    return join(socketDir, `${this.mark()}-${digest(`${runnerId}:${jobId}:${leaseEpoch}`, 16)}${SUFFIX}`);
  }

  /** Created mode 0600 by the write itself; what was at the name is removed first, so nothing is written through it. */
  async write(job: ForgeTokenJob, token: string): Promise<string> {
    await ensureSocketDir(this.deps.socketDir, this.deps.uid);
    const path = this.path(job);
    await rm(path, { recursive: true, force: true });
    await writeFile(path, token, { mode: 0o600, flag: 'wx' });
    return path;
  }

  async remove(job: ForgeTokenJob): Promise<void> {
    await rm(this.path(job), { force: true });
  }

  /** This lease's file and every earlier one's: what a new attempt at a job starts without. */
  async removeAttempts(job: ForgeTokenJob): Promise<void> {
    const epochs = Array.from({ length: job.leaseEpoch }, (_value, index) => index + 1);
    await Promise.all(epochs.map((leaseEpoch) => this.remove({ jobId: job.jobId, leaseEpoch })));
  }

  /** At daemon start: this runner's files that belong to none of `running`. */
  async sweep(running: readonly ForgeTokenJob[]): Promise<void> {
    const kept = new Set(running.map((job) => this.path(job)));
    const names = await readdir(this.deps.socketDir).catch(() => [] as string[]);
    const stale = names
      .filter((name) => name.startsWith(`${this.mark()}-`) && name.endsWith(SUFFIX))
      .map((name) => join(this.deps.socketDir, name))
      .filter((path) => !kept.has(path));
    await Promise.all(stale.map((path) => rm(path, { force: true })));
  }

  private mark(): string {
    return digest(this.deps.runnerId, 8);
  }
}

/** At daemon start: removes what an older runner left in the job directories of jobs that are not running. */
export async function sweepLegacyTokens(workspaceRoot: string, runningJobIds: ReadonlySet<string>): Promise<void> {
  const jobs = join(workspaceRoot, '.jobs');
  const names = await readdir(jobs).catch(() => [] as string[]);
  await Promise.all(names
    .filter((name) => !runningJobIds.has(name))
    .map((name) => rm(join(jobs, name, LEGACY_TOKEN_FILE), { force: true }).catch(() => undefined)));
}
