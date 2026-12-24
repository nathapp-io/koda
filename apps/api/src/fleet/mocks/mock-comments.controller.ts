import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { PermissionService } from '../../permissions/permission.service';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { CreateMockCommentDto, EditMockCommentDto, MockCommentDto, ResolveMockCommentDto, SendMockCommentsDto, SendMockCommentsResultDto, parseSendMine } from './dto/mock-comment.dto';
import { toMockActor } from './mock-actor';
import { MockCommentSendService } from './mock-comment-send.service';
import { MockCommentsService } from './mock-comments.service';
import { MockReadService } from './mock-read.service';
import { projectMockScope, type MockScope } from './mock-scope';

/**
 * The comments of a mock. Every route first applies the mock read rule of `MockReadService`; a `:commentId` route
 * then requires the comment to be on `:mockId`.
 */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@ApiResponse({ status: 404, description: 'mocks.notFound, or mocks.commentNotFound' })
@Controller('projects/:slug/mocks/:mockId/comments')
export class MockCommentsController {
  constructor(
    private readonly reads: MockReadService,
    private readonly comments: MockCommentsService,
    private readonly sender: MockCommentSendService,
    private readonly permissions: PermissionService,
  ) {}

  @Get()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.read')
  @ApiOperation({ summary: "List a mock's comments with their replies, oldest first (mock.read)" })
  @ApiResponse({ status: 200, type: [MockCommentDto] })
  @ApiResponse({ status: 403, description: 'Project membership or mock.read is missing' })
  async list(@Param('mockId') mockId: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.reads.listComments(projectMockScope(ctx.project.id), mockId));
  }

  @Post()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.comment')
  @ApiOperation({ summary: 'Comment on a mock version, or reply to a comment (mock.comment)' })
  @ApiResponse({ status: 201, type: MockCommentDto })
  @ApiResponse({ status: 400, description: 'mocks.commentInvalid, mocks.commentVersion, or a malformed request' })
  @ApiResponse({ status: 403, description: 'Project membership or mock.comment is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived, or mocks.commentTooMany' })
  async create(
    @Param('mockId') mockId: string,
    @Body() dto: CreateMockCommentDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    const scope = projectMockScope(ctx.project.id);
    await this.reads.requireVisibleMock(scope, mockId);
    const created = await this.comments.create(toMockActor(principal), scope, mockId, dto);
    return JsonResponse.Ok(await this.reads.presentComment(created));
  }

  @Post('send')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires(['mock.comment', 'thread.message.send'])
  @ApiOperation({ summary: "Send a mock's open unsent comments to its thread as one message (mock.comment and thread.message.send)" })
  @ApiBody({ type: SendMockCommentsDto, required: false })
  @ApiResponse({ status: 200, type: SendMockCommentsResultDto, description: 'With mine and nothing to send: sent 0, messageId null' })
  @ApiResponse({ status: 400, description: 'mocks.input: mine is not a boolean' })
  @ApiResponse({ status: 403, description: 'Project membership, mock.comment or thread.message.send is missing, or the caller may not send into this thread' })
  @ApiResponse({ status: 409, description: "mocks.nothingToSend (only without mine), mocks.sendDiscarded, mocks.archived, threads.archived, or any other refusal of the thread's message route" })
  @ApprovalGated()
  async send(
    @Param('mockId') mockId: string,
    @Body() dto: SendMockCommentsDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    const options = { mine: parseSendMine(dto?.mine), actor: toMockActor(principal) };
    return JsonResponse.Ok(await this.sender.send({ ...projectMockScope(ctx.project.id), slug: ctx.project.slug }, mockId, options));
  }

  @Patch(':commentId')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.comment')
  @ApiOperation({ summary: 'Edit your own comment (mock.comment)' })
  @ApiResponse({ status: 200, type: MockCommentDto })
  @ApiResponse({ status: 400, description: 'mocks.commentInvalid, or a malformed request' })
  @ApiResponse({ status: 403, description: 'mocks.commentNotYours, or mock.comment is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async edit(
    @Param('mockId') mockId: string,
    @Param('commentId') commentId: string,
    @Body() dto: EditMockCommentDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    const scope = projectMockScope(ctx.project.id);
    await this.requireComment(scope, mockId, commentId);
    const edited = await this.comments.edit(toMockActor(principal), scope, commentId, dto.body);
    return JsonResponse.Ok(await this.reads.presentComment(edited));
  }

  @Delete(':commentId')
  @HttpCode(204)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires(['mock.comment', 'mock.manage'], { mode: 'any' })
  @ApiOperation({ summary: "Delete your own comment (mock.comment), or another author's (mock.manage); its replies stay" })
  @ApiResponse({ status: 204 })
  @ApiResponse({ status: 403, description: 'mocks.commentNotYours, or the key this comment needs is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async remove(
    @Param('mockId') mockId: string,
    @Param('commentId') commentId: string,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ): Promise<void> {
    const projectId = ctx.project.id;
    const scope = projectMockScope(projectId);
    await this.requireComment(scope, mockId, commentId);
    const comment = await this.permissions.can(principal, 'mock.comment', { projectId });
    const manage = await this.permissions.can(principal, 'mock.manage', { projectId });
    // `not-owner` is an own-row manager: the service compares the thread's creator.
    const manages = manage.allowed || manage.reason === 'not-owner' ? { canAny: manage.allowed } : undefined;
    const permissions = { canComment: comment.allowed, manage: manages };
    await this.comments.remove(toMockActor(principal), scope, commentId, permissions);
  }

  @Put(':commentId/resolved')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.comment')
  @ApiOperation({ summary: 'Resolve or reopen a top-level comment (mock.comment)' })
  @ApiResponse({ status: 200, type: MockCommentDto })
  @ApiResponse({ status: 400, description: 'mocks.commentInvalid (a reply), or a malformed request' })
  @ApiResponse({ status: 403, description: 'Project membership or mock.comment is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async setResolved(
    @Param('mockId') mockId: string,
    @Param('commentId') commentId: string,
    @Body() dto: ResolveMockCommentDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    const scope = projectMockScope(ctx.project.id);
    await this.requireComment(scope, mockId, commentId);
    const current = await this.comments.setResolved(toMockActor(principal), scope, commentId, dto.resolved);
    return JsonResponse.Ok(await this.reads.presentComment(current));
  }

  private async requireComment(scope: MockScope, mockId: string, commentId: string): Promise<void> {
    await this.reads.requireVisibleMock(scope, mockId);
    await this.comments.requireOnMock(mockId, commentId);
  }
}
