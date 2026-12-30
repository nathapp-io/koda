/**
 * US-006: the reminder domain values that need no database — the source id a notification carries.
 */
import { reminderSourceId } from './reminder.domain';

describe('reminderSourceId', () => {
  it('is the id and the due time as ISO text', () => {
    expect(reminderSourceId('rmd_1', new Date('2027-01-15T01:00:00Z'))).toBe('rmd_1:2027-01-15T01:00:00.000Z');
  });

  it('tells two due dates of the same reminder apart', () => {
    const first = reminderSourceId('rmd_1', new Date('2027-01-15T01:00:00Z'));
    const second = reminderSourceId('rmd_1', new Date('2027-02-15T01:00:00Z'));

    expect(first).not.toBe(second);
  });
});
