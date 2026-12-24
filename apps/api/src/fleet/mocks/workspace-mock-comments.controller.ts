import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { PermissionService } from '../../permissions/permission.service';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CreateMockCommentDto, EditMockCommentDto, MockCommentDto, ResolveMockCommentDto, SendMockCommentsDto, SendMockCommentsResultDto, parseSendMine } from './dto/mock-comment.dto';
import { toMockActor } from './mock-actor';
import { commentDeletePermissions } from './mock-comment-delete-permissions';
import { MockCommentSendService } from './mock-comment-send.service';
import { MockCommentsService } from './mock-comments.service';
import { MockReadService } from './mock-read.service';
import { WorkspaceMockDoor } from './workspace-mock-door';

/** The comments of a workspace thread's mock. Every route first passes `WorkspaceMockDoor`. */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@ApiResponse({ status: 404, description: 'threads.notFound, mocks.notFound, or mocks.commentNotFound' })
@Controller('threads/:id/mocks/:mockId/comments')
export class WorkspaceMockCommentsController {
  constructor(
    private readonly door: WorkspaceMockDoor,
    private readonly reads: MockReadService,
    private readonly comments: MockCommentsService,
    private readonly sender: MockCommentSendService,
    private readonly permissions: PermissionService,
  ) {}

  @Get()
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.read')
  @ApiOperation({ summary: "List a workspace mock's comments with their replies, oldest first (mock.workspace.read)" })
  @ApiResponse({ status: 200, type: [MockCommentDto] })
  @ApiResponse({ status: 403, description: 'mock.workspace.read is missing' })
  async list(@Param('id') id: string, @Param('mockId') mockId: string, @Principal() principal: KodaPrincipal) {
    const scope = await this.door.mock(principal.id, id, mockId);
    return JsonResponse.Ok(await this.reads.listComments(scope, mockId));
  }

  @Post()
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.comment')
  @ApiOperation({ summary: 'Comment on a version of a workspace mock, or reply to a comment (mock.workspace.comment)' })
  @ApiResponse({ status: 201, type: MockCommentDto })
  @ApiResponse({ status: 400, description: 'mocks.commentInvalid, mocks.commentVersion, or a malformed request' })
  @ApiResponse({ status: 403, description: 'mock.workspace.comment is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived, or mocks.commentTooMany' })
  async create(
    @Param('id') id: string,
    @Param('mockId') mockId: string,
    @Body() dto: CreateMockCommentDto,
    @Principal() principal: KodaPrincipal,
  ) {
    const scope = await this.door.mock(principal.id, id, mockId);
    const created = await this.comments.create(toMockActor(principal), scope, mockId, dto);
    return JsonResponse.Ok(await this.reads.presentComment(created));
  }

  @Post('send')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires(['mock.workspace.comment', 'thread.workspace.message.send'])
  @ApiOperation({ summary: "Send a workspace mock's open unsent comments to its thread as one message (mock.workspace.comment and thread.workspace.message.send)" })
  @ApiBody({ type: SendMockCommentsDto, required: false })
  @ApiResponse({ status: 200, type: SendMockCommentsResultDto, description: 'With mine and nothing to send: sent 0, messageId null' })
  @ApiResponse({ status: 400, description: 'mocks.input: mine is not a boolean' })
  @ApiResponse({ status: 403, description: 'mock.workspace.comment or thread.workspace.message.send is missing, or thread.create is refused in the home project' })
  @ApiResponse({ status: 409, description: "mocks.nothingToSend (only without mine), mocks.sendDiscarded, mocks.archived, threads.archived, or any other refusal of the thread's message route" })
  @ApprovalGated()
  async send(
    @Param('id') id: string,
    @Param('mockId') mockId: string,
    @Body() dto: SendMockCommentsDto,
    @Principal() principal: KodaPrincipal,
  ) {
    const scope = await this.door.mock(principal.id, id, mockId);
    const options = { mine: parseSendMine(dto?.mine), actor: toMockActor(principal) };
    return JsonResponse.Ok(await this.sender.send(scope, mockId, options));
  }

  @Patch(':commentId')
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.comment')
  @ApiOperation({ summary: 'Edit your own comment on a workspace mock (mock.workspace.comment)' })
  @ApiResponse({ status: 200, type: MockCommentDto })
  @ApiResponse({ status: 400, description: 'mocks.commentInvalid, or a malformed request' })
  @ApiResponse({ status: 403, description: 'mocks.commentNotYours, or mock.workspace.comment is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async edit(
    @Param('id') id: string,
    @Param('mockId') mockId: string,
    @Param('commentId') commentId: string,
    @Body() dto: EditMockCommentDto,
    @Principal() principal: KodaPrincipal,
  ) {
    const scope = await this.door.comment(principal.id, id, mockId, commentId);
    const edited = await this.comments.edit(toMockActor(principal), scope, commentId, dto.body);
    return JsonResponse.Ok(await this.reads.presentComment(edited));
  }

  @Delete(':commentId')
  @HttpCode(204)
  @UseGuards(RequiresGuard)
  @Requires(['mock.workspace.comment', 'mock.workspace.manage'], { mode: 'any' })
  @ApiOperation({ summary: "Delete your own comment (mock.workspace.comment), or another author's (mock.workspace.manage); its replies stay" })
  @ApiResponse({ status: 204 })
  @ApiResponse({ status: 403, description: 'mocks.commentNotYours, or the key this comment needs is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async remove(
    @Param('id') id: string,
    @Param('mockId') mockId: string,
    @Param('commentId') commentId: string,
    @Principal() principal: KodaPrincipal,
  ): Promise<void> {
    const scope = await this.door.comment(principal.id, id, mockId, commentId);
    const permissions = await commentDeletePermissions(this.permissions, principal, scope);
    await this.comments.remove(toMockActor(principal), scope, commentId, permissions);
  }

  @Put(':commentId/resolved')
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.comment')
  @ApiOperation({ summary: 'Resolve or reopen a top-level comment of a workspace mock (mock.workspace.comment)' })
  @ApiResponse({ status: 200, type: MockCommentDto })
  @ApiResponse({ status: 400, description: 'mocks.commentInvalid (a reply), or a malformed request' })
  @ApiResponse({ status: 403, description: 'mock.workspace.comment is missing' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async setResolved(
    @Param('id') id: string,
    @Param('mockId') mockId: string,
    @Param('commentId') commentId: string,
    @Body() dto: ResolveMockCommentDto,
    @Principal() principal: KodaPrincipal,
  ) {
    const scope = await this.door.comment(principal.id, id, mockId, commentId);
    const current = await this.comments.setResolved(toMockActor(principal), scope, commentId, dto.resolved);
    return JsonResponse.Ok(await this.reads.presentComment(current));
  }
}
