import { validate } from 'class-validator';
import { UpdateTicketDto } from './update-ticket.dto';

describe('UpdateTicketDto', () => {
  it('AC-1: accepts a valid ticket type', async () => {
    const dto = Object.assign(new UpdateTicketDto(), { type: 'BUG' });

    await expect(validate(dto, { whitelist: true, forbidNonWhitelisted: true })).resolves.toHaveLength(0);
  });

  it('AC-2: rejects an unsupported ticket type with the enum validation key', async () => {
    const dto = Object.assign(new UpdateTicketDto(), { type: 'EPIC' });

    const errors = await validate(dto);

    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('type');
    expect(errors[0].constraints).toEqual({ isEnum: 'common.validation.isEnum' });
  });
});
