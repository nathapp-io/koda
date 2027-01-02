import { PauseWatch } from './pause-watch';

const BOOT = Date.parse('2027-03-01T10:00:00.000Z');
const at = (seconds: number): number => BOOT + seconds * 1000;
const watch = (): PauseWatch => new PauseWatch({ intervalMs: 30_000, bootedAtMs: BOOT, bootGraceMs: 60_000, resumeGraceMs: 90_000 });

describe('PauseWatch', () => {
  it('is in grace after the start, and not once it is over', () => {
    const pauses = watch();
    expect(pauses.inGrace(new Date(at(59)))).toBe(true);
    expect(pauses.inGrace(new Date(at(60)))).toBe(false);
  });

  it('takes late ticks for a busy process, not for a pause', () => {
    const pauses = watch();
    expect(pauses.tick(at(30))).toBeNull();
    expect(pauses.tick(at(90))).toBeNull();
    expect(pauses.inGrace(new Date(at(91)))).toBe(false);
    expect(pauses.recentPauses).toEqual([]);
  });

  it('answers the pause between two ticks and starts a new grace', () => {
    const pauses = watch();
    pauses.tick(at(30));
    expect(pauses.tick(at(630))).toEqual({ from: new Date(at(30)), to: new Date(at(630)) });
    expect(pauses.inGrace(new Date(at(719)))).toBe(true);
    expect(pauses.inGrace(new Date(at(720)))).toBe(false);
    expect(pauses.tick(at(660))).toBeNull();
    expect(pauses.recentPauses).toHaveLength(1);
  });

  it('counts a pause that is little longer than the time after which a runner is offline', () => {
    const pauses = watch();
    pauses.tick(at(30));
    expect(pauses.tick(at(121))).not.toBeNull();
  });

  it('remembers the earlier pause of a night in which the host woke up for a moment', () => {
    const pauses = watch();
    pauses.tick(at(3600));
    pauses.tick(at(3630));
    pauses.tick(at(7200));
    expect(pauses.recentPauses.map((pause) => pause.to)).toEqual([new Date(at(3600)), new Date(at(7200))]);
  });

  it('does not wait for hours when the clock is set back after a pause', () => {
    const pauses = watch();
    pauses.tick(at(36_000));
    expect(pauses.tick(at(60))).toBeNull();
    expect(pauses.inGrace(new Date(at(149)))).toBe(true);
    expect(pauses.inGrace(new Date(at(150)))).toBe(false);
  });
});
