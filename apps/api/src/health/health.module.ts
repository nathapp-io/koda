import { Module } from '@nestjs/common';
import { HealthModule as CoreHealthModule, PRISMA_HEALTH_SOURCE, PrismaHealthCheck } from '@nathapp/nestjs-health';
import { PrismaHealthIndicator } from '@nathapp/nestjs-prisma';
import { HealthController } from './health.controller';
import { APP_VERSION, readAppVersion } from './app-version';

/** Below the 3 s timeout of the container healthchecks, so a hung database answers 503 instead of a cut connection. */
const READINESS_TIMEOUT_MS = 2_000;

/** Binds the core Prisma check to the API's client (`PrismaModule` is global). */
@Module({
  providers: [PrismaHealthIndicator, { provide: PRISMA_HEALTH_SOURCE, useExisting: PrismaHealthIndicator }],
  exports: [PRISMA_HEALTH_SOURCE],
})
class PrismaHealthSourceModule {}

/** `controller: false`: koda's own controller serves the routes, so they carry the permission declarations. */
@Module({
  imports: [
    CoreHealthModule.registerAsync({
      controller: false,
      imports: [PrismaHealthSourceModule],
      useFactory: () => ({ readiness: [PrismaHealthCheck], timeoutMs: READINESS_TIMEOUT_MS }),
    }),
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_VERSION, useFactory: readAppVersion }],
})
export class HealthModule {}
