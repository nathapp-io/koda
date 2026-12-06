import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { currentContext } from '../../action-context/action-context';
import { SYSTEM_WRITER_METADATA } from '../../permissions/system-writer.decorator';
import {
  ThreadWaitingSweeper,
  WAITING_STALE_MS,
  WAITING_SWEEP_LIMIT,
  WAITING_SWEEP_MS,
} from './thread-waiting.sweeper';
import type { ThreadsService } from './threads.service';

/**
 * pre-release-fixes US-002: the bounded periodic sweep of stranded waiting turns.
 *
 * A send stored `waiting` asks for one check (US-001), but nothing swept the threads a lost or failed check left
 * behind. This sweeper is that floor: it takes the threads whose oldest `waiting` message has been stranded longer
 * than its own window and runs the existing start on each, one failure never stopping the rest.
 */
const NOW = new Date('2026-10-05T10:00:00Z');

function build(ids: string[] = ['a', 'b'], sweepEnabled = false) {
  const threads = {
    staleWaitingThreadIds: vi.fn(async (_olderThan: Date, _limit: number): Promise<string[]> => ids),
    startWaitingTurn: vi.fn(async (_threadId: string): Promise<void> => undefined),
  };
  const sweeper = new ThreadWaitingSweeper(threads as unknown as ThreadsService, { sweepEnabled });
  return { sweeper, threads };
}

/** An error whose class name is all a log line may carry. */
class StoredTextError extends Error {
  constructor() {
    super('quote of a stored message: run the secret command');
  }
}

describe('ThreadWaitingSweeper', () => {
  it('AC-6: starts the next thread of the batch after one start throws', async () => {
    const { sweeper, threads } = build();
    threads.startWaitingTurn.mockImplementation(async (threadId: string): Promise<void> => {
      if (threadId === 'a') throw new Error('db down');
    });

    await sweeper.tick(NOW);

    expect(threads.startWaitingTurn.mock.calls).toEqual([['a'], ['b']]);
  });

  it('AC-7: answers checked/failed counts for the batch it walked', async () => {
    const { sweeper, threads } = build();
    threads.startWaitingTurn.mockImplementation(async (threadId: string): Promise<void> => {
      if (threadId === 'a') throw new Error('db down');
    });

    await expect(sweeper.tick(NOW)).resolves.toEqual({ checked: 2, failed: 1 });
  });

  it('AC-8: asks for the threads stranded longer than the stale window, at most one batch', async () => {
    const { sweeper, threads } = build();

    await sweeper.tick(NOW);

    expect(threads.staleWaitingThreadIds).toHaveBeenCalledExactlyOnceWith(
      new Date(NOW.getTime() - WAITING_STALE_MS),
      WAITING_SWEEP_LIMIT,
    );
  });

  it('AC-14: logs a failed start by the error\'s class name only', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warn.mockClear();
    try {
      const { sweeper, threads } = build(['a']);
      threads.startWaitingTurn.mockRejectedValue(new StoredTextError());

      await sweeper.tick(NOW);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('a'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('StoredTextError'));
      // The reason is logged by class, never as its text, which may quote stored data.
      expect(JSON.stringify(warn.mock.calls)).not.toContain('quote of a stored message');
    } finally {
      warn.mockRestore();
    }
  });

  it('declares the system writer key its starts write under, and drains within it', async () => {
    const { sweeper, threads } = build(['a']);
    const seen: Array<ReturnType<typeof currentContext>> = [];
    threads.staleWaitingThreadIds.mockImplementation(async () => {
      seen.push(currentContext());
      return ['a'];
    });

    expect(new Reflector().get(SYSTEM_WRITER_METADATA, ThreadWaitingSweeper)).toBe('system.thread-waiting.start');
    await sweeper.tick(NOW);

    expect(seen[0]?.actor).toEqual({ type: 'SYSTEM', id: 'thread-waiting' });
    expect(seen[0]?.origin).toBe('system');
  });

  describe('timers', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('AC-9: schedules no interval when the sweep is disabled', async () => {
      const { sweeper, threads } = build(['a'], false);
      sweeper.onModuleInit();
      try {
        await vi.advanceTimersByTimeAsync(300_000);
      } finally {
        sweeper.onModuleDestroy();
      }

      expect(threads.staleWaitingThreadIds).not.toHaveBeenCalled();
    });

    it('AC-10: sweeps once every WAITING_SWEEP_MS when enabled', async () => {
      const { sweeper, threads } = build(['a'], true);
      sweeper.onModuleInit();
      try {
        await vi.advanceTimersByTimeAsync(WAITING_SWEEP_MS);
      } finally {
        sweeper.onModuleDestroy();
      }

      expect(threads.staleWaitingThreadIds).toHaveBeenCalledTimes(1);
      expect(threads.startWaitingTurn).toHaveBeenCalledExactlyOnceWith('a');
    });

    it('AC-11: stops sweeping after onModuleDestroy', async () => {
      const { sweeper, threads } = build(['a'], true);
      sweeper.onModuleInit();
      await vi.advanceTimersByTimeAsync(WAITING_SWEEP_MS);
      sweeper.onModuleDestroy();
      await vi.advanceTimersByTimeAsync(WAITING_SWEEP_MS);

      expect(threads.staleWaitingThreadIds).toHaveBeenCalledTimes(1);
    });

    it('keeps a failing tick from escaping the interval and swallows it by class name', async () => {
      const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      error.mockClear();
      try {
        const { sweeper, threads } = build([], true);
        threads.staleWaitingThreadIds.mockRejectedValue(new StoredTextError());
        sweeper.onModuleInit();
        try {
          await vi.advanceTimersByTimeAsync(WAITING_SWEEP_MS);
        } finally {
          sweeper.onModuleDestroy();
        }

        expect(error).toHaveBeenCalledWith(expect.stringContaining('StoredTextError'));
        expect(JSON.stringify(error.mock.calls)).not.toContain('quote of a stored message');
      } finally {
        error.mockRestore();
      }
    });
  });
});
