import type { EmbedderTool } from '@nathapp/nax-agent';
import { listFilesTool } from './list-files';
import { loadSkillTool } from './load-skill';
import { openWorktreeTool } from './open-worktree';
import { readSkillFileTool } from './read-skill-file';
import { searchRepoTool } from './search-repo';
import { deleteDocTool } from './delete-doc';
import type { ThreadToolContext } from './types';
import { writeDocTool } from './write-doc';

/** The thread agent's tools, in the order the agent sees them, as nax-agent embedder tools. */
export function buildThreadTools(ctx: ThreadToolContext): EmbedderTool[] {
  return [listFilesTool(ctx), searchRepoTool(ctx), loadSkillTool(ctx), readSkillFileTool(ctx), writeDocTool(ctx), deleteDocTool(ctx)];
}

/**
 * A PROJECT thread has no checkout of its own: only the skill tools. US-012: a session that holds worktrees gets,
 * beside them, the tool that opens one more and the `write_doc` that writes into a named repository's worktree. A
 * session with no worktree set keeps the skill tools alone.
 */
export function buildProjectThreadTools(ctx: ThreadToolContext): EmbedderTool[] {
  const skills = [loadSkillTool(ctx), readSkillFileTool(ctx)];
  if (ctx.worktrees === undefined) return skills;
  return [
    ...skills,
    ...(ctx.openWorktree === undefined ? [] : [openWorktreeTool(ctx.openWorktree)]),
    writeDocTool(ctx),
    deleteDocTool(ctx),
  ];
}
