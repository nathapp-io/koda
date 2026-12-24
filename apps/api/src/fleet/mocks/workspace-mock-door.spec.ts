import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import type { MockCommentsService } from './mock-comments.service';
import type { MockReadService } from './mock-read.service';
import { MockException } from './mock.exception';
import { WorkspaceMockDoor } from './workspace-mock-door';

const SCOPE = { kind: 'workspace', userId: 'user-kl' } as const;

describe('WorkspaceMockDoor', () => {
  function build(thread: object | null = { id: 't1' }, mockThreadId = 't1') {
    const threads = { get: vi.fn().mockResolvedValue(thread) };
    const reads = { requireVisible: vi.fn().mockResolvedValue({ mock: { id: 'm1', threadId: mockThreadId } }) };
    const comments = { requireOnMock: vi.fn().mockResolvedValue(undefined) };
    const door = new WorkspaceMockDoor(
      threads as unknown as ChatThreadRepository,
      reads as unknown as MockReadService,
      comments as unknown as MockCommentsService,
    );
    return { door, threads, reads, comments };
  }

  it('opens on the caller\'s own workspace thread, its mock and that mock\'s comment', async () => {
    const { door, threads, reads, comments } = build();

    await expect(door.comment('user-kl', 't1', 'm1', 'c1')).resolves.toEqual(SCOPE);
    expect(threads.get).toHaveBeenCalledWith(SCOPE, 't1');
    expect(reads.requireVisible).toHaveBeenCalledWith(SCOPE, 'm1');
    expect(comments.requireOnMock).toHaveBeenCalledWith('m1', 'c1');
  });

  it('answers a thread that is not the caller\'s as missing, and reads no mock', async () => {
    const { door, reads, comments } = build(null);

    await expect(door.comment('user-kl', 't1', 'm1', 'c1')).rejects.toMatchObject({ prefix: 'threads.notFound' });
    expect(reads.requireVisible).not.toHaveBeenCalled();
    expect(comments.requireOnMock).not.toHaveBeenCalled();
  });

  it('answers a mock of another of the caller\'s threads as a missing mock', async () => {
    const { door, comments } = build({ id: 't1' }, 't2');

    await expect(door.comment('user-kl', 't1', 'm1', 'c1')).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    await expect(door.mock('user-kl', 't1', 'm1')).rejects.toBeInstanceOf(MockException);
    expect(comments.requireOnMock).not.toHaveBeenCalled();
  });
});
