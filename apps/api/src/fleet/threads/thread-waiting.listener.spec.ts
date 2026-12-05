import { createMock } from '@golevelup/ts-vitest';
import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SYSTEM_WRITER_METADATA } from '../../permissions/system-writer.decorator';
import { ThreadWaitingListener } from './thread-waiting.listener';
import type { ThreadsService } from './threads.service';

/**
 * thread-steer US-004: the listener that starts a thread's waiting turn after a committed event.
 *
 * `THREAD_WAITING_CHECK` is emitted best-effort from the transactions that leave a message worth a turn (US-003), so
 * this listener is the receiving end: it asks the service to start the batch and never throws back into the emitter
 * that already committed. A logged failure leaves the batch for the next check to retry.
 */
function build() {
  const threads = createMock<ThreadsService>();
  threads.startWaitingTurn.mockResolvedValue(undefined);
  return { listener: new ThreadWaitingListener(threads), threads };
}

describe('ThreadWaitingListener / waiting turn start', () => {
  it('starts the waiting turn of the event\'s thread', async () => {
    const { listener, threads } = build();

    await listener.onWaitingCheck({ threadId: 't1' });

    expect(threads.startWaitingTurn).toHaveBeenCalledExactlyOnceWith('t1');
  });

  it('AC-2: logs and does not rethrow when startWaitingTurn rejects', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warn.mockClear();
    try {
      const { listener, threads } = build();
      threads.startWaitingTurn.mockRejectedValue(new Error('db down'));

      await expect(listener.onWaitingCheck({ threadId: 't1' })).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('t1'));
      // The reason is logged by class, never as its text, which may quote stored data.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Error'));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('db down');
    } finally {
      warn.mockRestore();
    }
  });

  it('declares the system writer key its start writes under', () => {
    expect(new Reflector().get(SYSTEM_WRITER_METADATA, ThreadWaitingListener)).toBe('system.thread-waiting.start');
  });
});
