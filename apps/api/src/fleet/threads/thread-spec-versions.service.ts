import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from './domain/chat-thread.domain';
import {
  THREAD_SPEC_VERSION_REPOSITORY,
  type ThreadSpecVersionRepository,
  type ThreadSpecVersionSummary,
} from './domain/thread-spec-version.domain';

/** A version path parameter: digits only, and a positive 32-bit integer once read. */
const VERSION_PATH = /^[1-9][0-9]{0,9}$/;

/** One stored draft with its text: the single-version route's whole answer. */
export interface ThreadSpecVersionWithContent extends ThreadSpecVersionSummary {
  content: string;
}

/**
 * thread-spec-panel-flow US-003: the panel's read of a worktree's stored spec drafts.
 *
 * The read rule is `GET /projects/:slug/threads/:id`'s — `thread.read` at the guard, the thread resolved inside the
 * project the slug names — so a caller who cannot read the thread is answered exactly as the thread read answers
 * them, and a thread of another project is `threads.notFound` here too.
 *
 * The worktree is looked up by `repoId` among the thread's own worktrees; a repository the thread has no worktree on
 * holds no drafts, so the list is empty and a single-version read is `threads.specVersionNotFound`.
 */
@Injectable()
export class ThreadSpecVersionsService {
  constructor(
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'get'>,
    @Inject(THREAD_SPEC_VERSION_REPOSITORY) private readonly versions: ThreadSpecVersionRepository,
  ) {}

  /** The worktree's stored drafts, newest first, each without its text. */
  async list(projectId: string, threadId: string, repoId: string): Promise<ThreadSpecVersionSummary[]> {
    const worktreeId = await this.worktreeIdOf(projectId, threadId, repoId);
    if (!worktreeId) return [];
    return this.versions.listVersions(worktreeId);
  }

  /**
   * One stored draft, its text included. A `version` that is not a positive integer is the route's own 400 (the
   * path parameter is user input, and `1.5` or `abc` names no draft); an absent draft is `threads.specVersionNotFound`.
   * The answer is the route's contract and nothing more: the stored row's id, worktree and job stay inside the API.
   */
  async get(projectId: string, threadId: string, repoId: string, version: string): Promise<ThreadSpecVersionWithContent> {
    if (!VERSION_PATH.test(version)) throw new ValidationAppException({ reason: 'version' }, 'threads.input');
    const worktreeId = await this.worktreeIdOf(projectId, threadId, repoId);
    const draft = worktreeId ? await this.versions.findVersion(worktreeId, Number(version)) : null;
    if (!draft) throw new NotFoundAppException({}, 'threads.specVersionNotFound');
    return { version: draft.version, sha256: draft.sha256, bytes: draft.bytes, createdAt: draft.createdAt, content: draft.content };
  }

  /**
   * The thread's worktree on `repoId`, or null when the thread has none. A thread that is not in the project (or gone)
   * is `threads.notFound`, exactly as the thread read answers it.
   */
  private async worktreeIdOf(projectId: string, threadId: string, repoId: string): Promise<string | null> {
    const thread = await this.threads.get({ kind: 'project', projectId }, threadId);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    return thread.worktrees.find((worktree) => worktree.repoId === repoId)?.id ?? null;
  }
}
