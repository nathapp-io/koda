import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { FleetReposService, type FlowRepo } from '../repos/fleet-repos.service';
import { CiSyncError } from './ci-forge';
import { repoNotFound } from './ci-route-scope';
import { CI_TARGET_LIST_MAX, CI_TARGET_REPOSITORY, type CiSyncFailure, type ICiTargetRepository } from './ci-target.domain';
import { CiTargetQueue } from './ci-target.queue';
import { CiTokenDto } from './dto/ci-token.dto';
import { GitLabSyncTokenService } from './gitlab-sync-token.service';

/** The failures a newly saved token may clear. */
const FAILURES_OF_A_TOKEN: readonly CiSyncFailure[] = ['token_missing', 'token_invalid', 'permission_missing'];

/** What GitLab, or the way to it, may say of a token being saved. */
const WORDED_FAILURES: readonly CiSyncFailure[] = [
  'token_invalid', 'permission_missing', 'destination_missing', 'provider_unreachable', 'provider_error',
  'token_scope_missing',
];

/** The most batches of failed targets one saved token queues. */
const REQUEUE_BATCHES_MAX = 50;

/** The GitLab sync token of one of a project's repos, as people manage it. */
@Injectable()
export class CiTokensService {
  private readonly logger = new Logger(CiTokensService.name);

  constructor(
    private readonly tokens: GitLabSyncTokenService,
    private readonly repos: FleetReposService,
    @Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository,
    private readonly queue: CiTargetQueue,
    private readonly activity: FleetActivityService,
    private readonly audit: AuditRecorder,
  ) {}

  async status(projectId: string, repoId: string): Promise<CiTokenDto> {
    await this.repoOf(projectId, repoId);
    return CiTokenDto.from(await this.tokens.status(repoId));
  }

  async save(actorId: string, projectId: string, repoId: string, token: string): Promise<CiTokenDto> {
    const repo = await this.repoOf(projectId, repoId);
    try {
      await this.tokens.save(actorId, repoId, token, async () => {
        await this.record(actorId, repo, 'saved');
        await this.queueFailed(repoId);
      });
    } catch (error) {
      // What GitLab, or the way to it, said of the token.
      if (error instanceof CiSyncError) {
        // Each word a check can answer has its own sentence: the word itself is for no one to read.
        const reason = WORDED_FAILURES.includes(error.failure) ? error.failure : 'provider_error';
        throw new AppException(422, {}, `fleet.ciToken.${reason}`, 422);
      }
      throw error;
    }
    return CiTokenDto.from(await this.tokens.status(repoId));
  }

  async remove(actorId: string, projectId: string, repoId: string): Promise<void> {
    const repo = await this.repoOf(projectId, repoId);
    await this.tokens.remove(repoId, () => this.record(actorId, repo, 'removed'));
  }

  /** Every target of the repo that waits for working access, inside the caller's transaction. */
  private async queueFailed(repoId: string): Promise<void> {
    let afterId: string | undefined;
    for (let batch = 0; batch < REQUEUE_BATCHES_MAX; batch += 1) {
      const targets = await this.repository.listByRepoFailed(repoId, FAILURES_OF_A_TOKEN, afterId);
      await this.queue.enqueue(targets);
      if (targets.length < CI_TARGET_LIST_MAX) return;
      afterId = targets[targets.length - 1]?.id;
    }
    this.logger.warn(`more failed targets than one token save queues: repoId=${repoId}`);
  }

  private async repoOf(projectId: string, repoId: string): Promise<FlowRepo> {
    const repo = await this.repos.findFlowRepo(repoId);
    if (!repo || repo.projectId !== projectId) throw repoNotFound();
    return repo;
  }

  /** Inside the caller's transaction. The token reaches neither entry. */
  private async record(actorId: string, repo: FlowRepo, change: 'saved' | 'removed'): Promise<void> {
    const fullName = `${repo.owner}/${repo.name}`;
    await this.activity.record({
      actorType: 'USER', actorId, action: `repo.ci_token_${change}`, entityType: 'repo', entityId: repo.id,
      projectId: repo.projectId, payload: { repo: fullName },
    });
    await this.audit.record({
      key: 'project.secret.update', resourceType: 'fleet-repo-ci-token', resourceId: repo.id,
      projectId: repo.projectId, summary: `CI sync access ${change} for ${fullName}`,
    });
  }
}
