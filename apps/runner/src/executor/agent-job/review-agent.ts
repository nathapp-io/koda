import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuleOverrideAssign } from '@nathapp/fleet-protocol';

export const REVIEW_AGENT = 'koda-job-review';

/**
 * nax lets an agent file of the repository shadow a built-in agent of the same name, so the runner owns the reviewer
 * of a mission checkpoint. It declares no model: the job passes the mission's review model.
 */
const REVIEW_AGENT_FILE = `---
name: ${REVIEW_AGENT}
description: Reviews one checkpoint of a koda mission.
tools: Read, Glob, Grep, Git
---
You review one checkpoint of a mission in this repository. Read the diff and the code it touches, make no changes,
and report what the task asks for.
`;

/**
 * `<naxHome>/agents/koda-job-review.md`, rewritten at every start. Several reviews may start at once, so it is put in
 * place with a rename and never deleted; the temporary name is not one nax scans.
 */
export async function writeReviewAgent(naxHome: string): Promise<void> {
  const dir = join(naxHome, 'agents');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${REVIEW_AGENT}.md`);
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, REVIEW_AGENT_FILE, { mode: 0o600 });
  await rename(tmp, path);
}

/** The instruction files nax's native sessions add to a session's system prompt. */
const INSTRUCTION_NAMES = new Set(['AGENTS.OVERRIDE.MD', 'AGENTS.MD', 'CLAUDE.MD']);

/** NFKC then upper case, so a disk that ignores case opens every spelling of the same name. */
const isInstructionFile = (name: string): boolean => INSTRUCTION_NAMES.has(name.normalize('NFKC').toUpperCase());

/**
 * US-002: nax adds `AGENTS.override.md`, `AGENTS.md` and `CLAUDE.md` of the work folder and of every folder a tool
 * touches to the system prompt, and no setting of `nax agents run` turns that off. A review job sees none of them, so
 * the repository cannot tell its reviewer what to say. The walk reads the disk, so ignored files count too; it skips
 * folders whose name starts with a dot, and never follows a link (a link with such a name is itself deleted). The
 * reviewer still sees changes to these files in the diff, which compares commits.
 */
export async function removeInstructionFiles(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.')) await removeInstructionFiles(path);
      continue;
    }
    if (isInstructionFile(entry.name)) await rm(path, { force: true });
  }
}

/**
 * US-002: a review job gets no rule of the checkout. nax puts the rules of `.nax/rules/` into every agent's prompt,
 * so a phase could tell its reviewer to report nothing. The assign's override (which a person wrote in koda) still
 * applies; it always replaces the repository's and every package's rules. Without one, the job gets an override of
 * no rules. `sha256` is not read by `materializeRuleOverride`; it is kept when the assign carries one.
 */
export function reviewRuleOverride(override: RuleOverrideAssign | undefined): RuleOverrideAssign {
  return {
    sha256: override?.sha256 ?? '',
    rulesMode: 'replace',
    rules: override?.rules ?? [],
    ...(override?.context === undefined ? {} : { context: override.context }),
  };
}
