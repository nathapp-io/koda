import { Logger } from '@nestjs/common';
import { noopLastErrors, outboxRecord } from '../../../test/helpers/outbox-record';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { checkpointComment, checkpointMarker } from './checkpoint-comment';
import type { CheckpointRecord, MissionRecord } from './domain/mission.domain';
import { FLEET_MISSION_CHECKPOINT, parseMissionCheckpointPayload } from './mission-checkpoint-event';
import { MissionCheckpointCommentSubscriber } from './mission-checkpoint-comment.subscriber';

const FINISHED_AT = new Date('2026-12-28T12:00:00Z');
const TEN_MINUTES_EARLIER = new Date(FINISHED_AT.getTime() - 10 * 60_000);
const PAYLOAD = { checkpointId: 'cp1', missionId: 'm1', projectId: 'p1' };

const missionRecord = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md',
  planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: 'x/y', reviewModel: 'x/reviewer', mergeAllowed: false, costCapUsd: '5.0000', maxPhases: 50,
  phaseTimeoutSec: 3600, protectedPaths: [], state: 'RUNNING', stopReason: null, stopDetail: null,
  spentUsd: '0.0000', createdByType: 'USER', createdById: 'u1', approvalRequestId: 'a1', ...over,
});

const checkpointRecord = (over: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  id: 'cp1', missionId: 'm1', number: 1, phaseNumber: 2, headSha: 'head1', baseSha: 'base1',
  prNumber: 7, prUrl: 'https://github.com/acme/app/pull/7', changes: [], violations: [],
  reviewAttempt: 1, reviewJobId: 'j1', reviewed: true, findings: [], ciState: 'green',
  preparedAt: FINISHED_AT, ciReadAt: null, waitSince: null, outcome: 'clean', detail: null,
  createdAt: FINISHED_AT, finishedAt: FINISHED_AT, mergeOutcome: null, mergeSha: null, ...over,
});

const APP_REPO = {
  id: 'r1', projectId: 'p1', owner: 'acme', name: 'app', githubInstallationId: 77n,
  defaultBranch: 'main', provider: 'github', missionMerge: false, projectDeleted: false,
};

function harness(options: {
  mission?: MissionRecord | null; checkpoint?: CheckpointRecord | null; repo?: typeof APP_REPO | null;
} = {}) {
  const mission = 'mission' in options ? options.mission : missionRecord();
  const checkpoint = 'checkpoint' in options ? options.checkpoint : checkpointRecord();
  const repo = 'repo' in options ? options.repo : APP_REPO;
  const missions = {
    findById: vi.fn(async (): Promise<MissionRecord | null> => mission ?? null),
    checkpoints: vi.fn(async (): Promise<CheckpointRecord[]> => (checkpoint ? [checkpoint] : [])),
  };
  const repos = { findMissionRepo: vi.fn(async () => repo) };
  const github = {
    mintReviewToken: vi.fn(async () => ({ token: 'review-token', expiresAt: new Date() })),
    issueCommentsSince: vi.fn(async (): Promise<string[]> => []),
    createIssueComment: vi.fn(async (): Promise<void> => undefined),
  };
  const publisher: FanOutPublisher = new FanOutPublisher(noopLastErrors);
  const subscriber = new MissionCheckpointCommentSubscriber(
    publisher, missions as never, repos as never, github as never,
  );
  subscriber.onModuleInit();
  return {
    subscriber, publisher, missions, repos, github,
    mission: missionRecord() as MissionRecord,
    checkpoint: checkpointRecord(),
    publish: (payload: unknown = PAYLOAD) => publisher.publish(outboxRecord(FLEET_MISSION_CHECKPOINT, payload)),
  };
}

