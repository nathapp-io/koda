import { ForbiddenAppException } from '@nathapp/nestjs-common';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import type { MissionItem, MissionRecord } from './domain/mission.domain';
import { AnswerMissionItemDto, ChangeMissionLimitsDto, CreateMissionDto } from './dto/mission.dto';
import { MissionChangesService, type MissionChangeResult } from './mission-changes.service';
import { MissionsService, type CreatedMission, type MissionActor } from './missions.service';

export const MISSION_ROUTE_VARIANTS = {
  create: 'rest:fleet-mission.create',
  pause: 'rest:fleet-mission.pause',
  resume: 'rest:fleet-mission.resume',
  stop: 'rest:fleet-mission.stop',
  limits: 'rest:fleet-mission.limits',
  answer: 'rest:fleet-mission.answer',
} as const;

type CreateInput = { projectId: string; body: CreateMissionDto };
type SteerInput = { projectId: string; missionId: string };
type LimitsInput = SteerInput & { body: ChangeMissionLimitsDto };
type AnswerInput = SteerInput & { itemId: string; body: AnswerMissionItemDto };

const actorOf = (principal: KodaPrincipal): MissionActor => ({
  type: principal.actorType === 'user' ? 'USER' : 'AGENT', id: principal.id,
});

/** Only a user answers a mission's questions; an agent is refused before the gate and again here. */
export function assertPerson(principal: KodaPrincipal): void {
  if (principal.actorType !== 'user') throw new ForbiddenAppException({}, 'fleet.missions.answerHumanOnly');
}

@Injectable()
export class MissionRouteCommands implements OnModuleInit {
  constructor(
    private readonly registry: ApprovalCommandRegistry,
    private readonly loader: ActorPrincipalLoader,
    private readonly missions: MissionsService,
    private readonly changes: MissionChangesService,
  ) {}

  onModuleInit(): void {
    this.registry.register(routeCommand<CreateInput, CreatedMission>({
      key: 'fleet.mission.create', variant: MISSION_ROUTE_VARIANTS.create,
      parse: (input) => ({
        ...parseRouteInput(input, ['projectId']),
        body: parseBody(CreateMissionDto, (input as Record<string, unknown>).body),
      }),
      run: (principal, input) => this.missions.create(input.projectId, input.body, actorOf(principal)),
      // The plan is read from the forge, which the approval execution must not do inside its transaction.
      prepare: (principal, input) => this.missions.prepareCreate(input.projectId, input.body, actorOf(principal)),
    }, this.loader));

    for (const verb of ['pause', 'resume', 'stop'] as const) {
      this.registry.register(routeCommand<SteerInput, MissionRecord>({
        key: 'fleet.mission.steer', variant: MISSION_ROUTE_VARIANTS[verb],
        parse: (input) => parseRouteInput(input, ['projectId', 'missionId']),
        run: (principal, input) => this.missions[verb](input.projectId, input.missionId, actorOf(principal)),
      }, this.loader));
    }

    this.registry.register(routeCommand<LimitsInput, MissionChangeResult>({
      key: 'fleet.mission.steer', variant: MISSION_ROUTE_VARIANTS.limits,
      parse: (input) => ({
        ...parseRouteInput(input, ['projectId', 'missionId']),
        body: parseBody(ChangeMissionLimitsDto, (input as Record<string, unknown>).body),
      }),
      run: (principal, input) => this.changes.propose(input.projectId, input.missionId, input.body, actorOf(principal)),
    }, this.loader));

    this.registry.register(routeCommand<AnswerInput, MissionItem>({
      key: 'fleet.mission.answer', variant: MISSION_ROUTE_VARIANTS.answer,
      parse: (input) => ({
        ...parseRouteInput(input, ['projectId', 'missionId', 'itemId']),
        body: parseBody(AnswerMissionItemDto, (input as Record<string, unknown>).body),
      }),
      run: (principal, input) => {
        assertPerson(principal);
        return this.missions.answer(input.projectId, input.missionId, input.itemId, input.body.answer, actorOf(principal));
      },
    }, this.loader));
  }
}
