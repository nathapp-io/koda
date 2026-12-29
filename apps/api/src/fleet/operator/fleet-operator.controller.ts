import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExtraModels, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { parseQuery, toPageResult } from '../../common/dto/koda-page.query';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { AttentionItemDto, AttentionReasonDto, RunnerConditionDto } from '../dashboard/dto/fleet-dashboard.dto';
import { OperatorFindingDto, OperatorOverviewDto } from './dto/fleet-operator.dto';
import { ListFindingsQuery } from './dto/list-findings.query';
import { OperatorService } from './operator.service';

/**
 * US-004: the operator's reads. `fleet.operator.read` is a global key, checked with no project, so
 * only a global grant passes — the same shape as `fleet.dashboard.read`.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@ApiExtraModels(AttentionItemDto, AttentionReasonDto, RunnerConditionDto)
@Controller('fleet/operator')
export class FleetOperatorController {
  constructor(private readonly operator: OperatorService) {}

  @Get()
  @UseGuards(RequiresGuard)
  @Requires('fleet.operator.read')
  @ApiOperation({ summary: "The operator's checks and the projects that have findings (fleet.operator.read, global)" })
  @ApiResponse({ status: 200, type: OperatorOverviewDto })
  @ApiResponse({ status: 403, description: 'fleet.operator.read is missing globally' })
  async overview() {
    return JsonResponse.Ok(await this.operator.overview());
  }

  @Get('findings')
  @UseGuards(RequiresGuard)
  @Requires('fleet.operator.read')
  @ApiOperation({ summary: 'A page of findings, the open ones by default (fleet.operator.read, global)' })
  @ApiResponse({ status: 200, description: 'Page of OperatorFindingDto' })
  @ApiResponse({ status: 400, description: 'state is neither open nor closed' })
  @ApiResponse({ status: 403, description: 'fleet.operator.read is missing globally' })
  async findings(@Query() rawQuery: ListFindingsQuery) {
    const query = parseQuery(ListFindingsQuery, rawQuery);
    const page = await this.operator.listFindings(
      query.projectId === undefined ? { state: query.state } : { state: query.state, projectId: query.projectId },
      { current: query.current, size: query.size },
    );
    return JsonResponse.Ok(toPageResult(page));
  }
}