describe('MissionCheckpointCommentSubscriber', () => {
  afterEach(() => vi.clearAllMocks());

  it('AC-6: publishes the event and posts the checkpoint comment with the review token', async () => {
    const h = harness();
    await h.publish();
    expect(h.github.mintReviewToken).toHaveBeenCalledExactlyOnceWith(77n, 'app');
    expect(h.github.createIssueComment).toHaveBeenCalledTimes(1);
    expect(h.github.createIssueComment).toHaveBeenCalledWith(
      'review-token', 'acme', 'app', 7, checkpointComment(h.mission, h.checkpoint),
    );
  });

  it('AC-7: a comment that holds the checkpoint marker already posts nothing', async () => {
    const h = harness();
    h.github.issueCommentsSince.mockResolvedValue([`some text\n${checkpointMarker('cp1')}\nmore`]);
    await h.publish();
    expect(h.github.createIssueComment).not.toHaveBeenCalled();
  });

  it('AC-8: a comment with the marker of another checkpoint does not stop the post', async () => {
    const h = harness();
    h.github.issueCommentsSince.mockResolvedValue([checkpointMarker('cp2')]);
    await h.publish();
    expect(h.github.createIssueComment).toHaveBeenCalledTimes(1);
  });

  it('AC-9: asks for the comments since ten minutes before the checkpoint finished', async () => {
    const h = harness();
    await h.publish();
    expect(h.github.issueCommentsSince).toHaveBeenCalledExactlyOnceWith(
      'review-token', 'acme', 'app', 7, TEN_MINUTES_EARLIER,
    );
  });

  it('AC-10: a refusal of GitHub rejects the publish so the outbox tries the event again', async () => {
    const h = harness();
    h.github.createIssueComment.mockRejectedValue(new Error('github refused the comment'));
    await expect(h.publish()).rejects.toThrow(/github refused the comment/);
  });

  it('AC-11: a repository that is gone ends without a token and without an error', async () => {
    const h = harness({ repo: null });
    await expect(h.publish()).resolves.toBeUndefined();
    expect(h.repos.findMissionRepo).toHaveBeenCalledWith('r1');
    expect(h.github.mintReviewToken).not.toHaveBeenCalled();
    expect(h.github.createIssueComment).not.toHaveBeenCalled();
  });

  it('AC-11: a repository of a deleted project ends without a token and without an error', async () => {
    const h = harness({ repo: { ...APP_REPO, projectDeleted: true } });
    await expect(h.publish()).resolves.toBeUndefined();
    expect(h.github.mintReviewToken).not.toHaveBeenCalled();
    expect(h.github.createIssueComment).not.toHaveBeenCalled();
  });

  it('AC-11: a repository without an installation ends without a token and without an error', async () => {
    const h = harness({ repo: { ...APP_REPO, githubInstallationId: null } });
    await expect(h.publish()).resolves.toBeUndefined();
    expect(h.github.mintReviewToken).not.toHaveBeenCalled();
    expect(h.github.createIssueComment).not.toHaveBeenCalled();
  });

  it('AC-12: a malformed payload ends with a warning and posts nothing', async () => {
    const h = harness();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(h.publish({ checkpointId: 'cp1' })).resolves.toBeUndefined();
    expect(h.missions.findById).not.toHaveBeenCalled();
    expect(h.github.mintReviewToken).not.toHaveBeenCalled();
    expect(h.github.createIssueComment).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('AC-12: a mission that is gone ends without an error and posts nothing', async () => {
    const h = harness({ mission: null });
    await expect(h.publish()).resolves.toBeUndefined();
    expect(h.missions.checkpoints).not.toHaveBeenCalled();
    expect(h.github.mintReviewToken).not.toHaveBeenCalled();
    expect(h.github.createIssueComment).not.toHaveBeenCalled();
  });

  it('AC-12: a checkpoint that is gone ends without an error and posts nothing', async () => {
    const h = harness({ checkpoint: null });
    await expect(h.publish()).resolves.toBeUndefined();
    expect(h.repos.findMissionRepo).not.toHaveBeenCalled();
    expect(h.github.mintReviewToken).not.toHaveBeenCalled();
    expect(h.github.createIssueComment).not.toHaveBeenCalled();
  });
});

describe('parseMissionCheckpointPayload', () => {
  it('answers the ids of a valid payload', () => {
    expect(parseMissionCheckpointPayload(PAYLOAD)).toEqual(PAYLOAD);
  });

  it('answers null for anything else', () => {
    expect(parseMissionCheckpointPayload(null)).toBeNull();
    expect(parseMissionCheckpointPayload('fleet_mission_checkpoint')).toBeNull();
    expect(parseMissionCheckpointPayload({ missionId: 'm1', projectId: 'p1' })).toBeNull();
    expect(parseMissionCheckpointPayload({ checkpointId: '', missionId: 'm1', projectId: 'p1' })).toBeNull();
    expect(parseMissionCheckpointPayload({ checkpointId: 'cp1', missionId: 3, projectId: 'p1' })).toBeNull();
    expect(parseMissionCheckpointPayload({ checkpointId: 'cp1', missionId: 'm1' })).toBeNull();
  });
});
