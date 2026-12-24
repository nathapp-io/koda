import { describe, expect, it } from 'vitest';
import { readableThreadWhere } from './readable-thread';

describe('readableThreadWhere (#760)', () => {
  it('shows a viewer every shared thread and their own workspace threads', () => {
    expect(readableThreadWhere('u1')).toEqual({ OR: [{ kind: { not: 'WORKSPACE' } }, { createdById: 'u1' }] });
  });

  it.each([[''], [undefined], [null]])('shows no workspace thread when the viewer is %p', (viewer) => {
    expect(readableThreadWhere(viewer as unknown as string)).toEqual({ kind: { not: 'WORKSPACE' } });
  });
});
