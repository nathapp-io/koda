/**
 * Heartbeats (US-001): a machine that pings koda on an interval, and the state its last ping puts it in.
 * No row holds the token itself, only its hash. The Prisma mapping lives in
 * `prisma-heartbeat.repository.ts`.
 */
export const HEARTBEAT_REPOSITORY = Symbol('HEARTBEAT_REPOSITORY');

/** The most heartbeats a list answers. */
export const HEARTBEATS_MAX = 100;

export type HeartbeatState = 'waiting' | 'ok' | 'failed' | 'late';

/** What the last ping says, and when the next one was due. */
export interface HeartbeatStatus {
  state: HeartbeatState;
  dueAt: Date;
  /** When the state began: the due time for `late`, the last ping for `failed`, null otherwise. */
  since: Date | null;
}

export interface HeartbeatRecord {
  id: string;
  name: string;
  /** `hashSecret` of the token; the token itself is never stored. */
  tokenHash: string;
  intervalSec: number;
  graceSec: number;
  /** When the first ping was expected. Together with `lastPingAt` it starts every due time. */
  expectedFrom: Date;
  lastPingAt: Date | null;
  lastPingOk: boolean | null;
  createdAt: Date;
  updatedAt: Date;
}

/** What `create` needs; the row's id and timestamps are the database's. */
export interface NewHeartbeat {
  name: string;
  tokenHash: string;
  intervalSec: number;
  graceSec: number;
  expectedFrom: Date;
}

/** What `update` changes. The ping columns have their own method (`ping`). */
export type HeartbeatPatch = Partial<Pick<HeartbeatRecord, 'name' | 'tokenHash' | 'intervalSec' | 'graceSec' | 'expectedFrom'>>;

export interface IHeartbeatRepository {
  /** Every heartbeat, by name, at most `HEARTBEATS_MAX`. */
  list(): Promise<HeartbeatRecord[]>;
  find(id: string): Promise<HeartbeatRecord | null>;
  count(): Promise<number>;
  /**
   * Serializes the `HEARTBEATS_MAX` quota. A create counts and inserts inside one transaction that
   * takes this lock first, so two concurrent creates cannot both read 99 and leave 101 rows (which
   * would hide the extra one from the list, the findings and the alert, all of which read at most
   * `HEARTBEATS_MAX`). Call only inside `txManager.run`.
   */
  lockQuota(): Promise<void>;
  /** Throws P2002 on a name or hash that already exists. */
  create(data: NewHeartbeat): Promise<HeartbeatRecord>;
  /** Answers the updated row, or null when the row no longer exists. */
  update(id: string, patch: HeartbeatPatch): Promise<HeartbeatRecord | null>;
  /** Hard-deletes one row; true when a row was deleted. */
  delete(id: string): Promise<boolean>;
  hasTokenHash(tokenHash: string): Promise<boolean>;
  /** Records a ping of the heartbeat holding the hash, in one statement; false when no row has it. */
  ping(tokenHash: string, ok: boolean, now: Date): Promise<boolean>;
}

const SECOND_MS = 1000;

/**
 * The state of a heartbeat at `now`. `dueAt` counts from the later of the last ping and `expectedFrom`,
 * so a ping sent before the heartbeat was expected does not move its first due time.
 */
export function heartbeatStatus(h: HeartbeatRecord, now: Date): HeartbeatStatus {
  const start = h.lastPingAt !== null && h.lastPingAt > h.expectedFrom ? h.lastPingAt : h.expectedFrom;
  const dueAt = new Date(start.getTime() + (h.intervalSec + h.graceSec) * SECOND_MS);
  if (now > dueAt) return { state: 'late', dueAt, since: dueAt };
  if (h.lastPingOk === false) return { state: 'failed', dueAt, since: h.lastPingAt };
  if (h.lastPingAt === null) return { state: 'waiting', dueAt, since: null };
  return { state: 'ok', dueAt, since: null };
}

/**
 * Whether koda slept while the ping was to be heard, so that its absence says nothing yet. Asleep at the moment the
 * ping was expected, koda missed it for certain: a script that runs once a day gets its next day. Asleep only during
 * the grace that follows, koda gives that time again after the wake and no more, so a real miss is not hidden for an
 * interval.
 */
export function fellDueInPause(h: HeartbeatRecord, now: Date, pauses: ReadonlyArray<{ from: Date; to: Date }>): boolean {
  const { state, dueAt } = heartbeatStatus(h, now);
  if (state !== 'late') return false;
  const expectedMs = dueAt.getTime() - h.graceSec * SECOND_MS;
  const nextDueMs = (h.intervalSec + h.graceSec) * SECOND_MS;
  /** When the grace is really over: every sleep while it still ran puts its end off. */
  let graceEndMs = dueAt.getTime();
  for (const pause of [...pauses].sort((a, b) => a.from.getTime() - b.from.getTime())) {
    const from = pause.from.getTime();
    const to = pause.to.getTime();
    if (from <= expectedMs && expectedMs <= to && now.getTime() <= to + nextDueMs) return true;
    if (from < graceEndMs) graceEndMs += Math.max(0, to - Math.max(from, expectedMs));
  }
  return now.getTime() <= graceEndMs;
}
