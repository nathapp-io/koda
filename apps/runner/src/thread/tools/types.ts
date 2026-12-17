import type { EmbedderTool, EmbedderToolContext } from '@nathapp/nax-agent';
import type { ThreadSkillSource } from '@nathapp/fleet-protocol';
import type { Git } from '../../executor/git';
import type { ProjectWorktreeSet } from '../project-worktrees';
import type { OpenWorktreeToolContext } from './open-worktree';

export interface ThreadToolContext {
  worktree: string;
  skillsRoot: string;
  skills: ThreadSkillSource[];
  git: Git;
  searchTimeoutMs: number;
  nowMs: () => number;
  /** The thread's feature slug. Absent: only `docs/**` is allowlisted (no `.nax/features/<feature>/` prefix can match). */
  feature?: string;
  /**
   * US-012: the PROJECT session's worktrees. Absent, the session has none: `write_doc` keeps its REPO shape and
   * `koda_open_worktree` is not offered. Present, `write_doc` takes a `repo` and writes only into that repository's
   * worktree, under the paths its feature allows.
   */
  worktrees?: ProjectWorktreeSet;
  /** US-012: what `koda_open_worktree` needs; absent, the tool is not offered even when a worktree set is. */
  openWorktree?: OpenWorktreeToolContext;
  /** Aborted when the owning session closes or halts. */
  sessionSignal?: AbortSignal;
  /**
   * Called after write_doc has written a file; the session counts and reports the write through it. US-012: a PROJECT
   * write names the repository whose worktree it wrote.
   */
  onDocWritten?: (path: string, bytes: number, repoId?: string) => void;
}

export interface ThreadToolResult {
  content: string;
  isError?: boolean;
}

/**
 * A thread tool. Assignable to nax-agent's EmbedderTool (its run ignores the session context),
 * so buildThreadTools hands the set straight to a session. Approval is always 'never'.
 */
export interface ThreadTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: EmbedderTool['inputSchema'];
  readonly approval: 'never';
  run(input: unknown, context?: EmbedderToolContext): Promise<ThreadToolResult>;
}
