import { validate } from 'class-validator';
import { ListMissionsQuery } from './list-missions.query';

describe('ListMissionsQuery', () => {
  it('rejects a threadId longer than 64 characters', async () => {
    const errors = await validate(Object.assign(new ListMissionsQuery(), { threadId: 't'.repeat(65) }));
    expect(errors[0]?.property).toBe('threadId');
    expect(errors[0]?.constraints).toHaveProperty('maxLength');
  });
});
