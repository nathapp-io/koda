import { Controller, Get, HttpCode, Inject, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Public } from '@nathapp/nestjs-auth';
import { HealthExecutorService } from '@nathapp/nestjs-health';
import { firstValueFrom } from 'rxjs';
import { Requires } from '../permissions/requires.decorator';
import { RequiresGuard } from '../permissions/requires.guard';
import { APP_VERSION } from './app-version';

const ok = (version: string | null) => ({ status: 'ok', timestamp: new Date().toISOString(), version });

/**
 * `GET /health` is readiness: the compose healthchecks and the deploy scripts gate on it, and it keeps this path so
 * they still work after a rollback to an image that has no other health route. `GET /health/live` is liveness.
 */
@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthExecutorService,
    @Inject(APP_VERSION) private readonly version: string | null,
  ) {}

  @Get()
  @Requires('health.read')
  @UseGuards(RequiresGuard)
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Readiness check: the API can reach its database' })
  @ApiResponse({ status: 200, description: 'Service is ready' })
  @ApiResponse({ status: 503, description: 'The database is unreachable' })
  async check() {
    // Rejects with a 503 when a check is down.
    await firstValueFrom(this.health.runReadiness());
    return ok(this.version);
  }

  @Get('live')
  @Requires('health.read')
  @UseGuards(RequiresGuard)
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Liveness check: the API process answers, whatever the state of its database' })
  @ApiResponse({ status: 200, description: 'Process is up' })
  live() {
    return ok(this.version);
  }
}
