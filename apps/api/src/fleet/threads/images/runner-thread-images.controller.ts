import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import type { Readable } from 'node:stream';
import type { RunnerPrincipal } from '../../../auth/principal/koda-principal.types';
import { RunnerRoute, RunnerRouteRefusesUsers } from '../../../auth/guards/runner-route.decorator';
import { RequiresGuard } from '../../../permissions/requires.guard';
import { Requires } from '../../../permissions/requires.decorator';
import { ThreadImagesService } from './thread-images.service';

type BinaryReply = {
  type(contentType: string): BinaryReply;
  send(body: Readable): unknown;
};

/** Raw runner image responses are binary, not JSON envelopes. */
@ApiTags('fleet-runner')
@ApiBearerAuth()
@ApiProduces('application/octet-stream')
@RunnerRoute()
@RunnerRouteRefusesUsers()
@UseGuards(RequiresGuard)
@Controller('fleet/runner/jobs')
export class RunnerThreadImagesController {
  constructor(private readonly images: ThreadImagesService) {}

  @Get(':jobId/thread-images/:imageId')
  @Requires('runner.image.read')
  @ApiParam({ name: 'jobId', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'imageId', required: true, schema: { type: 'string' } })
  @ApiOperation({ summary: 'Read a thread image for the current runner lease holder' })
  @ApiResponse({ status: 200, description: 'Image bytes', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } })
  @ApiResponse({ status: 403, description: 'Runner-only route; runner.image.read is required' })
  @ApiResponse({ status: 404, description: 'Job is missing or not a THREAD job, or image is outside the job thread' })
  @ApiResponse({ status: 409, description: 'Stale lease, another runner holds the job, or job is not ASSIGNED/RUNNING' })
  @ApiResponse({ status: 410, description: 'Image has expired' })
  async read(
    @Principal() runner: RunnerPrincipal,
    @Param('jobId') jobId: string,
    @Param('imageId') imageId: string,
    @Query('leaseEpoch') leaseEpoch: string | undefined,
    @Res() reply: BinaryReply,
  ) {
    const result = await this.images.readForRunner(runner.id, jobId, leaseEpoch, imageId);
    return reply.type('application/octet-stream').send(result);
  }
}
