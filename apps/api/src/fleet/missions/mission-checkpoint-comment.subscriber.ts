import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { FleetReposService } from '../repos/fleet-repos.service';
import { checkpointComment, checkpointMarker } from './checkpoint-comment';
import { MISSION_REPOSITORY, type IMissionRepository } from './domain/mission.domain';
import { FLEET_MISSION_CHECKPOINT, parseMissionCheckpointPayload } from './mission-checkpoint-event';

/** How long before the checkpoint ended the search for its comment begins. */
const COMMENT_LOOKBACK_MS = 10 * 60_000;

/**
 * missions-attention US-006: posts the comment of a checkpoint on the mission's pull request: what the checkpoint
 * ended with, its findings and its forge link. It opens no transaction and writes nothing in koda, so it cannot
 * change the checkpoint's outcome. A failure of GitHub is thrown, so that the outbox tries the event again; a
 * comment that already holds the checkpoint's marker ends the handler without posting.
 */
@Injectable()
@SystemWriter('system.mission.advance')
export class MissionCheckpointCommentSubscriber implements OnModuleInit {
  private readonly logger = new Logger(MissionCheckpointCommentSubscriber.name);
  constructor(
    private readonly registry: FanOutPublisher,
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
    private readonly repos: FleetReposService,
    private readonly github: GitHubAppClient,
  ) {}

  onModuleInit(): void { this.registry.register(FLEET_MISSION_CHECKPOINT, this.handle); }

  readonly handle = async (payload: unknown): Promise<void> => {
    const p = parseMissionCheckpointPayload(payload);
    if (!p) { this.logger.warn(`${FLEET_MISSION_CHECKPOINT}: malformed payload skipped`); return; }
    const mission = await this.missions.findById(p.missionId);
    if (!mission) return;
    const checkpoint = (await this.missions.checkpoints(mission.id)).find((candidate) => candidate.id === p.checkpointId);
    if (!checkpoint || checkpoint.prNumber === null || checkpoint.finishedAt === null) return;
    const repo = await this.repos.findMissionRepo(mission.repoId);
    if (!repo || repo.projectDeleted || repo.githubInstallationId === null) {
      this.logger.warn(`${FLEET_MISSION_CHECKPOINT}: no repository to comment on for mission ${mission.id}`);
      return;
    }
    const { token } = await this.github.mintReviewToken(repo.githubInstallationId, repo.name);
    const since = new Date(checkpoint.finishedAt.getTime() - COMMENT_LOOKBACK_MS);
    const comments = await this.github.issueCommentsSince(token, repo.owner, repo.name, checkpoint.prNumber, since);
    if (comments.some((body) => body.includes(checkpointMarker(checkpoint.id)))) return;
    await this.github.createIssueComment(
      token, repo.owner, repo.name, checkpoint.prNumber, checkpointComment(mission, checkpoint),
    );
  };
}
