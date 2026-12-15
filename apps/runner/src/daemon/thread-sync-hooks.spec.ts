import { describe, expect, test } from 'bun:test';
import { threadSyncDeps, wireThreadIdleWake } from './thread-sync-hooks';

describe('thread sync hooks', () => {
  test('AC-1: exposes the supervisor idle thread count', () => {
    const deps = threadSyncDeps({ idleThreadSessions: () => 2, releaseIdleThread: () => undefined });
    expect(deps.idleThreadSessions()).toBe(2);
  });

  test('AC-2: releases the requested idle thread capacity', () => {
    const released: number[] = [];
    const deps = threadSyncDeps({ idleThreadSessions: () => 0, releaseIdleThread: (capacity) => released.push(capacity) });
    deps.onThreadCapacityPressure(3);
    expect(released).toEqual([3]);
  });

  test('AC-3: wakes the loop once for one idle event', () => {
    let listener: (() => void) | undefined;
    const wake = () => { wakes += 1; };
    let wakes = 0;
    wireThreadIdleWake({ onThreadIdle: (callback) => { listener = callback; return () => { listener = undefined; }; } }, { wake });
    listener?.();
    expect(wakes).toBe(1);
  });

  test('AC-4: unsubscribe prevents future idle wakes', () => {
    let listener: (() => void) | undefined;
    let wakes = 0;
    const unsubscribe = wireThreadIdleWake({ onThreadIdle: (callback) => { listener = callback; return () => { listener = undefined; }; } }, { wake: () => { wakes += 1; } });
    unsubscribe();
    listener?.();
    expect(wakes).toBe(0);
  });
});
