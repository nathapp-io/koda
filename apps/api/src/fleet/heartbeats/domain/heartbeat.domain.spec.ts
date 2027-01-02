import { HEARTBEATS_MAX, fellDueInPause, heartbeatStatus, type HeartbeatRecord } from './heartbeat.domain';

const at = (iso: string): Date => new Date(iso);

/** An hourly heartbeat expected from midnight: due 01:05 (the hour plus the 5 minute grace). */
const base: HeartbeatRecord = {
  id: 'hb-1',
  name: 'nightly-backup',
  tokenHash: 'stored-hash',
  intervalSec: 3600,
  graceSec: 300,
  expectedFrom: at('2027-03-01T00:00:00.000Z'),
  lastPingAt: null,
  lastPingOk: null,
  createdAt: at('2027-02-28T00:00:00.000Z'),
  updatedAt: at('2027-02-28T00:00:00.000Z'),
};

const pinged = (lastPingAt: string, lastPingOk: boolean): HeartbeatRecord => ({
  ...base,
  lastPingAt: at(lastPingAt),
  lastPingOk,
});

describe('heartbeatStatus', () => {
  it('AC-1: a heartbeat never pinged is waiting before its due time, with no since', () => {
    const status = heartbeatStatus(base, at('2027-03-01T01:04:59.000Z'));

    expect(status).toEqual({ state: 'waiting', dueAt: at('2027-03-01T01:05:00.000Z'), since: null });
  });

  it('AC-2: a heartbeat never pinged is late one second after its due time, since the due time', () => {
    const status = heartbeatStatus(base, at('2027-03-01T01:05:01.000Z'));

    expect(status).toEqual({ state: 'late', dueAt: at('2027-03-01T01:05:00.000Z'), since: at('2027-03-01T01:05:00.000Z') });
  });

  it('AC-3: a good ping exactly at its due time is still ok', () => {
    const h = pinged('2027-03-01T00:30:00.000Z', true);
    const dueAt = at('2027-03-01T01:35:00.000Z');

    const status = heartbeatStatus(h, dueAt);

    expect(status).toEqual({ state: 'ok', dueAt, since: null });
  });

  it('AC-4: a failed ping before its due time is failed, since the last ping', () => {
    const h = pinged('2027-03-01T00:30:00.000Z', false);

    const status = heartbeatStatus(h, at('2027-03-01T00:45:00.000Z'));

    expect(status).toEqual({
      state: 'failed',
      dueAt: at('2027-03-01T01:35:00.000Z'),
      since: at('2027-03-01T00:30:00.000Z'),
    });
  });

  it('AC-5: a failed ping after its due time is late', () => {
    const h = pinged('2027-03-01T00:30:00.000Z', false);

    const status = heartbeatStatus(h, at('2027-03-01T01:36:00.000Z'));

    expect(status).toEqual({
      state: 'late',
      dueAt: at('2027-03-01T01:35:00.000Z'),
      since: at('2027-03-01T01:35:00.000Z'),
    });
  });

  it('AC-6: due time counts from expectedFrom when that is later than the last ping', () => {
    // A ping before expectedFrom would put the due time at 00:05 if it counted from the ping.
    const h = pinged('2027-02-28T23:00:00.000Z', true);

    expect(heartbeatStatus(h, at('2027-03-01T01:04:00.000Z'))).toEqual({
      state: 'ok',
      dueAt: at('2027-03-01T01:05:00.000Z'),
      since: null,
    });
    expect(heartbeatStatus(h, at('2027-03-01T01:05:01.000Z')).state).toBe('late');
  });

  it('answers ok for a good ping before the due time, with no since', () => {
    const h = pinged('2027-03-01T00:30:00.000Z', true);

    expect(heartbeatStatus(h, at('2027-03-01T00:31:00.000Z'))).toEqual({
      state: 'ok',
      dueAt: at('2027-03-01T01:35:00.000Z'),
      since: null,
    });
  });

  it('caps a read at HEARTBEATS_MAX', () => {
    expect(HEARTBEATS_MAX).toBe(100);
  });
});

describe('fellDueInPause', () => {
  /** Expected daily at 02:00 with an hour of grace: late after 03:00. */
  const daily: HeartbeatRecord = { ...base, intervalSec: 86_400, graceSec: 3600, lastPingAt: at('2027-03-01T02:00:00.000Z'), lastPingOk: true };
  const held = (now: string, ...pauses: Array<[string, string]>) =>
    fellDueInPause(daily, at(`2027-03-02T${now}:00.000Z`), pauses.map(([from, to]) => ({ from: at(`2027-03-02T${from}:00.000Z`), to: at(`2027-03-02T${to}:00.000Z`) })));

  it('a sleep over the end of the grace gives the rest of it again after the wake', () => {
    expect(held('08:02', ['02:05', '08:00'])).toBe(true);
    expect(held('08:55', ['02:05', '08:00'])).toBe(true);
    expect(held('08:56', ['02:05', '08:00'])).toBe(false);
  });

  it('a sleep inside the grace puts its end off by as long', () => {
    expect(held('03:20', ['02:10', '02:30'])).toBe(true);
    expect(held('03:21', ['02:10', '02:30'])).toBe(false);
  });

  it('a second sleep counts when the first one kept the grace open, in any order', () => {
    expect(held('06:10', ['03:10', '06:00'], ['02:10', '02:30'])).toBe(true);
    expect(held('06:11', ['03:10', '06:00'], ['02:10', '02:30'])).toBe(false);
    expect(held('06:05', ['03:10', '06:00'])).toBe(false);
  });
});
