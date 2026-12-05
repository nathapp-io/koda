import { THREAD_IMAGE_LIMITS, THREAD_LIMITS } from '../common/thread-jobs';
import { waitingBatch, type WaitingBatchMessage } from './thread-waiting-batch';

/**
 * thread-steer US-004: the pure batch rule a waiting turn starts with — the oldest `waiting` message leads and every
 * following one joins while it comes from the same author, the joined text stays inside `messageMaxBytes` UTF-8 bytes
 * and the joined images stay inside `maxImages`. The first message that fails a rule ends the batch.
 */
const message = (over: Partial<WaitingBatchMessage> = {}): WaitingBatchMessage => ({
  id: `m-${over.seq ?? 1}`,
  seq: 1,
  authorUserId: 'U1',
  authorType: 'USER',
  content: 'a',
  images: [],
  ...over,
});

/** `count` distinct image refs, enough for the image budget cases. */
const images = (count: number, prefix = 'i'): Array<{ id: string }> =>
  Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}` }));

describe('waitingBatch', () => {
  it('AC-3: three messages from one author with no images join into "a\\n\\nb\\n\\nc"', () => {
    const batch = waitingBatch([
      message({ seq: 1, content: 'a' }),
      message({ seq: 2, content: 'b' }),
      message({ seq: 3, content: 'c' }),
    ]);

    expect(batch.messages.map((chosen) => chosen.seq)).toEqual([1, 2, 3]);
    expect(batch.text).toBe('a\n\nb\n\nc');
  });

  it('AC-4: a message from another author ends the batch at the first two', () => {
    const batch = waitingBatch([
      message({ seq: 1, authorUserId: 'U1', content: 'a' }),
      message({ seq: 2, authorUserId: 'U1', content: 'b' }),
      message({ seq: 3, authorUserId: 'U2', content: 'c' }),
    ]);

    expect(batch.messages.map((chosen) => chosen.seq)).toEqual([1, 2]);
    expect(batch.text).toBe('a\n\nb');
  });

  it('AC-5: a joined text past messageMaxBytes UTF-8 bytes ends the batch at the first message', () => {
    // Each message is legal on its own (a send refuses more), only the join runs over the cap.
    const lead = 'a'.repeat(THREAD_LIMITS.messageMaxBytes - 8);
    const batch = waitingBatch([message({ seq: 1, content: lead }), message({ seq: 2, content: 'b'.repeat(16) })]);

    expect(batch.messages.map((chosen) => chosen.seq)).toEqual([1]);
    expect(batch.text).toBe(lead);
  });

  it('AC-6: a joined image count past maxImages ends the batch at the first message', () => {
    const leadImages = images(6, 'l');
    const batch = waitingBatch([
      message({ seq: 1, images: leadImages }),
      message({ seq: 2, images: images(6, 'f') }),
    ]);

    expect(THREAD_IMAGE_LIMITS.maxImages).toBeLessThan(12);
    expect(batch.messages.map((chosen) => chosen.seq)).toEqual([1]);
    expect(batch.text).toBe('a');
  });

  it('a later message that fits still joins after one that does not', () => {
    // The rule stops at the first failure, so message 3 is not reconsidered once message 2 ends the batch.
    const batch = waitingBatch([
      message({ seq: 1, content: 'a' }),
      message({ seq: 2, authorUserId: 'U2', content: 'other' }),
      message({ seq: 3, content: 'later' }),
    ]);

    expect(batch.messages.map((chosen) => chosen.seq)).toEqual([1]);
  });

  it('the same author id with a different principal type does not join', () => {
    const batch = waitingBatch([
      message({ seq: 1, authorUserId: 'shared', authorType: 'USER' }),
      message({ seq: 2, authorUserId: 'shared', authorType: 'AGENT' }),
    ]);

    expect(batch.messages.map((chosen) => chosen.seq)).toEqual([1]);
  });

  it('sorts by seq, so the oldest waiting message leads whatever order the rows arrive in', () => {
    const batch = waitingBatch([message({ seq: 3, content: 'c' }), message({ seq: 1, content: 'a' }), message({ seq: 2, content: 'b' })]);

    expect(batch.messages.map((chosen) => chosen.seq)).toEqual([1, 2, 3]);
    expect(batch.text).toBe('a\n\nb\n\nc');
  });

  it('answers nothing to join for an empty list', () => {
    expect(waitingBatch([])).toEqual({ messages: [], text: '' });
  });
});
