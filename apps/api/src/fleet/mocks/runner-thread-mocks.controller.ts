import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import type { Readable } from 'node:stream';
import type { RunnerPrincipal } from '../../auth/principal/koda-principal.types';
import { RunnerRoute, RunnerRouteRefusesUsers } from '../../auth/guards/runner-route.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { Requires } from '../../permissions/requires.decorator';
import { RunnerThreadMocksService } from './runner-thread-mocks.service';

type BinaryReply = {
  type(contentType: string): BinaryReply;
  header(name: string, value: string): BinaryReply;
  send(body: Readable): unknown;
};

/** Raw runner mock responses are binary, not JSON envelopes; the document is model-written, so never `text/html`. */
@ApiTags('fleet-runner')
@ApiBearerAuth()
@ApiProduces('application/octet-stream')
@RunnerRoute()
@RunnerRouteRefusesUsers()
@UseGuards(RequiresGuard)
@Controller('fleet/runner/jobs')
export class RunnerThreadMocksController {
  constructor(private readonly mocks: RunnerThreadMocksService) {}

  @Get(':jobId/thread-mocks/:mockId/versions/:version')
  @Requires('runner.mock.read')
  @ApiParam({ name: 'jobId', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'mockId', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'version', required: true, schema: { type: 'integer', minimum: 1 } })
  @ApiOperation({ summary: 'Read the approved version of a thread mock for the current runner lease holder' })
  @ApiResponse({ status: 200, description: 'Mock bytes', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } })
  @ApiResponse({ status: 403, description: 'Runner-only route; runner.mock.read is required' })
  @ApiResponse({ status: 404, description: 'Job is missing or not a THREAD job, or this is not the approved version of an active mock of the job thread' })
  @ApiResponse({ status: 409, description: 'Stale lease, another runner holds the job, or job is not ASSIGNED/RUNNING' })
  @ApiResponse({ status: 410, description: 'Mock version has expired' })
  async read(
    @Principal() runner: RunnerPrincipal,
    @Param('jobId') jobId: string,
    @Param('mockId') mockId: string,
    @Param('version') version: string,
    @Query('leaseEpoch') leaseEpoch: string | undefined,
    @Res() reply: BinaryReply,
  ) {
    const result = await this.mocks.readForRunner(runner.id, jobId, leaseEpoch, mockId, version);
    return reply
      .type('application/octet-stream')
      // A fixed name: the runner names the file in the repository itself.
      .header('Content-Disposition', 'attachment; filename="mock.html"')
      .header('X-Content-Type-Options', 'nosniff')
      .send(result);
  }
}
