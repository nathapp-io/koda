import { nextDigestAt } from './next-digest-at';

describe('nextDigestAt (operator-telegram US-004, US-008)', () => {
  it("AC-14: nextDigestAt('08:00', 'Europe/Berlin', 2027-03-27 12:00 UTC) answers 2027-03-28 06:00 UTC, the day the clock changes", () => {
    const after = new Date('2027-03-27T12:00:00.000Z');

    expect(nextDigestAt('08:00', 'Europe/Berlin', after)).toEqual(new Date('2027-03-28T06:00:00.000Z'));
    // The day before the change the same local time is 07:00 UTC, so the answer above is the shift,
    // not a fixed offset.
    expect(nextDigestAt('08:00', 'Europe/Berlin', new Date('2027-03-26T12:00:00.000Z')))
      .toEqual(new Date('2027-03-27T07:00:00.000Z'));
  });

  it('a day on which the clock change skips midnight still has its digest', () => {
    // In Santiago the night to 2027-09-05 goes from 23:59 straight to 01:00 (04:00 UTC).
    const after = new Date('2027-09-04T12:00:00.000Z');

    const first = nextDigestAt('00:00', 'America/Santiago', after);
    expect(first).toEqual(new Date('2027-09-05T04:00:00.000Z'));
    expect(nextDigestAt('00:00', 'America/Santiago', first)).toEqual(new Date('2027-09-06T03:00:00.000Z'));
  });

  it('is strictly after the given moment, and takes an hour of one digit', () => {
    expect(nextDigestAt('7:30', 'UTC', new Date('2027-03-01T07:30:00.000Z'))).toEqual(new Date('2027-03-02T07:30:00.000Z'));
    expect(nextDigestAt('7:30', 'UTC', new Date('2027-03-01T07:29:59.000Z'))).toEqual(new Date('2027-03-01T07:30:00.000Z'));
  });

  it('a time that the clock change skips up to midnight comes at the start of the next day', () => {
    // In Nuuk 2027-03-27 goes from 22:59 straight to 2027-03-28 00:00 (01:00 UTC).
    const first = nextDigestAt('23:30', 'America/Nuuk', new Date('2027-03-27T12:00:00.000Z'));
    expect(first).toEqual(new Date('2027-03-28T01:00:00.000Z'));
    // The digest of the 28th itself still comes, at 23:30 local time (UTC-1).
    expect(nextDigestAt('23:30', 'America/Nuuk', first)).toEqual(new Date('2027-03-29T00:30:00.000Z'));
  });
});
