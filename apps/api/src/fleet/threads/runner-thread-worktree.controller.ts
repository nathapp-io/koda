import { Body, Controller, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { SkipThrottle } from '@nathapp/nestjs-throttler';
import { RunnerRoute } from '../../auth/guards/runner-route.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { Requires } from '../../permissions/requires.decorator';
import type { RunnerPrincipal } from '../../auth/principal/koda-principal.types';
import { RunnerThreadWorktreeService } from './runner-thread-worktree.service';

/**
 * thread-grow-in-place US-009: the runner's open-worktree route, the shape of the other job-scoped runner routes
 * (`runner-tool.controller.ts`, `images/runner-thread-images.controller.ts`). The thread is the job's `threadId`; the
 * runner proves the lease with `?leaseEpoch=<n>`. The controller only maps parameters — every check lives in
 * `RunnerThreadWorktreeService`.
 */
@ApiTags('fleet-runner')
@ApiBearerAuth()
@RunnerRoute()
@UseGuards(RequiresGuard)
@SkipThrottle() // US-009: runner-key authenticated and fenced by the lease; the koda tool route has none either
@Controller('fleet/runner/jobs')
export class RunnerThreadWorktreeController {
  constructor(private readonly worktrees: RunnerThreadWorktreeService) {}

  @Post(':jobId/thread-worktrees')
  @HttpCode(200)
  @ApiOperation({ summary: 'Open one worktree of the thread of the held job at its lease (thread-grow-in-place US-009)' })
  @ApiResponse({ status: 200, description: '{ ok: true, worktree, created } or { ok: false, reason } — a domain refusal is data, not an HTTP error' })
  @ApiResponse({ status: 400, description: 'Invalid leaseEpoch or malformed body' })
  @ApiResponse({ status: 401, description: 'Runner authentication failed' })
  @ApiResponse({ status: 404, description: 'No such job' })
  @Requires('runner.tool.call')
  @ApiResponse({ status: 409, description: 'Threads disabled, stale lease, not a THREAD job, the job is not RUNNING, a pending THREAD_CLOSE, or a turn that is not SESSION' })
  async open(
    @Principal() runner: RunnerPrincipal,
    @Param('jobId') jobId: string,
    @Query('leaseEpoch') leaseEpoch: string | undefined,
    @Body() body: unknown,
  ) {
    return JsonResponse.Ok(await this.worktrees.open(runner.id, jobId, leaseEpoch, body));
  }
}
