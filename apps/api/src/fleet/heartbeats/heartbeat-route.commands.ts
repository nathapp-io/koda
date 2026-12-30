import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import {
  CreateHeartbeatDto,
  HeartbeatCreatedDto,
  HeartbeatDto,
  UpdateHeartbeatDto,
} from './dto/heartbeat.dto';
import { HeartbeatsService } from './heartbeats.service';

export const HEARTBEAT_ROUTE_VARIANTS = {
  create: 'rest:fleet-heartbeats.create',
  update: 'rest:fleet-heartbeats.update',
  rotate: 'rest:fleet-heartbeats.token.rotate',
  remove: 'rest:fleet-heartbeats.delete',
} as const;

/**
 * US-003: the heartbeat writes as route commands, registered the way the enrollment and operator
 * routes are, so an approval policy may hold any of them for a person.
 *
 * The two that answer a token (`create`, `rotate`) redeem: an approval only releases the request and
 * the requester repeats the call to receive the token, so the request never stores or shows one —
 * `toResult` drops the token from the result a request would keep.
 */
@Injectable()
export class HeartbeatRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly heartbeats: HeartbeatsService,
    private readonly loader: ActorPrincipalLoader,
  ) {}

  onModuleInit(): void {
    this.commands.register(routeCommand<CreateHeartbeatDto, HeartbeatCreatedDto>({
      key: 'fleet.heartbeat.create', variant: HEARTBEAT_ROUTE_VARIANTS.create,
      parse: (input) => parseBody(CreateHeartbeatDto, input),
      run: (_principal, input) => this.heartbeats.create(input),
      redeem: {},
      toResult: ({ token: _token, ...result }) => result,
    }, this.loader));
    this.commands.register(routeCommand<{ id: string; patch: UpdateHeartbeatDto }, HeartbeatDto>({
      key: 'fleet.heartbeat.update', variant: HEARTBEAT_ROUTE_VARIANTS.update,
      parse: (input) => {
        const ids = parseRouteInput(input, ['id']);
        const { patch = {} } = input as { patch?: unknown };
        return { ...ids, patch: parseBody(UpdateHeartbeatDto, patch) };
      },
      run: (_principal, input) => this.heartbeats.update(input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<{ id: string }, HeartbeatCreatedDto>({
      key: 'fleet.heartbeat.token.rotate', variant: HEARTBEAT_ROUTE_VARIANTS.rotate,
      parse: (input) => parseRouteInput(input, ['id']),
      run: (_principal, input) => this.heartbeats.rotateToken(input.id),
      redeem: {},
      toResult: ({ token: _token, ...result }) => result,
    }, this.loader));
    this.commands.register(routeCommand<{ id: string }, null>({
      key: 'fleet.heartbeat.delete', variant: HEARTBEAT_ROUTE_VARIANTS.remove,
      parse: (input) => parseRouteInput(input, ['id']),
      run: async (_principal, input) => {
        await this.heartbeats.remove(input.id);
        return null;
      },
    }, this.loader));
  }
}
