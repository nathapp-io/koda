import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { WorktreeRemovalReason } from '../../common/protocol';
import type { ThreadSpecRefusalReason } from '@nathapp/fleet-protocol';
import type { ChatThreadHandoff, ThreadWriteResult } from '../domain/chat-thread.domain';

/**
 * thread-grow-in-place US-002: one worktree of a thread, as every thread read answers it. A REPO thread carries
 * exactly one (its creation repository); a PROJECT thread carries none until its agent opens one; a WORKSPACE thread
 * never carries one.
 *
 * Everything the thread row still says about its single checkout is answered here instead: the repository (`repoId`
 * and `repo` as `owner/name`), the branch (`feature`, `baseRef`), the published spec (`specPath`, `specPublished`),
 * the files write_doc touched (`writtenPaths`), the last Publish or Discard (`lastWrite`), whether the runner reported
 * the checkout stale (`stale`), and the PR and review state. Per-worktree handoff is added by US-006.
 *
 * thread-spec-panel-flow US-003: the spec identities live here too — the newest draft the runner uploaded
 * (`latestSpecVersion`, `latestSpecSha256`) and the hash of the spec the last publish committed
 * (`publishedSpecSha256`), which is the panel's only link to a published spec (a thread publish never pushes, so the
 * forge cannot serve one).
 */
export class ThreadWorktreeDto {
  @ApiPropertyOptional({ type: 'object', properties: { plan: { type: 'object', nullable: true, additionalProperties: true }, run: { type: 'object', nullable: true, additionalProperties: true } } }) handoff?: ChatThreadHandoff;
  @ApiProperty({ description: 'The worktree id' }) id: string;
  @ApiProperty({ description: 'The thread this worktree belongs to' }) threadId: string;
  @ApiProperty({ description: 'The repository of the worktree' }) repoId: string;
  @ApiProperty({
    nullable: true, type: String,
    description: 'The repository as `owner/name`; null only for a row read without its repository',
  }) repo: string | null;
  @ApiProperty({ description: 'The nax feature; the branch is `feat/<feature>`' }) feature: string;
  @ApiProperty({ description: 'The branch the worktree was opened from' }) baseRef: string;
  @ApiProperty({ description: 'Where the feature spec lives, `.nax/features/<feature>/spec.md`' }) specPath: string;
  @ApiProperty({ type: [String], description: 'Distinct paths write_doc touched since the last publish' }) writtenPaths: string[];
  @ApiProperty({ nullable: true, type: String, description: 'The sha of the last publish' }) publishedSha: string | null;
  @ApiProperty({ description: 'A publish has carried this worktree\'s feature spec' }) specPublished: boolean;
  @ApiProperty({ nullable: true, type: 'object', additionalProperties: true, description: 'The last Publish or Discard result' }) lastWrite: ThreadWriteResult | null;
  @ApiProperty({ description: 'The runner reported this checkout stale' }) stale: boolean;
  @ApiProperty({
    nullable: true, type: Number,
    description: 'The newest spec draft the runner uploaded for this checkout; null before the first upload',
  }) latestSpecVersion: number | null;
  @ApiProperty({
    nullable: true, type: String,
    description: 'Lowercase hex SHA-256 of the newest uploaded draft; null before the first upload',
  }) latestSpecSha256: string | null;
  @ApiProperty({
    nullable: true, type: String, enum: ['none', 'changes'],
    description: 'What the newest uploaded draft declares on its `UI impact:` line; null without one, or before the first upload',
  }) latestSpecUiImpact: 'none' | 'changes' | null;
  @ApiProperty({
    nullable: true, type: String,
    description: 'Lowercase hex SHA-256 of the spec the last publish committed; null when that publish carried none',
  }) publishedSpecSha256: string | null;
  @ApiProperty({ nullable: true, type: String }) prUrl: string | null;
  @ApiProperty({ nullable: true, type: Number }) prNumber: number | null;
  @ApiProperty({ nullable: true, type: String }) prError: string | null;
  @ApiProperty({ nullable: true, type: String }) prReviewJobId: string | null;
  @ApiProperty({ nullable: true, type: String }) prReviewError: string | null;
  @ApiProperty({
    nullable: true, type: 'object', description: 'The most recently refused spec upload, or null when no refusal is stored',
    properties: {
      reason: { type: 'string', enum: ['too_large', 'not_text', 'unreadable', 'hash_mismatch'] },
      bytes: { type: 'number', nullable: true },
      at: { type: 'string', format: 'date-time' },
    },
  }) specRefusal: { reason: ThreadSpecRefusalReason; bytes: number | null; at: string } | null;
  @ApiProperty({
    description: 'Whether the checkout holds work the owner has not published: a live worktree with written paths, whose newest draft differs from the published spec (worktree-cleanup US-004), or whose mocks are ahead',
  }) unpublished: boolean;
  @ApiProperty({
    description: 'Whether the thread\'s approved mocks differ from what this live worktree last published or skipped',
  }) mocksAhead: boolean;
  @ApiProperty({
    nullable: true, type: String,
    description: 'Why the last publish left the mocks out; null unless the skipped set is still the current one',
  }) mockSkipReason: string | null;
  @ApiProperty({
    nullable: true, type: String, enum: ['changes', 'undeclared'],
    description: 'The notice before a flow start: the published spec changes UI (`changes`) or does not say (`undeclared`) and no mock is committed; null when there is none',
  }) uiMockGap: 'changes' | 'undeclared' | null;
  @ApiProperty({
    type: [String],
    description: 'The committed mock paths the published spec does not name (a notice before a flow start, never a gate); empty on reads that do not look it up, such as the thread list',
  }) mockRefsUnnamed: string[];
  @ApiProperty({
    nullable: true, type: String,
    description: 'When the runner reported this worktree removed, as an ISO instant; null while it is live (worktree-cleanup US-004)',
  }) removedAt: string | null;
  @ApiProperty({
    nullable: true, type: String, enum: ['pr_done', 'idle'],
    description: 'Why the worktree was removed: `pr_done` after a merged PR, `idle` after the TTL; null while it is live (worktree-cleanup US-004)',
  }) removedReason: WorktreeRemovalReason | null;
  @ApiProperty({ type: Date }) createdAt: Date;
  @ApiProperty({ type: Date }) updatedAt: Date;
}
