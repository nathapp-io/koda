import { withSlotHolders } from './queued-holders';
import type { ChatThreadRepository, ThreadScope } from './domain/chat-thread.domain';
import type { QueuedVerdict } from '../jobs/placement.service';

describe('withSlotHolders (US-006)', () => {
  const scope: ThreadScope = { kind: 'project', projectId: 'p1' };
  const verdict: QueuedVerdict = {
    jobId: 'queued', queuedAt: new Date(0), verdict: 'no_fit',
    reasons: [{ runnerId: 'r1', runnerName: 'Runner 1', reason: 'thread_capacity' }],
  };
  const holder = { runnerId: 'r1', id: 't2', title: 'Visible thread', jobId: 'j2', turnId: 'turn2', createdById: 'u2' };
  const repository = (counts: Map<string, number>) => ({
    slotHolders: vi.fn().mockResolvedValue([holder]),
    slotSessionCounts: vi.fn().mockResolvedValue(counts),
  } as unknown as ChatThreadRepository);

  it('AC-4: preserves the visible holder creator', async () => {
    const threads = repository(new Map());
    const result = await withSlotHolders(threads, scope, verdict);
    expect(result?.reasons[0]?.holders).toEqual([{ id: 't2', title: 'Visible thread', jobId: 'j2', turnId: 'turn2', createdById: 'u2' }]);
  });

  it('AC-5: counts running sessions hidden outside the visible scope', async () => {
    const threads = repository(new Map([['r1', 3]]));
    const result = await withSlotHolders(threads, scope, verdict);
    expect(result?.reasons[0]?.hiddenHolders).toBe(2);
  });

  it('AC-6: clamps a negative hidden count to zero', async () => {
    const threads = repository(new Map([['r1', 0]]));
    const result = await withSlotHolders(threads, scope, verdict);
    expect(result?.reasons[0]?.hiddenHolders).toBe(0);
  });

  it('AC-7: treats a missing runner count as zero', async () => {
    const threads = repository(new Map());
    const result = await withSlotHolders(threads, scope, verdict);
    expect(result?.reasons[0]?.hiddenHolders).toBe(0);
  });

  it('AC-10: strips the placement runner id from enriched reasons', async () => {
    const result = await withSlotHolders(repository(new Map()), scope, verdict);
    expect(result?.reasons[0]).not.toHaveProperty('runnerId');
  });
});
