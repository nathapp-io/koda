import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { FleetAvailableReposService } from './fleet-available-repos.service';
import { AvailableReposDto } from './dto/available-repos.dto';
import { ListAvailableReposQuery } from './dto/list-available-repos.query';

/**
 * US-002: where a repo's identity is read before it is registered — every repo the instance's GitHub
 * App can reach, each one marked with the row that already holds it.
 *
 * It sits on its own controller, beside `FleetReposController` rather than inside it: that
 * controller's constructor is built positionally by its gate spec, and a read that opens no approval
 * request has nothing to do with the write gate.
 *
 * The key is the one registering a repo needs, because that is what the answer is for: a caller who
 * cannot add a repo has no reason to read which ones are addable.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@Controller('fleet/repos/available')
export class FleetAvailableReposController {
  constructor(private readonly available: FleetAvailableReposService) {}

  @Get()
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.create')
  @ApiOperation({ summary: 'List the repos the GitHub App can reach, marked registered (fleet.repo.create, global)' })
  @ApiResponse({ status: 200, type: AvailableReposDto })
  @ApiResponse({ status: 400, description: 'The query is not valid: provider is required and must be github, refresh must be true or false' })
  @ApiResponse({ status: 403, description: 'fleet.repo.create is missing globally' })
  @ApiResponse({ status: 422, description: 'The forge listing failed: { reason }' })
  async list(@Query() query: ListAvailableReposQuery) {
    return JsonResponse.Ok(await this.available.list({ refresh: query.refresh === 'true' }));
  }
}
