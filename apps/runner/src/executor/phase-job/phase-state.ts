import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const PHASE_STATE_FILE = 'phase-state.json';

/** What a phase started from, kept in the job directory for the steps after the agent. */
export interface PhaseState {
  startSha: string;
  defaultSha: string;
  mergeConflict: boolean;
  /** The exact text of the clone's `.git/config` before the agent ran. */
  gitConfig: string;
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
    const { startSha, defaultSha, mergeConflict, gitConfig } = value ?? {};
    return typeof startSha === 'string' && typeof defaultSha === 'string' && typeof mergeConflict === 'boolean' && typeof gitConfig === 'string'
      ? { startSha, defaultSha, mergeConflict, gitConfig }
      : null;
  } catch {
    return null;
  }
}
