import { Body, Controller, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { SkipThrottle } from '@nathapp/nestjs-throttler';
import { RunnerRoute } from '../../auth/guards/runner-route.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { Requires } from '../../permissions/requires.decorator';
import type { RunnerPrincipal } from '../../auth/principal/koda-principal.types';
import { RunnerThreadSpecVersionService } from './runner-thread-spec-version.service';

/**
 * thread-spec-panel-flow US-002: the runner's spec-version upload route, the shape of the open-worktree route
 * (`runner-thread-worktree.controller.ts`). The thread is the job's `threadId`; the runner proves the lease with
 * `?leaseEpoch=<n>`. The controller only maps parameters — every check lives in `RunnerThreadSpecVersionService`.
 */
@ApiTags('fleet-runner')
@ApiBearerAuth()
@RunnerRoute()
@UseGuards(RequiresGuard)
@SkipThrottle() // US-002: runner-key authenticated and fenced by the lease, like the open-worktree and koda tool routes
@Controller('fleet/runner/jobs')
export class RunnerThreadSpecVersionController {
  constructor(private readonly specVersions: RunnerThreadSpecVersionService) {}

  @Post(':jobId/thread-spec-versions')
  @HttpCode(200)
  @ApiOperation({ summary: 'Store one numbered spec draft of a thread worktree at the held job\'s lease (thread-spec-panel-flow US-002)' })
  @ApiResponse({ status: 200, description: '{ ok: true, version, created } or { ok: false, reason } for a draft, and { ok: true } or { ok: false, reason: \'no_worktree\' } for a refusal report — a domain refusal is data, not an HTTP error' })
  @ApiResponse({ status: 400, description: 'Invalid leaseEpoch or malformed body' })
  @ApiResponse({ status: 401, description: 'Runner authentication failed' })
  @ApiResponse({ status: 404, description: 'No such job' })
  @Requires('runner.tool.call')
  @ApiResponse({ status: 409, description: 'Threads disabled, stale lease, not a THREAD job, the job is not RUNNING, a pending THREAD_CLOSE, or a turn that is not SESSION' })
  async upload(
    @Principal() runner: RunnerPrincipal,
    @Param('jobId') jobId: string,
    @Query('leaseEpoch') leaseEpoch: string | undefined,
    @Body() body: unknown,
  ) {
    return JsonResponse.Ok(await this.specVersions.upload(runner.id, jobId, leaseEpoch, body));
  }
}
