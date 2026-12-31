import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { GlobalLock, lockGlobal } from '../../common/utils/advisory-lock';
import {
  HEARTBEATS_MAX,
  type HeartbeatPatch,
  type HeartbeatRecord,
  type IHeartbeatRepository,
  type NewHeartbeat,
} from './domain/heartbeat.domain';

interface HeartbeatRow {
  id: string;
  name: string;
  tokenHash: string;
  intervalSec: number;
  graceSec: number;
  expectedFrom: Date;
  lastPingAt: Date | null;
  lastPingOk: boolean | null;
  createdAt: Date;
  updatedAt: Date;
}

const toRecord = (row: HeartbeatRow): HeartbeatRecord => ({
  id: row.id,
  name: row.name,
  tokenHash: row.tokenHash,
  intervalSec: row.intervalSec,
  graceSec: row.graceSec,
  expectedFrom: row.expectedFrom,
  lastPingAt: row.lastPingAt,
  lastPingOk: row.lastPingOk,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/**
 * US-001: the heartbeat rows. Deliberately not an `AbstractPrismaRepository`, like
 * `PrismaOperatorRepository`: every method is a filtered read or write over a list of at most
 * `HEARTBEATS_MAX` rows. The token hash lookups are the point — they find a row no other column names.
 */
@Injectable()
export class PrismaHeartbeatRepository implements IHeartbeatRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  async list(): Promise<HeartbeatRecord[]> {
    const rows = await this.db.heartbeat.findMany({ orderBy: { name: 'asc' }, take: HEARTBEATS_MAX });
    return rows.map(toRecord);
  }

  async find(id: string): Promise<HeartbeatRecord | null> {
    const row = await this.db.heartbeat.findUnique({ where: { id } });
    return row === null ? null : toRecord(row);
  }

  count(): Promise<number> {
    return this.db.heartbeat.count();
  }

  /** Serializes the `HEARTBEATS_MAX` quota. Call inside `txManager.run` only. */
  async lockQuota(): Promise<void> {
    await lockGlobal(this.db, GlobalLock.HEARTBEAT_QUOTA);
  }

  async create(data: NewHeartbeat): Promise<HeartbeatRecord> {
    const row = await this.db.heartbeat.create({
      data: {
        name: data.name,
        tokenHash: data.tokenHash,
        intervalSec: data.intervalSec,
        graceSec: data.graceSec,
        expectedFrom: data.expectedFrom,
      },
    });
    return toRecord(row);
  }

  async update(id: string, patch: HeartbeatPatch): Promise<HeartbeatRecord | null> {
    // `update` throws P2025 on a missing row; the caller wants null, so look it up under a guarded update.
    const rows = await this.db.heartbeat.updateManyAndReturn({ where: { id }, data: patch });
    const row = rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.db.heartbeat.deleteMany({ where: { id } });
    return result.count > 0;
  }

  async hasTokenHash(tokenHash: string): Promise<boolean> {
    const row = await this.db.heartbeat.findFirst({ where: { tokenHash }, select: { id: true } });
    return row !== null;
  }

  async ping(tokenHash: string, ok: boolean, now: Date): Promise<boolean> {
    // One statement: the row either holds the hash and takes both columns, or nothing is written.
    const rows = await this.db.heartbeat.updateManyAndReturn({
      where: { tokenHash },
      data: { lastPingAt: now, lastPingOk: ok },
      select: { id: true },
    });
    return rows.length > 0;
  }
}
