import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import type { ProjectContext } from '../../projects/project-context';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import { FleetFlowDto } from './dto/fleet-flow.dto';
import { parseFlowBundleInput, THREAD_FLOW_BUNDLE_VARIANT } from './fleet-flow-bundle.command';
import { FlowRepoReadiness } from './flow-repo-readiness.service';
import type { StartedFlowBundle } from './fleet-flow-bundle.service';

/** The lowercase hex 40-character commit hash the parser accepts for a bundle pin's `specSha` (branch fix M2). */
const SPEC_SHA_PATTERN = '^[a-f0-9]{40}$';

/**
 * thread-spec-panel-flow US-007: the one-approval bundle of flows.
 *
 * The route is guarded by `fleet.flow.create` (the write it performs) and gated by `fleet.flow.start`
 * (the human-floor approval an agent's bundle waits on, and the key a direct human satisfies at once).
 * `fleet.flow.create` rides along as the gate's second key, so a policy that asks for either key opens
 * the one request rather than letting the bundle through.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@ApiParam({ name: 'id', required: true, schema: { type: 'string' }, description: 'The thread id' })
@Controller('projects/:slug/threads/:id/flow-bundles')
@UseGuards(ProjectMembershipGuard, RequiresGuard)
export class ThreadFlowBundlesController {
  constructor(
    private readonly routeGate: ApprovalRouteGate,
    private readonly readiness: FlowRepoReadiness,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Requires('fleet.flow.create')
  @ApprovalGated()
  @ApiOperation({ summary: 'Start one already-approved flow per repository pin of a thread (fleet.flow.create)' })
  @ApiBody({ schema: { type: 'object', required: ['repos', 'roles'], properties: { repos: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'object', required: ['repoId', 'specSha', 'costCapUsd'], properties: { repoId: { type: 'string' }, specSha: { type: 'string', minLength: 40, maxLength: 40, pattern: SPEC_SHA_PATTERN }, costCapUsd: { oneOf: [{ type: 'number' }, { type: 'string' }] }, tickets: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'Refs of the tickets the flow delivers; the ticket of the thread when absent, none when empty' } } } }, roles: { type: 'object', required: ['reviewer', 'supervisor'], properties: { reviewer: { type: 'string' }, supervisor: { type: 'string' } } }, ackNoMock: { type: 'boolean' } } } })
  @ApiResponse({ status: 201, type: [FleetFlowDto], description: 'The flows the bundle started, in pin order' })
  @ApiResponse({ status: 202, description: 'Approval request for fleet.flow.start' })
  @ApiResponse({ status: 400, description: 'Invalid flow bundle input' })
  @ApiResponse({ status: 403, description: 'fleet.flow.create or fleet.flow.start is missing' })
  @ApiResponse({ status: 404, description: 'threads.notFound' })
  @ApiResponse({ status: 409, description: 'Thread is not eligible, a repository already carries a live flow, a pin is stale, or a default branch is not protected' })
  async create(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentProject() project: ProjectContext,
  ) {
    // Before the gate, so nobody is asked to approve a flow that could not finish.
    const { repos } = parseFlowBundleInput(body);
    await this.readiness.assertReady(project.project.id, repos.map((pin) => pin.repoId));
    const outcome = await this.routeGate.run<StartedFlowBundle>({
      key: 'fleet.flow.start', variant: THREAD_FLOW_BUNDLE_VARIANT, alsoKeys: ['fleet.flow.create'],
      projectId: project.project.id,
      input: { projectId: project.project.id, threadId: id, body },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result.flows.map((flow) => FleetFlowDto.from(flow, project.project.slug)));
  }
}
