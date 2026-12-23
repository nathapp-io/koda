import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { isAgentPrincipal, type KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { CreateMockCommentDto, EditMockCommentDto, MockCommentDto, ResolveMockCommentDto, SendMockCommentsResultDto } from './dto/mock-comment.dto';
import { MockCommentSendService } from './mock-comment-send.service';
import { MockCommentsService } from './mock-comments.service';
import { MockReadService } from './mock-read.service';
import type { Actor } from './mocks.service';

const toActor = (principal: KodaPrincipal): Actor => ({
  type: isAgentPrincipal(principal) ? 'AGENT' : 'USER',
  id: principal.id,
});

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
  ) {}

  @Get()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.read')
  @ApiOperation({ summary: "List a mock's comments with their replies, oldest first (mock.read)" })
  @ApiResponse({ status: 200, type: [MockCommentDto] })
  @ApiResponse({ status: 403, description: 'Project membership or mock.read is missing' })
  async list(@Param('mockId') mockId: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.reads.listComments(ctx.project.id, mockId));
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
    await this.reads.requireVisibleMock(ctx.project.id, mockId);
    const created = await this.comments.create(toActor(principal), ctx.project.id, mockId, dto);
    return JsonResponse.Ok(await this.reads.presentComment(created));
  }

  @Post('send')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires(['mock.comment', 'thread.message.send'])
  @ApiOperation({ summary: "Send a mock's open unsent comments to its thread as one message (mock.comment and thread.message.send)" })
  @ApiResponse({ status: 200, type: SendMockCommentsResultDto })
  @ApiResponse({ status: 403, description: 'Project membership, mock.comment or thread.message.send is missing, or the caller may not send into this thread' })
  @ApiResponse({ status: 409, description: "mocks.nothingToSend, mocks.sendDiscarded, mocks.archived, threads.archived, or any other refusal of the thread's message route" })
  @ApprovalGated()
  async send(@Param('mockId') mockId: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.sender.send(ctx.project, mockId));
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
    await this.requireComment(ctx.project.id, mockId, commentId);
    const edited = await this.comments.edit(toActor(principal), ctx.project.id, commentId, dto.body);
    return JsonResponse.Ok(await this.reads.presentComment(edited));
  }

  @Delete(':commentId')
  @HttpCode(204)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('mock.comment')
  @ApiOperation({ summary: 'Delete your own comment; its replies stay (mock.comment)' })
  @ApiResponse({ status: 204 })
  @ApiResponse({ status: 403, description: 'mocks.commentNotYours, or mock.comment is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async remove(
    @Param('mockId') mockId: string,
    @Param('commentId') commentId: string,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ): Promise<void> {
    await this.requireComment(ctx.project.id, mockId, commentId);
    await this.comments.remove(toActor(principal), ctx.project.id, commentId);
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
    await this.requireComment(ctx.project.id, mockId, commentId);
    const current = await this.comments.setResolved(toActor(principal), ctx.project.id, commentId, dto.resolved);
    return JsonResponse.Ok(await this.reads.presentComment(current));
  }

  private async requireComment(projectId: string, mockId: string, commentId: string): Promise<void> {
    await this.reads.requireVisibleMock(projectId, mockId);
    await this.comments.requireOnMock(mockId, commentId);
  }
}
