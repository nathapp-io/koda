import { describe, expect, test } from 'bun:test';
import type { RemovedWorktree, RunnerDiskUsage } from '@nathapp/fleet-protocol';
import { HousekeepingReport } from './housekeeping-report';

const removal = (threadId: string, repoId = `repo-${threadId}`): RemovedWorktree => ({ threadId, repoId, reason: 'pr_done' });
const usage = (bytes: number): RunnerDiskUsage => ({ threadsBytes: bytes, workspaceBytes: bytes * 2, measuredAt: '2026-12-19T00:00:00.000Z' });

describe('HousekeepingReport (US-008)', () => {
  test('AC-9: yields a recorded removal and disk measurement, and after settle(2xx) yields nothing until new data', () => {
    const report = new HousekeepingReport();
    const one = removal('t1');
    report.record(one);
    report.setDiskUsage(usage(10));

    expect(report.next()).toEqual({ removedWorktrees: [one], diskUsage: usage(10) });

    report.settle(200);
    expect(report.next()).toBeUndefined();

    const two = removal('t2');
    report.record(two);
    expect(report.next()).toEqual({ removedWorktrees: [two] });
  });

  test('AC-10: after settle with no answer or a 5xx the next request part carries the same removals again', () => {
    const report = new HousekeepingReport();
    const one = removal('t1');
    report.record(one);
    report.setDiskUsage(usage(10));

    expect(report.next()).toEqual({ removedWorktrees: [one], diskUsage: usage(10) });
    report.settle(null);
    expect(report.next()).toEqual({ removedWorktrees: [one], diskUsage: usage(10) });
    report.settle(503);
    expect(report.next()).toEqual({ removedWorktrees: [one], diskUsage: usage(10) });
  });

  test('AC-11: after settle(400) or settle(413), the pending removals are dropped', () => {
    for (const status of [400, 413]) {
      const report = new HousekeepingReport();
      report.record(removal('t1'));
      expect(report.next()?.removedWorktrees).toHaveLength(1);
      report.settle(status);
      expect(report.next()).toBeUndefined();
    }
  });

  test('#702 R-L2: after settle(400) or settle(413) the refused disk measurement is not sent again', () => {
    for (const status of [400, 413]) {
      const report = new HousekeepingReport();
      report.record(removal('t1'));
      report.setDiskUsage(usage(10));
      expect(report.next()).toEqual({ removedWorktrees: [removal('t1')], diskUsage: usage(10) });
      report.settle(status);
      expect(report.next()).toBeUndefined();

      report.setDiskUsage(usage(20));
      expect(report.next()).toEqual({ removedWorktrees: [], diskUsage: usage(20) });
    }
  });

  test('AC-12: with 300 pending removals one request carries the first 256 and after settle(2xx) the next carries 44', () => {
    const report = new HousekeepingReport();
    const all = Array.from({ length: 300 }, (_, index) => removal(`t${index}`));
    for (const entry of all) report.record(entry);

    const first = report.next();
    expect(first?.removedWorktrees).toHaveLength(256);
    expect(first?.removedWorktrees).toEqual(all.slice(0, 256));

    report.settle(200);
    const second = report.next();
    expect(second?.removedWorktrees).toHaveLength(44);
    expect(second?.removedWorktrees).toEqual(all.slice(256));
  });

  test('settle(2xx) drops only the sent removals: one recorded while the request was in flight stays pending', () => {
    const report = new HousekeepingReport();
    report.record(removal('t1'));
    report.next();
    report.record(removal('t2'));
    report.settle(200);
    expect(report.next()).toEqual({ removedWorktrees: [removal('t2')] });
  });

  test('a measurement recorded while a request was in flight is sent on the next request', () => {
    const report = new HousekeepingReport();
    report.setDiskUsage(usage(10));
    report.next();
    report.setDiskUsage(usage(20));
    report.settle(200);
    expect(report.next()).toEqual({ removedWorktrees: [], diskUsage: usage(20) });
  });

  test('settle without a pending request part settles nothing', () => {
    const report = new HousekeepingReport();
    report.record(removal('t1'));
    report.settle(200);
    expect(report.next()).toEqual({ removedWorktrees: [removal('t1')] });
  });
});
