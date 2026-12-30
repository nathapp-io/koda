import { Controller, Headers, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '@nathapp/nestjs-auth';
import { Throttle } from '@nathapp/nestjs-throttler';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { HEARTBEAT_EXIT_MAX, HeartbeatPingService } from './heartbeat-ping.service';

/** Sixty pings a minute from one address: a script pings once a minute at most. */
const HEARTBEAT_PING_LIMIT = 60;
const HEARTBEAT_PING_TTL_MS = 60_000;

/**
 * US-002: the anonymous route a script calls when it finishes.
 *
 * The token travels in the `X-Heartbeat-Token` header and never in the address, because addresses
 * end up in logs. The route is `@Public()` and carries the public catalog key
 * `heartbeat.ping.ingest`, so it authenticates itself: it looks the token's hash up in one
 * statement and answers one `401 fleet.heartbeat.40000` for a missing and an unknown token alike.
 */
@ApiTags('heartbeats')
@Controller('heartbeats')
export class HeartbeatPingController {
  constructor(private readonly pings: HeartbeatPingService) {}

  @Post('ping')
  @HttpCode(204)
  @Public()
  @UseGuards(RequiresGuard)
  @Requires('heartbeat.ping.ingest')
  @Throttle({ default: { limit: HEARTBEAT_PING_LIMIT, ttl: HEARTBEAT_PING_TTL_MS } })
  @ApiOperation({ summary: 'Report a run of a script that pings koda on an interval (anonymous)' })
  @ApiHeader({
    name: 'x-heartbeat-token',
    required: true,
    description: 'The `kh_` token of the heartbeat, shown once when it was created or rotated.',
  })
  @ApiQuery({
    name: 'exit',
    required: false,
    description: `The exit code of the script, a whole number from 0 to ${HEARTBEAT_EXIT_MAX}; 0 or absent is a success.`,
  })
  @ApiResponse({ status: 204, description: 'Ping stored' })
  @ApiResponse({ status: 400, description: 'exit is not a whole number from 0 to 255' })
  @ApiResponse({ status: 401, description: 'The X-Heartbeat-Token header is missing or its token is unknown' })
  @ApiResponse({ status: 429, description: 'More than 60 pings in a minute from one address' })
  async ping(
    @Headers('x-heartbeat-token') token?: string,
    @Query('exit') exit?: string,
  ): Promise<void> {
    await this.pings.ping(token, exit);
    return undefined;
  }
}
