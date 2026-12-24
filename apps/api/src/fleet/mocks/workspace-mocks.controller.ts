import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { MockDto } from './dto/mock.dto';
import { sendMockContent, type BinaryReply } from './mock-content-reply';
import { MockReadService } from './mock-read.service';
import { WorkspaceMockDoor } from './workspace-mock-door';

/**
 * mock-workspace-threads: the mocks of one of the caller's workspace threads. As the workspace thread routes, there is
 * no project to resolve and the keys are the caller's global ones; `WorkspaceMockDoor` answers 404 to anyone but the
 * thread's creator, global admins included. There is no approval route and no targets route: a workspace thread has no
 * repository.
 */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@Controller('threads/:id/mocks')
export class WorkspaceMocksController {
  constructor(
    private readonly door: WorkspaceMockDoor,
    private readonly reads: MockReadService,
  ) {}

  @Get()
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.read')
  @ApiOperation({ summary: "List the mocks of one of the caller's workspace threads (mock.workspace.read)" })
  @ApiResponse({ status: 200, type: [MockDto] })
  @ApiResponse({ status: 403, description: 'mock.workspace.read is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound when the thread is not the caller’s WORKSPACE thread' })
  async list(@Param('id') id: string, @Principal() principal: KodaPrincipal) {
    const scope = await this.door.thread(principal.id, id);
    return JsonResponse.Ok(await this.reads.listForThread(scope, id));
  }

  @Get(':mockId')
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.read')
  @ApiOperation({ summary: "Read one mock of one of the caller's workspace threads (mock.workspace.read)" })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 403, description: 'mock.workspace.read is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound, or mocks.notFound' })
  async get(@Param('id') id: string, @Param('mockId') mockId: string, @Principal() principal: KodaPrincipal) {
    const scope = await this.door.mock(principal.id, id, mockId);
    return JsonResponse.Ok(await this.reads.get(scope, mockId));
  }

  @Get(':mockId/versions/:version/content')
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.read')
  @ApiProduces('application/octet-stream')
  @ApiParam({ name: 'version', required: true, schema: { type: 'integer', minimum: 1 } })
  @ApiOperation({ summary: 'Download the document of one version of a workspace mock (mock.workspace.read)' })
  @ApiResponse({
    status: 200,
    description: 'Raw bytes as an attachment; private cache and nosniff headers',
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({ status: 400, description: 'mocks.input: the version is not a positive integer' })
  @ApiResponse({ status: 403, description: 'mock.workspace.read is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound, or mocks.notFound' })
  @ApiResponse({ status: 410, description: 'mocks.versionExpired' })
  async content(
    @Param('id') id: string,
    @Param('mockId') mockId: string,
    @Param('version') version: string,
    @Principal() principal: KodaPrincipal,
    @Res() reply: BinaryReply,
  ) {
    const scope = await this.door.mock(principal.id, id, mockId);
    return sendMockContent(reply, await this.reads.readContent(scope, mockId, version));
  }
}
