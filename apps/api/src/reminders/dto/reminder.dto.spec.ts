import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateReminderDto, UpdateReminderDto } from './reminder.dto';

const valid = { text: 'Renew', date: '2027-03-01', timezone: 'UTC' };
const failing = (type: new () => object, body: object): string[] =>
  validateSync(plainToInstance(type, body) as object).map((error) => error.property);

describe('reminder DTOs', () => {
  it('accept a plain reminder, with or without a project', () => {
    expect(failing(CreateReminderDto, valid)).toEqual([]);
    expect(failing(CreateReminderDto, { ...valid, projectId: 'p1' })).toEqual([]);
    expect(failing(UpdateReminderDto, { projectId: null })).toEqual([]);
  });

  it('refuse a text and a project id PostgreSQL cannot store', () => {
    expect(failing(CreateReminderDto, { ...valid, text: 'a\u0000b' })).toEqual(['text']);
    expect(failing(CreateReminderDto, { ...valid, projectId: 'p\u0000' })).toEqual(['projectId']);
    expect(failing(UpdateReminderDto, { text: 'a\uD800' })).toEqual(['text']);
  });
});
