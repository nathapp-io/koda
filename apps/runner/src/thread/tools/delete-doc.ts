import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { refused, refuseInvalidInput, symlinkOnPath } from './shared';
import type { ThreadTool, ThreadToolContext, ThreadToolResult } from './types';
import { resolveDocTarget } from './write-doc';

async function remove(ctx: ThreadToolContext, input: unknown, turnSignal?: AbortSignal): Promise<ThreadToolResult> {
  if (ctx.sessionSignal?.aborted || turnSignal?.aborted) return refused('delete cancelled');
  const target = resolveDocTarget(ctx, input);
  if (!('root' in target)) return target;
  const { root, path, repoId } = target;

  const linked = await symlinkOnPath(root, path);
  if (linked !== null) return refused(`refused symlink: ${linked}`);

  const file = join(root, path);
  // The same last ownership check as write_doc: a close cannot hand this worktree to a successor in between.
  if (ctx.sessionSignal?.aborted || turnSignal?.aborted) return refused('delete cancelled');
  let stats;
  try {
    stats = lstatSync(file);
  } catch {
    return refused(`no such file: ${path}`);
  }
  if (!stats.isFile()) return refused('not a regular file');
  const real = realpathSync(root);
  const parent = realpathSync(dirname(file));
  if (parent !== real && !parent.startsWith(`${real}${sep}`)) return refused('path escapes the worktree');

  unlinkSync(file);
  // #693: recorded like a write (0 bytes), so the worktree shows unpublished work and Publish commits the removal.
  ctx.onDocWritten?.(path, 0, repoId);
  return { content: `deleted ${path}` };
}

/**
 * #693: deletes an allowlisted markdown file from the worktree, under the same paths `write_doc` may write. To rename
 * a doc, write it under the new path and delete the old one. Nothing is committed: Publish commits the removal.
 */
export function deleteDocTool(ctx: ThreadToolContext): ThreadTool {
  const project = ctx.worktrees !== undefined;
  return {
    name: 'delete_doc',
    description: project
      ? 'Delete a markdown file from the worktree of the named repository, under docs/ or that worktree\'s feature .nax/features/<feature>/ directory. To rename a doc, write_doc it under the new path, then delete the old one. The removal is not committed; publishing the thread commits it.'
      : 'Delete a markdown file under docs/ or the thread feature\'s .nax/features/<feature>/ directory. To rename a doc, write_doc it under the new path, then delete the old one. The removal is not committed; publishing the thread commits it.',
    inputSchema: {
      type: 'object',
      properties: {
        ...(project ? { repo: { type: 'string', description: 'Repository as owner/name, whose worktree the file is deleted from.' } } : {}),
        path: { type: 'string', description: 'Repository-relative path of an allowlisted .md file.' },
      },
      required: project ? ['repo', 'path'] : ['path'],
      additionalProperties: false,
    },
    approval: 'never',
    run: (input, context) => refuseInvalidInput(() => remove(ctx, input, context?.signal)),
  };
}
