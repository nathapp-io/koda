import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const PHASE_AGENT = 'koda-job-phase';

/**
 * nax gives an agent that declares no tools read-only ones, so the phase agent names what it writes with. It declares
 * no model: the job passes the mission's model.
 */
const PHASE_AGENT_FILE = `---
name: ${PHASE_AGENT}
description: Builds one phase of a koda mission.
tools: Read, Glob, Grep, Git, Write, Edit, Delete, Bash
---
You build one phase of a mission in this repository. Nobody can answer you while you run.
Do what the task says, commit your work with git, and never push.
`;

/**
 * `<naxHome>/agents/koda-job-phase.md`, rewritten at every start. Several phases may start at once, so it is put in
 * place with a rename and never deleted; the temporary name is not one nax scans.
 */
export async function writePhaseAgent(naxHome: string): Promise<void> {
  const dir = join(naxHome, 'agents');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${PHASE_AGENT}.md`);
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, PHASE_AGENT_FILE, { mode: 0o600 });
  await rename(tmp, path);
}
