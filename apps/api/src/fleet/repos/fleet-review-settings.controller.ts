import { Body, Controller, Get, HttpCode, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { FLEET_REPO_ROUTE_VARIANTS } from './fleet-repo-route.commands';
import { FleetReviewSettingsService } from './fleet-review-settings.service';
import { FleetReviewSettingsDto, UpdateReviewSettingsDto } from './dto/review-settings.dto';

/**
 * US-002 — the instance-wide review timing.
 *
 * Both routes are global and hang off the review-timing card on Fleet > Repos: `fleet.repo.read`
 * shows the card, and `fleet.repo.review.configure` — the key every auto-review write already asks
 * for — changes it. The write is approval-gated, so an agent that holds the key may have to wait for
 * a human, and a pending request answers 202 without touching the setting. The read is not gated: an
 * approval releases a write, not a read.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@Controller('fleet/review-settings')
@UseGuards(RequiresGuard)
export class FleetReviewSettingsController {
  constructor(
    private readonly settings: FleetReviewSettingsService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  @Get()
  @Requires('fleet.repo.read')
  @ApiOperation({ summary: 'Read the instance review timing and the webhook facts (fleet.repo.read, global)' })
  @ApiResponse({ status: 200, type: FleetReviewSettingsDto })
  @ApiResponse({ status: 403, description: 'fleet.repo.read is missing globally' })
  async read() {
    return JsonResponse.Ok(await this.settings.get());
  }

  @Patch()
  @HttpCode(200)
  @Requires('fleet.repo.review.configure')
  @ApprovalGated()
  @ApiOperation({ summary: 'Change when auto-review runs for every repo without its own timing (fleet.repo.review.configure, global)' })
  @ApiResponse({ status: 200, type: FleetReviewSettingsDto })
  @ApiResponse({ status: 400, description: 'The trigger or the interval is not one the setting takes' })
  @ApiResponse({ status: 403, description: 'fleet.repo.review.configure is missing globally' })
  async update(@Body() dto: UpdateReviewSettingsDto) {
    const outcome = await this.routeGate.run<FleetReviewSettingsDto>({
      key: 'fleet.repo.review.configure',
      variant: FLEET_REPO_ROUTE_VARIANTS.reviewSettings,
      projectId: null,
      input: { settings: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }
}
