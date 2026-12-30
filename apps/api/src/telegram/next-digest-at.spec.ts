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
});
