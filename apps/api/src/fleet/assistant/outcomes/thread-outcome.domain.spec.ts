import { requesterMayWake } from './thread-outcome.domain';

describe('requesterMayWake', () => {
  const project = { kind: 'PROJECT', createdById: 'u1', createdByType: 'USER' } as const;

  it('AC-1: allows a requester matching creator id and type without keys', () => {
    expect(requesterMayWake(project, { type: 'USER', id: 'u1' }, new Set())).toBe(true);
  });

  it('AC-2: does not treat an agent with the same id as the user creator', () => {
    expect(requesterMayWake(project, { type: 'AGENT', id: 'u1' }, new Set())).toBe(false);
  });

  it('AC-3: treats a null creator type as USER', () => {
    expect(requesterMayWake({ ...project, createdByType: null }, { type: 'USER', id: 'u1' }, new Set())).toBe(true);
  });

  it('AC-4: does not allow a non-creator with only the own-send key on a project thread', () => {
    expect(requesterMayWake(project, { type: 'USER', id: 'u2' }, new Set(['thread.message.send.own']))).toBe(false);
  });

  it('AC-5: allows a non-creator with the full send key on a project thread', () => {
    expect(requesterMayWake(project, { type: 'USER', id: 'u2' }, new Set(['thread.message.send']))).toBe(true);
  });

  it('AC-6: does not allow a non-creator to wake a workspace thread, even with the full send key', () => {
    expect(requesterMayWake({ ...project, kind: 'WORKSPACE' }, { type: 'USER', id: 'u2' }, new Set(['thread.message.send']))).toBe(false);
  });
});
