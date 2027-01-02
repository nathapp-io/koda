/**
 * US-006: `nextOccurrence` — the occurrences of a reminder schedule (its date, and for a repeated
 * reminder the same day one, two, three… or three, six, nine… months later), each at the schedule's
 * local time in its own zone.
 */
import { nextOccurrence, type ReminderSchedule } from './reminder-dates';

const at = (date: string, time: string, timezone: string, repeat: ReminderSchedule['repeat']): ReminderSchedule => ({
  date,
  time,
  timezone,
  repeat,
});

describe('nextOccurrence', () => {
  it('AC-1: a one-off reminder in Kuala Lumpur is due at 09:00 local, 01:00 UTC, on its date', () => {
    const schedule = at('2027-01-15', '09:00', 'Asia/Kuala_Lumpur', 'none');

    const next = nextOccurrence(schedule, new Date('2027-01-01T00:00:00Z'));

    expect(next).toEqual(new Date('2027-01-15T01:00:00Z'));
  });

  it('AC-2: a one-off reminder has no occurrence strictly after its own date', () => {
    const schedule = at('2027-01-15', '09:00', 'Asia/Kuala_Lumpur', 'none');

    const next = nextOccurrence(schedule, new Date('2027-01-15T01:00:00Z'));

    expect(next).toBeNull();
  });

  it('AC-3: the 31st of January repeats on the last day of February', () => {
    const schedule = at('2027-01-31', '09:00', 'UTC', 'monthly');

    const next = nextOccurrence(schedule, new Date('2027-01-31T09:00:00Z'));

    expect(next).toEqual(new Date('2027-02-28T09:00:00Z'));
  });

  it('AC-4: after the short month the next occurrence is the 31st again, not the 28th', () => {
    const schedule = at('2027-01-31', '09:00', 'UTC', 'monthly');

    const next = nextOccurrence(schedule, new Date('2027-02-28T09:00:00Z'));

    expect(next).toEqual(new Date('2027-03-31T09:00:00Z'));
  });

  it('AC-5: a quarterly reminder of the 31st lands on the last day of April', () => {
    const schedule = at('2027-01-31', '09:00', 'UTC', 'quarterly');

    const next = nextOccurrence(schedule, new Date('2027-01-31T09:00:00Z'));

    expect(next).toEqual(new Date('2027-04-30T09:00:00Z'));
  });

  it('AC-6: a monthly reminder started 26 months before `after` answers the next occurrence, within 31 days', () => {
    const schedule = at('2025-01-15', '09:00', 'UTC', 'monthly');
    const after = new Date('2027-03-20T00:00:00Z');

    const next = nextOccurrence(schedule, after);

    expect(next).toEqual(new Date('2027-04-15T09:00:00Z'));
    const gap = (next ?? new Date(0)).getTime() - after.getTime();
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThanOrEqual(31 * 24 * 60 * 60 * 1000);
  });

  it('AC-7: a Berlin reminder is an hour earlier in UTC in July than in January', () => {
    const schedule = at('2027-01-15', '09:00', 'Europe/Berlin', 'monthly');

    const january = nextOccurrence(schedule, new Date('2027-01-01T00:00:00Z'));
    const july = nextOccurrence(schedule, new Date('2027-07-01T00:00:00Z'));

    expect(january).toEqual(new Date('2027-01-15T08:00:00Z'));
    expect(july).toEqual(new Date('2027-07-15T07:00:00Z'));
  });

  it('AC-8: a date that does not exist is refused with an error naming it', () => {
    const schedule = at('2027-02-30', '09:00', 'UTC', 'none');

    expect(() => nextOccurrence(schedule, new Date('2027-01-01T00:00:00Z'))).toThrow(/2027-02-30/);
  });

  it('AC-14: a local midnight the clocks skip falls on the first minute of that local date', () => {
    const schedule = at('2027-03-28', '00:00', 'Asia/Beirut', 'none');

    const next = nextOccurrence(schedule, new Date('2027-01-01T00:00:00Z'));

    expect(next).toEqual(new Date('2027-03-27T22:00:00Z'));
  });

  it('uses the 29th of February in a leap year', () => {
    const schedule = at('2028-01-31', '09:00', 'UTC', 'monthly');

    const next = nextOccurrence(schedule, new Date('2028-01-31T09:00:00Z'));

    expect(next).toEqual(new Date('2028-02-29T09:00:00Z'));
  });

  it('counts a local time that occurs twice once, the first time', () => {
    const schedule = at('2027-10-31', '02:30', 'Europe/Berlin', 'none');

    const next = nextOccurrence(schedule, new Date('2027-10-01T00:00:00Z'));
    const again = nextOccurrence(schedule, new Date((next ?? new Date(0)).getTime() - 1));

    expect(next).toEqual(new Date('2027-10-31T00:30:00Z'));
    expect(again).toEqual(next);
  });

  it('refuses a time that is not HH:MM, naming it', () => {
    const schedule = at('2027-01-15', '9:00am', 'UTC', 'none');

    expect(() => nextOccurrence(schedule, new Date('2027-01-01T00:00:00Z'))).toThrow(/9:00am/);
  });

  it('refuses a repeat that is not none, monthly or quarterly, naming it', () => {
    const schedule = { ...at('2027-01-15', '09:00', 'UTC', 'none'), repeat: 'weekly' as ReminderSchedule['repeat'] };

    expect(() => nextOccurrence(schedule, new Date('2027-01-01T00:00:00Z'))).toThrow(/weekly/);
  });

  it('a time the clocks skip up to midnight falls on the start of the next date, not on a later year', () => {
    expect(nextOccurrence(
      { date: '2027-03-27', time: '23:30', timezone: 'America/Nuuk', repeat: 'none' }, new Date('2027-03-01T00:00:00.000Z'),
    )).toEqual(new Date('2027-03-28T01:00:00.000Z'));
  });
});
