import { describe, expect, it } from 'vitest';
import { jobFeatureFor, readableThreadWhere } from './readable-thread';

describe('readableThreadWhere (#760)', () => {
  it('shows a viewer every shared thread and their own workspace threads', () => {
    expect(readableThreadWhere('u1')).toEqual({ OR: [{ kind: { not: 'WORKSPACE' } }, { createdById: 'u1' }] });
  });

  it.each([[''], [undefined], [null]])('shows no workspace thread when the viewer is %p', (viewer) => {
    expect(readableThreadWhere(viewer as unknown as string)).toEqual({ kind: { not: 'WORKSPACE' } });
  });
});

describe('jobFeatureFor (#760)', () => {
  it('leaves the thread id out of a thread job the viewer may not see', () => {
    expect(jobFeatureFor({ command: 'THREAD', feature: 'thread-th1' }, false)).toBe('thread');
    expect(jobFeatureFor({ command: 'THREAD', feature: 'thread-th1' }, true)).toBe('thread-th1');
  });

  it('never changes the feature of another job', () => {
    expect(jobFeatureFor({ command: 'RUN', feature: 'thread-pool' }, false)).toBe('thread-pool');
  });
});
