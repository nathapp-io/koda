import { Body, Controller, Get, Param, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExtraModels, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse, NotFoundAppException } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { parseQuery, toPageResult } from '../../common/dto/koda-page.query';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { AttentionItemDto, AttentionReasonDto, RunnerConditionDto } from '../dashboard/dto/fleet-dashboard.dto';
import { isOperatorCheckId } from './domain/operator.domain';
import { OperatorCheckDto, OperatorFindingDto, OperatorOverviewDto } from './dto/fleet-operator.dto';
import { ListFindingsQuery } from './dto/list-findings.query';
import { UpdateOperatorCheckDto } from './dto/update-operator-check.dto';
import { OPERATOR_ROUTE_VARIANTS } from './operator-route.commands';
import { OperatorService } from './operator.service';

/**
 * US-004: the operator's reads. `fleet.operator.read` is a global key, checked with no project, so
 * only a global grant passes — the same shape as `fleet.dashboard.read`.
 *
 * US-005 adds the switch of one check: `fleet.operator.check.update`, through the approval gate the
 * runner writes use, so a policy may hold it for a person.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@ApiExtraModels(AttentionItemDto, AttentionReasonDto, RunnerConditionDto)
@Controller('fleet/operator')
export class FleetOperatorController {
  constructor(
    private readonly operator: OperatorService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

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

  /**
   * US-005: switch one check on or off. An id that is no check is refused before the gate, so no
   * approval request is opened for a write that can never run.
   */
  @Patch('checks/:id')
  @UseGuards(RequiresGuard)
  @Requires('fleet.operator.check.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Switch one check on or off (fleet.operator.check.update, global)' })
  @ApiResponse({ status: 200, type: OperatorCheckDto })
  @ApiResponse({ status: 400, description: 'enabled is missing or not a boolean' })
  @ApiResponse({ status: 403, description: 'fleet.operator.check.update is missing globally' })
  @ApiResponse({ status: 404, description: 'No check has this id' })
  async setEnabled(@Param('id') id: string, @Body() dto: UpdateOperatorCheckDto) {
    if (!isOperatorCheckId(id)) throw new NotFoundAppException({}, 'fleet.operator');
    const outcome = await this.routeGate.run<OperatorCheckDto>({
      key: 'fleet.operator.check.update',
      variant: OPERATOR_ROUTE_VARIANTS.setEnabled,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }
}
