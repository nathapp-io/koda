import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const PHASE_STATE_FILE = 'phase-state.json';

/** What a phase started from, kept in the job directory for the steps after the agent. */
export interface PhaseState {
  startSha: string;
  defaultSha: string;
  mergeConflict: boolean;
  /** The clone's `.git/config`, `info/attributes` and `config.worktree` before the agent ran; null when absent. */
  gitConfig: string;
  gitAttributes: string | null;
  gitWorktreeConfig: string | null;
  /** The commit the gates started on, and the one to push; absent until the gate step made it. */
  gatedSha?: string;
  /** Paths the untouched clone already differed on, with a hash of their bytes. */
  unchanged?: Readonly<Record<string, string>>;
}

export async function writePhaseState(jobDir: string, state: PhaseState): Promise<void> {
  const path = join(jobDir, PHASE_STATE_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
  await rename(tmp, path);
}

/** Null when there is no state this runner wrote whole. */
export async function readPhaseState(jobDir: string): Promise<PhaseState | null> {
  try {
    const value = JSON.parse(await readFile(join(jobDir, PHASE_STATE_FILE), 'utf8')) as Partial<PhaseState> | null;
    const { startSha, defaultSha, mergeConflict, gitConfig, gitAttributes, gitWorktreeConfig, gatedSha, unchanged } = value ?? {};
    const optional = (text: unknown): text is string | null => text === null || typeof text === 'string';
    return typeof startSha === 'string' && typeof defaultSha === 'string' && typeof mergeConflict === 'boolean' && typeof gitConfig === 'string'
      && optional(gitAttributes) && optional(gitWorktreeConfig)
      ? { startSha, defaultSha, mergeConflict, gitConfig, gitAttributes, gitWorktreeConfig, ...(typeof gatedSha === 'string' ? { gatedSha } : {}), ...(typeof unchanged === 'object' && unchanged !== null ? { unchanged } : {}) }
      : null;
  } catch {
    return null;
  }
}
