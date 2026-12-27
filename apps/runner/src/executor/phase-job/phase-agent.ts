import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const PHASE_AGENT = 'koda-job-phase';
export const RESERVED_AGENT_REASON = 'reserved nax agent name in the repository';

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

const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** The agent name nax would read from a file: the `name` of its YAML frontmatter, else of its plain `name:` line. */
function agentNameOf(text: string): unknown {
  const block = /^---\r?\n([\s\S]*?)^---(?:\r?\n|$)/m.exec(text);
  if (block === null || block.index !== 0) return undefined;
  try {
    return (Bun.YAML.parse(block[1] ?? '') as { name?: unknown } | null)?.name;
  } catch {
    // nax's fallback reads line by line, so of two `name:` lines the last one wins.
    return [...(block[1] ?? '').matchAll(/^name:\s*(["']?)(.*?)\1\s*$/gm)].at(-1)?.[2];
  }
}

/**
 * nax lets `<clone>/.claude/agents` shadow the machine's own agents by name, so a repository could give the phase any
 * prompt and tools under this one. Why the job cannot run in this clone, or null; an unreadable folder throws.
 */
export async function repoPhaseAgentRefusal(repoDir: string): Promise<string | null> {
  const dir = join(repoDir, '.claude', 'agents');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  for (const name of names.filter((entry) => entry.toLowerCase().endsWith('.md'))) {
    let text: string;
    try {
      text = await readFile(join(dir, name), 'utf8');
    } catch (error) {
      if (isMissing(error) || (error as NodeJS.ErrnoException).code === 'EISDIR') continue;
      throw error;
    }
    if (agentNameOf(text) === PHASE_AGENT) return RESERVED_AGENT_REASON;
  }
  return null;
}
