import { Body, Controller, HttpCode, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { SkipThrottle } from '@nathapp/nestjs-throttler';
import { RunnerRoute } from '../../auth/guards/runner-route.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { Requires } from '../../permissions/requires.decorator';
import type { RunnerPrincipal } from '../../auth/principal/koda-principal.types';
import { responseCloseSignal, type ClosableResponse } from './response-close-signal';
import { SyncService } from './sync.service';

@ApiTags('fleet-runner')
@ApiBearerAuth()
@RunnerRoute()
@UseGuards(RequiresGuard)
@Controller('fleet/runner')
export class RunnerSyncController {
  constructor(private readonly syncService: SyncService) {}

  @Post('worktrees/check-done')
  @HttpCode(200)
  @SkipThrottle() // runner-key authenticated, single-row lookup; a cleanup batch must not throttle its syncs
  @Requires('runner.sync')
  @ApiOperation({ summary: 'Revalidate a done-worktree offer before local removal' })
  @ApiBody({ schema: { type: 'object', description: 'DoneWorktree (packages/fleet-protocol)' } })
  @ApiResponse({ status: 200, description: 'Current eligibility', schema: {
    type: 'object', properties: { eligible: { type: 'boolean' } }, required: ['eligible'],
  } })
  @ApiResponse({ status: 400, description: 'Malformed worktree offer' })
  async checkDoneWorktree(@Principal() runner: RunnerPrincipal, @Body() body: unknown) {
    return JsonResponse.Ok(await this.syncService.checkDoneWorktree(runner.id, body));
  }

  @Post('sync')
  @HttpCode(200)
  @SkipThrottle() // plan D20: runner-key authenticated; a 429 would delay acks and cancels
  @ApiOperation({ summary: 'Runner sync: events, command acks, token requests; long-polls when idle' })
  @ApiBody({ schema: { type: 'object', description: 'SyncRequest (packages/fleet-protocol)' } })
  @ApiResponse({ status: 200, description: 'SyncResponse (packages/fleet-protocol)' })
  @ApiResponse({ status: 400, description: 'Malformed sync request or capabilities' })
  @Requires('runner.sync')
  @ApiResponse({ status: 426, description: 'Unsupported protocol version' })
  async sync(@Principal() runner: RunnerPrincipal, @Body() body: unknown, @Res({ passthrough: true }) reply: { raw: ClosableResponse }) {
    // Review M2: a runner that closes its request (it woke its own loop) ends the long poll held for it.
    return JsonResponse.Ok(await this.syncService.sync(runner.id, body, responseCloseSignal(reply.raw)));
  }
}
