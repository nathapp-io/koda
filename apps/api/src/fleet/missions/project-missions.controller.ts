import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Principal } from '@nathapp/nestjs-auth';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { parseQuery, remapPage, toPageResult } from '../../common/dto/koda-page.query';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import type { ProjectContext } from '../../projects/project-context';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { MissionItem, MissionRecord } from './domain/mission.domain';
import { ListMissionsQuery } from './dto/list-missions.query';
import {
  AnswerMissionItemDto, ChangeMissionLimitsDto, CreateMissionDto, MissionDetailDto, MissionDto, MissionItemDto,
  MissionLimitsResultDto, MissionListItemDto, MissionPageDto, PlanFileListDto,
} from './dto/mission.dto';
import type { MissionChangeResult } from './mission-changes.service';
import { assertPerson, MISSION_ROUTE_VARIANTS } from './mission-route.commands';
import { MissionsService, type CreatedMission } from './missions.service';

@ApiTags('fleet')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@Controller('projects/:slug/fleet/missions')
@UseGuards(ProjectMembershipGuard, RequiresGuard)
export class ProjectMissionsController {
  constructor(private readonly missions: MissionsService, private readonly routeGate: ApprovalRouteGate) {}

  @Post()
  @HttpCode(201)
  @Requires('fleet.mission.create')
  @ApprovalGated()
  @ApiOperation({ summary: 'Start a mission; it runs once its start request is approved (fleet.mission.create)' })
  @ApiResponse({ status: 201, type: MissionDto })
  @ApiResponse({ status: 202, description: 'Approval request for fleet.mission.create' })
  @ApiResponse({ status: 400, description: 'fleet.missions.input' })
  @ApiResponse({ status: 403, description: 'fleet.mission.create or thread.read is missing' })
  @ApiResponse({ status: 404, description: 'fleet.missions.repoNotFound, threads.notFound or threads.specVersionNotFound' })
  @ApiResponse({ status: 409, description: 'The repository has a live mission, has used the name, cannot run one, or the mission branch already exists' })
  @ApiResponse({ status: 422, description: 'fleet.missions.planNotFound' })
  @ApiResponse({ status: 503, description: 'fleet.missions.planUnreadable' })
  async create(@Body() body: CreateMissionDto, @CurrentProject() ctx: ProjectContext) {
    const outcome = await this.routeGate.run<CreatedMission>({
      key: 'fleet.mission.create', variant: MISSION_ROUTE_VARIANTS.create, projectId: ctx.project.id,
      input: { projectId: ctx.project.id, body },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(MissionDto.from(outcome.result.mission));
  }

  @Get()
  @Requires('fleet.mission.read')
  @ApiOperation({ summary: 'List project missions newest first (fleet.mission.read)' })
  @ApiResponse({ status: 200, type: MissionPageDto })
  @ApiQuery({ name: 'threadId', required: false, type: String, maxLength: 64 })
  @ApiResponse({ status: 403, description: 'fleet.mission.read is missing' })
  async list(@Query() rawQuery: ListMissionsQuery, @CurrentProject() ctx: ProjectContext) {
    const { current, size, threadId } = parseQuery(ListMissionsQuery, rawQuery);
    const page = await this.missions.list(ctx.project.id, { current, size }, threadId);
    return JsonResponse.Ok(toPageResult(remapPage(page, ({ mission, overview }) =>
      Object.assign(new MissionListItemDto(), MissionDto.from(mission), overview))));
  }

  @Get('plan-files')
  @Requires('fleet.mission.create')
  @ApiOperation({ summary: 'List Markdown plan files on a repository default branch (fleet.mission.create)' })
  @ApiResponse({ status: 200, type: PlanFileListDto })
  @ApiResponse({ status: 403, description: 'fleet.mission.create is missing' })
  @ApiResponse({ status: 404, description: 'fleet.missions.repoNotFound' })
  @ApiResponse({ status: 409, description: 'fleet.missions.githubOnly or fleet.missions.repoNotConnected' })
  @ApiResponse({ status: 503, description: 'fleet.missions.planUnreadable' })
  async planFiles(@Query('repoId') repoId: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.missions.planFiles(ctx.project.id, repoId));
  }

  @Get(':id')
  @Requires('fleet.mission.read')
  @ApiOperation({ summary: 'Read a mission with its phases and items (fleet.mission.read)' })
  @ApiResponse({ status: 200, type: MissionDetailDto })
  @ApiResponse({ status: 403, description: 'fleet.mission.read is missing' })
  @ApiResponse({ status: 404, description: 'fleet.missions.notFound' })
  async get(@Param('id') id: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(MissionDetailDto.of(await this.missions.detail(ctx.project.id, id)));
  }

  @Post(':id/pause')
  @HttpCode(200)
  @Requires('fleet.mission.steer')
  @ApprovalGated()
  @ApiOperation({ summary: 'Start no further phase; a running one finishes (fleet.mission.steer)' })
  @ApiResponse({ status: 200, type: MissionDto })
  @ApiResponse({ status: 202, description: 'Approval request for fleet.mission.steer' })
  @ApiResponse({ status: 403, description: 'fleet.mission.steer is missing' })
  @ApiResponse({ status: 404, description: 'fleet.missions.notFound' })
  @ApiResponse({ status: 409, description: 'fleet.missions.state' })
  pause(@Param('id') id: string, @CurrentProject() ctx: ProjectContext) {
    return this.steer('pause', id, ctx);
  }

  @Post(':id/resume')
  @HttpCode(200)
  @Requires('fleet.mission.steer')
  @ApprovalGated()
  @ApiOperation({ summary: 'Go on with a paused mission (fleet.mission.steer)' })
  @ApiResponse({ status: 200, type: MissionDto })
  @ApiResponse({ status: 202, description: 'Approval request for fleet.mission.steer' })
  @ApiResponse({ status: 403, description: 'fleet.mission.steer is missing' })
  @ApiResponse({ status: 404, description: 'fleet.missions.notFound' })
  @ApiResponse({ status: 409, description: 'fleet.missions.state' })
  resume(@Param('id') id: string, @CurrentProject() ctx: ProjectContext) {
    return this.steer('resume', id, ctx);
  }

  @Post(':id/stop')
  @HttpCode(200)
  @Requires('fleet.mission.steer')
  @ApprovalGated()
  @ApiOperation({ summary: 'Stop a mission and cancel its live job (fleet.mission.steer)' })
  @ApiResponse({ status: 200, type: MissionDto })
  @ApiResponse({ status: 202, description: 'Approval request for fleet.mission.steer' })
  @ApiResponse({ status: 403, description: 'fleet.mission.steer is missing' })
  @ApiResponse({ status: 404, description: 'fleet.missions.notFound' })
  @ApiResponse({ status: 409, description: 'fleet.missions.state' })
  stop(@Param('id') id: string, @CurrentProject() ctx: ProjectContext) {
    return this.steer('stop', id, ctx);
  }

  @Post(':id/limits')
  @HttpCode(200)
  @Requires('fleet.mission.steer')
  @ApprovalGated()
  @ApiOperation({ summary: 'Ask for a change to the limits of a mission; a raise waits for approval (fleet.mission.steer)' })
  @ApiResponse({ status: 200, type: MissionLimitsResultDto })
  @ApiResponse({ status: 202, description: 'Approval request for fleet.mission.steer' })
  @ApiResponse({ status: 400, description: 'fleet.missions.input' })
  @ApiResponse({ status: 403, description: 'fleet.mission.steer is missing' })
  @ApiResponse({ status: 404, description: 'fleet.missions.notFound' })
  @ApiResponse({ status: 409, description: 'fleet.missions.state, capBelowSpent, phasesBelowDone or changeOpen' })
  async limits(
    @Param('id') id: string,
    @Body() body: ChangeMissionLimitsDto,
    @CurrentProject() ctx: ProjectContext,
  ) {
    // Existence/project fence also applies when a policy asks instead of executing immediately.
    await this.missions.get(ctx.project.id, id);
    const outcome = await this.routeGate.run<MissionChangeResult>({
      key: 'fleet.mission.steer', variant: MISSION_ROUTE_VARIANTS.limits, projectId: ctx.project.id,
      input: { projectId: ctx.project.id, missionId: id, body },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(MissionLimitsResultDto.of(outcome.result));
  }

  @Post(':id/items/:itemId/answer')
  @HttpCode(200)
  @Requires('fleet.mission.answer')
  @ApprovalGated()
  @ApiOperation({ summary: 'Answer a question or a needs-a-person item of a mission (fleet.mission.answer)' })
  @ApiResponse({ status: 200, type: MissionItemDto })
  @ApiResponse({ status: 202, description: 'Approval request for fleet.mission.answer' })
  @ApiResponse({ status: 400, description: 'fleet.missions.input' })
  @ApiResponse({ status: 403, description: 'Only a USER may answer, or fleet.mission.answer is missing' })
  @ApiResponse({ status: 404, description: 'fleet.missions.notFound or fleet.missions.itemNotFound' })
  @ApiResponse({ status: 409, description: 'fleet.missions.state or fleet.missions.answered' })
  async answer(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() body: AnswerMissionItemDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
  ) {
    // Before the gate: an agent never opens an approval request it could not execute.
    assertPerson(principal);
    // Existence/project fence also applies when a policy asks instead of executing immediately.
    await this.missions.get(ctx.project.id, id);
    const outcome = await this.routeGate.run<MissionItem>({
      key: 'fleet.mission.answer', variant: MISSION_ROUTE_VARIANTS.answer, projectId: ctx.project.id,
      input: { projectId: ctx.project.id, missionId: id, itemId, body },
      // As for a flow's answers: the policy decides whether they may be recorded at all.
      askEvenForHumans: true,
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(MissionItemDto.from(outcome.result));
  }

  private async steer(verb: 'pause' | 'resume' | 'stop', id: string, ctx: ProjectContext) {
    // Existence/project fence also applies when a policy asks instead of executing immediately.
    await this.missions.get(ctx.project.id, id);
    const outcome = await this.routeGate.run<MissionRecord>({
      key: 'fleet.mission.steer', variant: MISSION_ROUTE_VARIANTS[verb], projectId: ctx.project.id,
      input: { projectId: ctx.project.id, missionId: id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(MissionDto.from(outcome.result));
  }
}
