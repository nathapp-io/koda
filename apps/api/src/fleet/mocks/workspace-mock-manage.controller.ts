import { Body, Controller, Delete, HttpCode, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { MockDto } from './dto/mock.dto';
import { RenameMockDto } from './dto/mock-manage.dto';
import { toMockActor } from './mock-actor';
import { MockManageService } from './mock-manage.service';
import { MockReadService } from './mock-read.service';
import { WorkspaceMockDoor, type WorkspaceMockScope } from './workspace-mock-door';

/**
 * Renaming, archiving, restoring and deleting a workspace thread's mock. Every route first passes `WorkspaceMockDoor`.
 * `mock.workspace.manage` gives no authority over another person's mock, so no call carries `canAny`: the workspace
 * scope's own owner rule decides.
 */
@ApiTags('fleet mocks')
@ApiBearerAuth()
@ApiResponse({ status: 403, description: 'mock.workspace.manage is missing' })
@ApiResponse({ status: 404, description: 'threads.notFound, or mocks.notFound' })
@Controller('threads/:id/mocks/:mockId')
export class WorkspaceMockManageController {
  constructor(
    private readonly door: WorkspaceMockDoor,
    private readonly reads: MockReadService,
    private readonly manage: MockManageService,
  ) {}

  @Patch()
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.manage')
  @ApiOperation({ summary: 'Rename a workspace mock; its slug does not change (mock.workspace.manage)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 400, description: 'mocks.titleInvalid, or a malformed request' })
  @ApiResponse({ status: 409, description: 'mocks.archived' })
  async rename(
    @Param('id') id: string,
    @Param('mockId') mockId: string,
    @Body() dto: RenameMockDto,
    @Principal() principal: KodaPrincipal,
  ) {
    const scope = await this.door.mock(principal.id, id, mockId);
    await this.manage.rename(toMockActor(principal), scope, mockId, dto.title, false);
    return this.current(scope, mockId);
  }

  @Post('archive')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.manage')
  @ApiOperation({ summary: 'Archive a workspace mock; an archived one stays as it is (mock.workspace.manage)' })
  @ApiResponse({ status: 200, type: MockDto })
  async archive(@Param('id') id: string, @Param('mockId') mockId: string, @Principal() principal: KodaPrincipal) {
    const scope = await this.door.mock(principal.id, id, mockId);
    await this.manage.archive(toMockActor(principal), scope, mockId, false);
    return this.current(scope, mockId);
  }

  @Post('restore')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.manage')
  @ApiOperation({ summary: 'Restore an archived workspace mock; an active one stays as it is (mock.workspace.manage)' })
  @ApiResponse({ status: 200, type: MockDto })
  @ApiResponse({ status: 409, description: 'mocks.tooMany' })
  async restore(@Param('id') id: string, @Param('mockId') mockId: string, @Principal() principal: KodaPrincipal) {
    const scope = await this.door.mock(principal.id, id, mockId);
    await this.manage.restore(toMockActor(principal), scope, mockId, false);
    return this.current(scope, mockId);
  }

  @Delete()
  @HttpCode(204)
  @UseGuards(RequiresGuard)
  @Requires('mock.workspace.manage')
  @ApiOperation({ summary: 'Delete a workspace mock with its versions, comments and stored documents (mock.workspace.manage)' })
  @ApiResponse({ status: 204 })
  async remove(@Param('id') id: string, @Param('mockId') mockId: string, @Principal() principal: KodaPrincipal): Promise<void> {
    const scope = await this.door.mock(principal.id, id, mockId);
    await this.manage.remove(toMockActor(principal), scope, mockId, false);
  }

  private async current(scope: WorkspaceMockScope, mockId: string) {
    return JsonResponse.Ok(await this.reads.get(scope, mockId));
  }
}
